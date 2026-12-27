"""Exercise both directions under a fake service manager, without AWS or staff data."""
from io import StringIO
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import json
from unittest import TestCase
from unittest.mock import Mock, call, patch

from ec2 import activate, rehearse
import recovery
import publish


class Rehearsal(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.builds = ("a" * 64, "b" * 64)
        settings = self.base / "settings"
        settings.write_text('ORDERFLOW_ENV="aws"\nDATA_PACK="synthetic"\nSECRET="private"\n')
        with patch.object(activate, "start"):
            for name in reversed(self.builds):
                release = self.base / "releases" / name
                sql = release / "prisma/mysql/migrations/one/migration.sql"
                sql.parent.mkdir(parents=True)
                sql.write_text("migration")
                (release / "prisma/mysql/schema.prisma").write_text("schema")
                (release / ".built").touch()
                activate.activate(self.base, release, settings)
        self.current = activate.read_record(self.base, "active")
        self.previous = activate.read_record(self.base, "previous")
        self.data = {"sessions": 0, "pending": 0, "bindings": 7, "fingerprint": "sample"}
        self.check = Mock(return_value=self.data)
        self.end = int(time.time()) + 1000

    def run_check(self, expected=None):
        with patch.object(activate, "ready", return_value=True):
            rehearse.inspect(self.base, activate, self.check,
                             self.builds if expected is None else expected, self.end)

    def assert_original(self):
        self.assertEqual(activate.read_record(self.base, "active"), self.current)
        self.assertEqual(activate.read_record(self.base, "previous"), self.previous)
        self.assertEqual((self.base / "runtime.env").resolve(), self.current / "runtime.env")
        self.assertEqual((self.base / "current").resolve(), (self.current / "app").resolve())

    @patch.object(activate, "start")
    def test_read_only_is_default_and_rehearsal_returns_to_the_exact_activation(self, start):
        self.run_check(())
        start.assert_not_called()
        self.check.assert_called_once()
        self.check.reset_mock()
        self.run_check()
        self.assertEqual(start.call_args_list, [call(self.previous), call(self.current)])
        self.assertEqual(self.check.call_count, 3)
        self.assert_original()

    @patch.object(activate, "start")
    def test_mismatched_data_or_failing_check_on_previous_still_restores_current(self, start):
        for failure in (RuntimeError("probe failed"), {**self.data, "fingerprint": "changed"}):
            self.check.side_effect = [self.data, failure]
            with self.assertRaises(RuntimeError):
                self.run_check()
            self.assert_original()
            self.assertEqual(start.call_args_list, [call(self.previous), call(self.current)])
            start.reset_mock()
        self.check.side_effect = [self.data, self.data, {**self.data, "fingerprint": "changed"}]
        with self.assertRaisesRegex(RuntimeError, "Evidence changed"):
            self.run_check()
        self.assert_original()

    @patch.object(activate, "start")
    def test_rejected_previous_build_does_not_toggle_twice(self, start):
        start.side_effect = [RuntimeError("startup failed"), None]
        with self.assertRaisesRegex(RuntimeError, "startup failed"):
            self.run_check()
        self.assertEqual(start.call_args_list, [call(self.previous), call(self.current)])
        self.assert_original()

    @patch.object(activate, "start")
    def test_busy_changed_late_or_unready_refuses_switch(self, start):
        for changes in (dict(sessions=1), dict(pending=1), dict(bindings=0)):
            with patch.dict(self.data, changes), self.assertRaises(RuntimeError):
                self.run_check()
        with self.assertRaises(rehearse.CheckFailed):
            self.run_check(self.builds[::-1])
        with patch.object(activate, "ready", return_value=False), self.assertRaises(RuntimeError):
            rehearse.inspect(self.base, activate, self.check, self.builds, self.end)
        self.end = int(time.time()) + 60
        with self.assertRaises(RuntimeError):
            self.run_check()
        start.assert_not_called()
        self.assert_original()

    def test_only_the_retired_local_reader_defaults_match(self):
        prior = self.previous / "runtime.env"
        original = prior.read_bytes()
        current = rehearse.compatibility(self.current, activate)
        for settings, matches in [
            (b'EXTRACTOR="default"\nSCAN_READER="none"\n', True),
            (b'EXTRACTOR="default"\nSCAN_READER="auto"\n', False),
            (b'EXTRACTOR="default"\n', False),
            (b'EXTRACTOR="default"\nSCAN_READER="none"\nOTHER="changed"\n', False),
        ]:
            prior.write_bytes(settings + original)
            self.assertEqual(rehearse.compatibility(self.previous, activate) == current, matches)
            self.assertEqual(prior.read_bytes(), settings + original)

    @patch.object(activate, "start")
    def test_schema_migrations_and_settings_must_match(self, start):
        mysql = self.previous / "app/prisma/mysql"
        for path in (mysql / "schema.prisma", mysql / "migrations/one/migration.sql", self.previous / "runtime.env"):
            old = path.read_bytes()
            path.write_bytes(b"another" + old)
            with self.assertRaises(rehearse.CheckFailed):
                self.run_check()
            path.write_bytes(old)
        start.assert_not_called()
        self.assert_original()


class RecoveryCommand(TestCase):
    @patch.object(rehearse.subprocess, "run")
    def test_measure_prints_only_bounded_numeric_summaries(self, run):
        row = dict(rows=2, samples=20, p50=1.23, p95=3.45, extra="private")
        payload = dict(documents=3, exports=1, orders=1, bytes=20, bindings=7, sessions=0, pending=0,
                       fingerprint="a" * 64, timings=dict.fromkeys(["dashboard", "shipments", "payments"], row))
        run.return_value = Mock(returncode=0, stdout=json.dumps(payload))
        with redirect_stdout(StringIO()) as output:
            rehearse.evidence(Path("/app"), "source", True)
        self.assertIn("main(true)", run.call_args.args[0][-1])
        self.assertEqual(output.getvalue().count("samples=20 p50=1.23ms p95=3.45ms"), 3)
        self.assertNotIn("private", output.getvalue())
        row["p95"] = "private"
        run.return_value.stdout = json.dumps(payload)
        with self.assertRaises(rehearse.CheckFailed):
            rehearse.evidence(Path("/app"), "source", True)
        with self.assertRaises(SystemExit):
            recovery.recovery("test", ["a" * 64, "b" * 64], measure=True)

    def test_release_arguments_validated_before_contacting_host(self):
        with patch.object(recovery, "maintenance_host") as host:
            for pair in (["a" * 64, "a" * 64], ["short", "b" * 64], ["a" * 64, "$(command)"]):
                with self.assertRaises(SystemExit):
                    recovery.recovery("test", pair)
            host.assert_not_called()

    def test_sessions_and_inflight_or_unknown_queue_state_block_switch(self):
        ssm = Mock()
        ssm.describe_sessions.return_value = {"Sessions": [{}]}
        with patch.object(recovery.boto3, "client") as client, patch.object(recovery, "get_stack") as stacks:
            with self.assertRaises(SystemExit):
                recovery.require_idle("test", ssm, "host")
            stacks.assert_not_called()
            ssm.describe_sessions.return_value = {"Sessions": []}
            stacks.return_value = ({"QueueUrl": "test"}, {})
            attrs = {"ApproximateNumberOfMessages": "0", "ApproximateNumberOfMessagesDelayed": "0"}
            client.return_value.get_queue_attributes.return_value = {"Attributes": attrs}
            for count in (None, "1", "0"):
                if count is not None:
                    attrs["ApproximateNumberOfMessagesNotVisible"] = count
                if count == "0":
                    recovery.require_idle("test", ssm, "host")
                else:
                    with self.assertRaises(SystemExit):
                        recovery.require_idle("test", ssm, "host")

    @patch.object(publish.time, "sleep")
    def test_in_progress_invocation_is_polled_without_resubmission_or_stderr(self, sleep):
        ssm = Mock()
        ssm.send_command.return_value = {"Command": {"CommandId": "one"}}
        ssm.get_command_invocation.side_effect = [
            {"Status": "Pending"}, {"Status": "InProgress"},
            {"Status": "Success", "StandardOutputContent": "done", "StandardErrorContent": "private"}]
        with redirect_stdout(StringIO()) as output:
            publish.run_release_command(ssm, "host", "test", "recovery")
        self.assertEqual(output.getvalue().strip(), "done")
        ssm.send_command.assert_called_once()
        self.assertEqual(ssm.get_command_invocation.call_count, 3)
