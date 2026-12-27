"""Exercise the Lambda code shipped by CloudFormation without AWS credentials."""
import json
import os
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import Mock, patch

import yaml

import session
from session import check_sync


class DatabaseSync(TestCase):
    def setUp(self):
        template = Path(__file__).with_name("db-sync.yaml").read_text()
        resources = yaml.load(template, Loader=yaml.BaseLoader)["Resources"]
        code = resources["SyncFunction"]["Properties"]["Code"]["ZipFile"]
        self.ec2 = Mock()
        self.sqs = Mock()
        self.tick = {"source": "aws.events", "detail-type": "Scheduled Event"}
        self.rds = Mock()
        self.rds.exceptions.InvalidDBInstanceStateFault = type("InvalidState", (Exception,), {})
        sdk = Mock()
        sdk.client.side_effect = {"ec2": self.ec2, "rds": self.rds, "sqs": self.sqs}.__getitem__
        namespace = {}
        with patch.dict("sys.modules", boto3=sdk), patch.dict(
            os.environ, APP_INSTANCE="i-example", DATABASE="app-db", TICK_URL="tick-queue"
        ):
            exec(code, namespace)
        self.sync = namespace["handler"]

    def run_sync(self, app, db, event):
        self.ec2.describe_instances.return_value = {
            "Reservations": [{"Instances": [{"State": {"Name": app}}]}]
        }
        self.rds.describe_db_instances.return_value = {"DBInstances": [{"DBInstanceStatus": db}]}
        return self.sync(event, None)["action"]

    def test_rule_validation_catches_drift_before_starting(self):
        events, functions = Mock(), Mock()
        app = dict(InstanceId="i-example", DatabaseInstanceId="app-db")
        sync = dict(RuleName="sync", FunctionName="fn")
        pattern = {"source": ["aws.ec2", "aws.rds"],
                   "detail-type": ["EC2 Instance State-change Notification", "RDS DB Instance Event"],
                   "resources": ["arn:aws:ec2:region:account:instance/i-example", "arn:aws:rds:region:account:db:app-db"]}
        rule = dict(Arn="arn:aws:events:region:account:rule/sync", State="ENABLED",
                    ScheduleExpression="rate(5 minutes)", EventPattern=json.dumps(pattern))
        events.describe_rule.return_value = rule
        events.list_targets_by_rule.return_value = {"Targets": [{"Arn": "function"}]}
        functions.get_function_configuration.return_value = dict(State="Active", FunctionArn="function",
            Environment={"Variables": {"APP_INSTANCE": "i-example", "DATABASE": "app-db"}})
        check_sync(app, sync, events, functions)
        for change in [dict(State="DISABLED"), dict(ScheduleExpression=""), dict(EventPattern="{}")]:
            with patch.dict(rule, change), self.assertRaises(SystemExit):
                check_sync(app, sync, events, functions)
        events.list_targets_by_rule.return_value = {"Targets": []}
        with self.assertRaises(SystemExit):
            check_sync(app, sync, events, functions)

    def test_publish_only_on_schedule_and_only_with_both_resources_ready(self):
        for ec2 in ("pending", "running", "stopping", "stopped"):
            for rds in ("starting", "available", "stopping", "stopped", "maintenance"):
                if (ec2, rds) != ("running", "available"):
                    self.run_sync(ec2, rds, self.tick)
        for event in [{}, {"source": "aws.ec2"}, {"source": "aws.rds"}, {"source": "aws.events", "detail-type": "other"}]:
            self.run_sync("running", "available", event)
        self.sqs.send_message.assert_not_called()
        self.run_sync("running", "available", {**self.tick, "QueueUrl": "other"})
        self.sqs.send_message.assert_called_once_with(QueueUrl="tick-queue", MessageBody='{"kind":"due"}')

    def test_queue_outage_cannot_prevent_the_automatic_restart_guard(self):
        self.sqs.send_message.side_effect = RuntimeError("queue unavailable")
        with self.assertRaisesRegex(RuntimeError, "queue unavailable"):
            self.run_sync("running", "available", self.tick)
        self.assertEqual(self.run_sync("stopped", "available", self.tick), "stop")
        self.rds.stop_db_instance.assert_called_once_with(DBInstanceIdentifier="app-db")
        self.sqs.send_message.assert_called_once()

    def test_restop_after_seven_days_even_without_an_event(self):
        self.assertEqual(self.run_sync("stopped", "starting", {"source": "aws.rds"}), "none")
        self.assertEqual(self.run_sync("stopped", "available", {"source": "aws.events"}), "stop")
        self.assertEqual(self.run_sync("stopped", "stopping", {"source": "aws.rds"}), "none")
        self.assertEqual(self.run_sync("stopped", "stopped", {"source": "aws.rds"}), "none")
        self.rds.stop_db_instance.assert_called_once_with(DBInstanceIdentifier="app-db")
        self.rds.start_db_instance.assert_not_called()

    def test_delayed_event_cannot_override_current_state_or_target(self):
        stale = {"source": "aws.ec2", "detail": {"state": "stopped", "instance-id": "i-other"}}
        self.assertEqual(self.run_sync("running", "stopped", stale), "start")
        self.ec2.describe_instances.assert_called_once_with(InstanceIds=["i-example"])
        self.rds.describe_db_instances.assert_called_once_with(DBInstanceIdentifier="app-db")
        self.rds.start_db_instance.assert_called_once_with(DBInstanceIdentifier="app-db")
        self.rds.stop_db_instance.assert_not_called()

    def test_start_during_shutdown_converges_after_database_stops(self):
        self.assertEqual(self.run_sync("running", "stopping", {}), "none")
        self.assertEqual(self.run_sync("running", "stopped", {"source": "aws.rds"}), "start")
        self.rds.start_db_instance.assert_called_once()

    def test_operator_stop_while_pending_waits_for_both_servers(self):
        app = dict(InstanceId="i-example", DatabaseInstanceId="app-db")
        transitions = [("pending", "stopped"), ("running", "starting"), ("running", "starting"),
                       ("stopping", "starting"), ("stopped", "available"), ("stopped", "stopped")]
        with patch.object(session, "state", side_effect=[(*p, None) for p in transitions]) as read, \
                patch.object(session, "get_stack", return_value=(app, {})), patch.object(session, "verify_controller"), \
                patch.object(session.time, "sleep"), patch("sys.argv", ["session.py", "stop"]), \
                patch.object(session.boto3, "client", side_effect=[self.ec2, self.rds]):
            session.main()
        self.assertEqual(read.call_count, len(transitions))
        self.ec2.stop_instances.assert_called_once_with(InstanceIds=["i-example"])
        self.rds.stop_db_instance.assert_not_called()

    def test_pending_instance_starts_database(self):
        self.assertEqual(self.run_sync("pending", "stopped", {"source": "aws.ec2"}), "start")
        self.rds.start_db_instance.assert_called_once()

    def test_leave_active_database_alone_until_shutdown_completes(self):
        for app in ("running", "pending", "stopping", "shutting-down", "terminated"):
            self.assertEqual(self.run_sync(app, "available", {}), "none")
        self.rds.stop_db_instance.assert_not_called()
        self.rds.start_db_instance.assert_not_called()

    def test_state_conflicts_defer_but_unexpected_failures_surface(self):
        self.rds.stop_db_instance.side_effect = self.rds.exceptions.InvalidDBInstanceStateFault
        self.assertEqual(self.run_sync("stopped", "available", {}), "deferred")
        self.rds.stop_db_instance.side_effect = PermissionError
        with self.assertRaises(PermissionError):
            self.run_sync("stopped", "available", {})


if __name__ == "__main__":
    main()
