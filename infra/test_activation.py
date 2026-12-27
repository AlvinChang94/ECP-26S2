"""Exercise the installer on an isolated filesystem without systemd or AWS."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import call, patch

from ec2 import activate as deploy


class Activation(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.first, self.second = [self.base / "releases" / (letter * 64) for letter in "ab"]
        for build in (self.first, self.second):
            build.mkdir(parents=True)
            (build / ".built").touch()
        self.settings = self.base / "prepared"
        self.settings.write_text("VERSION=one\n")
        self.env = self.base / "runtime.env"
        self.current = self.base / "current"

    def test_failed_configuration_only_update_restores_old_settings(self):
        with patch.object(deploy, "start") as start:
            deploy.activate(self.base, self.first, self.settings)
            prior = self.env.read_bytes()
            self.settings.write_text("VERSION=two\n")
            seen = []

            def verify(folder):
                self.assertEqual(self.current.resolve(), self.first)
                self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
                seen.append(self.env.read_bytes())
                if len(seen) == 1:
                    raise RuntimeError("bad config")

            start.side_effect = verify
            with self.assertRaisesRegex(RuntimeError, "bad config"):
                deploy.activate(self.base, self.first, self.settings)
            self.assertIn(b"VERSION=two", seen[0])
            self.assertEqual(seen[1], prior)
            self.assertEqual(len(list((self.base / "activations").iterdir())), 1)
            self.assertFalse((self.base / "previous").exists())

    def test_first_install_failure_stops_both_and_leaves_no_active_settings(self):
        with patch.object(deploy, "start", side_effect=RuntimeError), patch.object(deploy.subprocess, "run") as run:
            with self.assertRaises(RuntimeError):
                deploy.activate(self.base, self.first, self.settings)
            run.assert_called_once_with(["systemctl", "stop", *deploy.SERVICES], check=True)
            self.assertFalse(self.env.exists())
            self.assertFalse(self.current.exists())
            self.assertFalse((self.base / "active").is_symlink())
        with patch.object(deploy, "start"):
            deploy.activate(self.base, self.first, self.settings)
            self.assertTrue(self.env.exists())

    def test_legacy_activation_and_manual_rollback_are_reversible(self):
        legacy = self.base / (self.first.name + ".env")
        legacy.write_text("VERSION=old\n")
        self.current.symlink_to(self.first)
        self.env.symlink_to(legacy)
        with patch.object(deploy, "start"):
            deploy.activate(self.base, self.second, self.settings)
            self.assertEqual(self.current.resolve(), self.second)
            latest = self.env.read_bytes()
            deploy.activate(self.base)
            self.assertEqual(self.current.resolve(), self.first)
            self.assertEqual(self.env.read_bytes(), legacy.read_bytes())
            deploy.activate(self.base)
            self.assertEqual(self.current.resolve(), self.second)
            self.assertEqual(self.env.read_bytes(), latest)

    def test_corrupt_previous_does_not_change_current(self):
        with patch.object(deploy, "start") as start:
            deploy.activate(self.base, self.first, self.settings)
            deploy.activate(self.base, self.second, self.settings)
            (self.base / "previous" / "runtime.env").chmod(0o644)
            with self.assertRaises(ValueError):
                deploy.activate(self.base)
            self.assertEqual(self.current.resolve(), self.second)
            self.assertEqual(start.call_count, 2)

    def test_failed_recovery_stops_both_services(self):
        with patch.object(deploy, "start") as start, patch.object(deploy.subprocess, "run") as run:
            deploy.activate(self.base, self.first, self.settings)
            start.side_effect = RuntimeError
            with self.assertRaisesRegex(RuntimeError, "Recovery also failed"):
                deploy.activate(self.base, self.second, self.settings)
            self.assertEqual(self.current.resolve(), self.first)
            run.assert_called_once_with(["systemctl", "stop", *deploy.SERVICES], check=True)

    def test_failed_manual_rollback_keeps_prior_pair(self):
        with patch.object(deploy, "start") as start:
            deploy.activate(self.base, self.first, self.settings)
            deploy.activate(self.base, self.second, self.settings)
            previous = (self.base / "previous").resolve()
            active = (self.base / "active").resolve()
            start.reset_mock()
            start.side_effect = [RuntimeError("bad rollback"), None]
            with self.assertRaisesRegex(RuntimeError, "bad rollback"):
                deploy.activate(self.base)
            self.assertEqual(start.call_args_list, [call(previous), call(active)])
            self.assertEqual((self.base / "previous").resolve(), previous)
            self.assertEqual((self.base / "active").resolve(), active)

    def test_readiness_is_bound_to_correct_release_and_worker_process(self):
        marker = self.base / "ready.json"
        with patch.object(deploy, "WORKER_READY", marker), patch.object(deploy.subprocess, "run"), \
                patch.object(deploy.subprocess, "check_output") as command:
            for status, data, pid, expected in [
                (302, dict(ready=True), 5, False), (200, dict(ready=False), 5, False),
                (200, dict(ready=True, activation="old"), 5, False),
                (200, dict(ready=True, activation=self.base.name), 4, False),
                (200, dict(ready=True, activation=self.base.name), 5, True),
            ]:
                marker.write_text(json.dumps(dict(activation=self.base.name, pid=pid)))
                command.side_effect = [json.dumps(data) + "\n" + str(status), b"5\n"]
                self.assertEqual(deploy.ready(self.base), expected)
            marker.unlink()
            command.side_effect = [json.dumps(data) + "\n200", b"5\n"]
            self.assertFalse(deploy.ready(self.base))
            (self.base / "legacy").touch()
            command.side_effect = ['{"ready":true}\n200']
            self.assertTrue(deploy.ready(self.base))
