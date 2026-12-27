"""Exercise the actual activation pointers and retention policy on a temporary host."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from ec2 import activate, prune


class Retention(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.releases = self.base / "releases"
        self.releases.mkdir()
        self.settings = self.base / "config"
        self.settings.write_text("VERSION=one\n")
        start = patch.object(activate, "start")
        self.start = start.start()
        self.addCleanup(start.stop)

    def build(self, letter, marker=".built"):
        path = self.releases / (letter * 64)
        path.mkdir()
        if marker:
            (path / marker).touch()
        return path

    def install(self, letter):
        digest = letter * 64
        prune.prune(self.base, pending=digest)
        build = self.build(letter)
        activate.activate(self.base, build, self.settings)
        prune.prune(self.base)
        return build

    def test_three_deployments_reclaim_only_oldest_then_rollback_and_forward(self):
        a = self.install("a")
        b = self.install("b")
        legacy = self.base / (a.name + ".env")
        legacy.touch()
        (a / "outside").symlink_to(self.settings)
        c = self.install("c")
        self.assertFalse(a.exists())
        self.assertFalse(legacy.exists())
        self.assertTrue(self.settings.exists())
        self.assertEqual(set(self.releases.iterdir()), {b, c})
        self.assertEqual(len(list((self.base / "activations").iterdir())), 2)
        for expected in (b, c):
            activate.activate(self.base)
            self.assertEqual((self.base / "current").resolve(), expected)
            self.assertEqual(prune.candidates(self.base), [])

    def test_republishing_identical_build_and_settings_keeps_the_prior_version(self):
        a = self.install("a")
        b = self.install("b")
        activate.activate(self.base, b, self.settings)
        prune.prune(self.base)
        self.assertEqual((self.base / "previous/app").resolve(), a)
        self.assertEqual(set(self.releases.iterdir()), {a, b})
        self.assertEqual(len(list((self.base / "activations").iterdir())), 2)
        activate.activate(self.base)
        self.assertEqual((self.base / "current").resolve(), a)

    def test_shared_build_keeps_both_settings_and_restores_the_correct_version(self):
        self.install("b")
        build = self.install("a")
        before = (self.base / "runtime.env").read_bytes()
        self.settings.write_text("VERSION=two\n")
        activate.activate(self.base, build, self.settings)
        prune.prune(self.base)
        self.assertTrue(build.exists())
        self.assertEqual(len(list((self.base / "activations").iterdir())), 2)
        activate.activate(self.base)
        self.assertEqual((self.base / "runtime.env").read_bytes(), before)

    def test_failed_install_keeps_both_pairs_and_retries_can_reuse_the_candidate(self):
        a = self.install("a")
        b = self.install("b")
        failed = self.build("c")
        self.start.side_effect = [RuntimeError("unhealthy"), None]
        with self.assertRaisesRegex(RuntimeError, "unhealthy"):
            activate.activate(self.base, failed, self.settings)
        self.assertEqual(prune.candidates(self.base, pending=failed.name), [])
        self.assertEqual(prune.candidates(self.base), [failed])
        prune.prune(self.base, dry_run=True)
        self.assertTrue(failed.exists())
        prune.prune(self.base)
        self.assertEqual((self.base / "current").resolve(), b)
        self.assertEqual((self.base / "previous/app").resolve(), a)
        self.assertEqual(set(self.releases.iterdir()), {a, b})

    def test_no_cleanup_if_either_root_is_broken_or_a_live_alias_is_unexpected(self):
        a = self.install("a")
        self.install("b")
        extra = self.build("c")
        for name in ("current", "runtime.env", "previous", "active"):
            link = self.base / name
            old = link.readlink()
            activate.link(link, self.base / "unknown")
            with self.assertRaises((ValueError, OSError)):
                prune.prune(self.base)
            self.assertTrue(extra.exists())
            activate.link(link, old)
        (a / ".built").unlink()
        with self.assertRaises(ValueError):
            prune.prune(self.base)
        self.assertTrue(extra.exists())

    def test_interrupted_switch_with_a_process_still_using_a_retired_release(self):
        self.install("a")
        self.install("b")
        still_running = self.build("c")
        with patch.object(prune, "in_use", return_value={still_running}):
            with self.assertRaisesRegex(ValueError, "in use"):
                prune.prune(self.base)
        self.assertTrue(still_running.exists())

    def test_does_not_follow_aliases_or_remove_unmanaged_content(self):
        a = self.install("a")
        self.install("b")
        unknown = self.build("d", marker=None)
        link = self.releases / ("e" * 64)
        link.symlink_to(a)
        extra = self.base / "activations" / ("f" * 32)
        extra.symlink_to(a)
        (self.releases / "notes").mkdir()
        (self.base / "unrelated.env").touch()
        self.assertEqual(prune.candidates(self.base), [])
        with self.assertRaises(ValueError):
            prune.prune(self.base, pending=link.name)
        self.assertTrue(unknown.exists())
        self.assertTrue(link.is_symlink())

    def test_presentation_keeps_named_pair_and_only_removes_recognized_builds(self):
        old, current, previous = (self.build(letter, ".ready") for letter in "abc")
        (self.base / "current").symlink_to(current)
        self.assertEqual(prune.candidates(self.base, presentation=True), [])
        (self.base / "previous").symlink_to(previous)
        failed = self.build("d", marker=None)
        (failed / "infra/ec2").mkdir(parents=True)
        (failed / "infra/ec2/setup-presentation.sh").touch()
        (failed / "package.json").touch()
        self.assertEqual(prune.candidates(self.base, True, pending=old.name), [failed])
        prune.prune(self.base, presentation=True)
        self.assertEqual(set(self.releases.iterdir()), {current, previous})
        self.assertEqual(prune.candidates(self.base, True), [])
