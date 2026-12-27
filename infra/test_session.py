"""Check the timed-start path without provisioning infrastructure."""
from datetime import datetime, timedelta, timezone
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("deploy_assessment", Path(__file__).with_name("deploy-assessment.py"))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class Session(TestCase):
    def setUp(self):
        self.end = datetime.now(timezone.utc) + timedelta(minutes=30)
        self.timer = {"ScheduleName": "timer", "StopRoleArn": "stop-role"}
        self.target = {"Arn": "arn:aws:scheduler:::aws-sdk:ec2:stopInstances", "RoleArn": "stop-role",
                       "Input": '{"InstanceIds":["app"]}'}
        self.schedule = {"State": "ENABLED", "ScheduleExpressionTimezone": "UTC",
                         "ScheduleExpression": self.end.strftime("at(%Y-%m-%dT%H:%M:%S)"),
                         "FlexibleTimeWindow": {"Mode": "OFF"}, "Target": self.target}

    def test_verify_timer_rejects_expired_inactive_and_wrong_targets(self):
        with patch.object(deploy.boto3, "client") as client:
            client.return_value.get_schedule.return_value = self.schedule
            deploy.verify_stop_schedule(self.timer, "app", self.end)
            for changes in [dict(State="DISABLED"), dict(ScheduleExpressionTimezone="Asia/Singapore"),
                            dict(ScheduleExpression="rate(45 minutes)"), dict(FlexibleTimeWindow={"Mode": "FLEXIBLE"})]:
                with patch.dict(self.schedule, changes), self.assertRaises(SystemExit):
                    deploy.verify_stop_schedule(self.timer, "app", self.end)
            for changes in [dict(RoleArn="other"), dict(Arn="other"), dict(Input='{"InstanceIds":["app","other"]}')]:
                with patch.dict(self.target, changes), self.assertRaises(SystemExit):
                    deploy.verify_stop_schedule(self.timer, "app", self.end)
            past = self.end - timedelta(hours=1)
            self.schedule["ScheduleExpression"] = past.strftime("at(%Y-%m-%dT%H:%M:%S)")
            with self.assertRaises(SystemExit):
                deploy.verify_stop_schedule(self.timer, "app", past)

    def test_never_start_before_reading_back_schedule(self):
        ec2, scheduler = Mock(), Mock()
        ec2.describe_instances.return_value = {"Reservations": [{"Instances": [
            {"State": {"Name": "stopped"}, "SecurityGroups": [{"GroupId": "group"}]}]}]}
        ec2.describe_security_groups.return_value = {"SecurityGroups": [{"IpPermissions": []}]}
        scheduler.get_schedule.return_value = dict(self.schedule, State="DISABLED")
        with patch.object(deploy, "args", SimpleNamespace(plan=False), create=True), \
                patch.object(deploy, "outputs", side_effect=[{"InstanceId": "app"}, self.timer]), \
                patch.object(deploy, "verify_controller"), patch.object(deploy, "preview"), \
                patch.object(deploy.boto3, "client", side_effect=[ec2, scheduler]):
            with self.assertRaisesRegex(SystemExit, "Shutdown schedule"):
                deploy.start_session("test", 30)
        scheduler.get_schedule.assert_called_once_with(Name="timer")
        ec2.start_instances.assert_not_called()


class Automation(TestCase):
    def test_controller_matches_queue_outputs(self):
        app = dict(InstanceId="instance", DatabaseInstanceId="db")
        url = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/due"
        arn = "arn:aws:sqs:ap-southeast-1:123456789012:due"
        with patch.object(deploy, "preview") as plan:
            for invalid in [arn + "*", arn + "-other", arn.replace("ap-southeast-1", "other"),
                            arn.replace("123456789012", "012345678901")]:
                with self.assertRaises(SystemExit):
                    deploy.controller("application", app, dict(TickArn=invalid, TickUrl=url))
            plan.assert_not_called()
            deploy.controller("application", app, dict(TickArn=arn, TickUrl=url))
            plan.assert_called_once_with("application-db-sync", "db-sync.yaml", {**app, "TickQueueName": "due"})

    def test_only_keep_the_old_schedule_on_existing_installations(self):
        with patch.object(deploy, "preview") as plan, patch.object(deploy, "stack") as stack:
            for state, setting in [(None, "false"), ({"Outputs": [{"OutputKey": "QueueUrl"}]}, "false"),
                                   ({"Outputs": [{"OutputKey": "Schedule"}]}, "true")]:
                stack.return_value = state
                deploy.reminder_queues("application")
                plan.assert_called_with("application-work", "work.yaml", {"RetainOldSchedule": setting})

    def test_detailed_controller_plan_refuses_every_unresolved_change(self):
        cf = Mock()
        cf.create_change_set.return_value = {"Id": "update"}
        with patch.object(deploy, "args", SimpleNamespace(plan=False), create=True), \
                patch.object(deploy, "stack", return_value={"StackStatus": "UPDATE_COMPLETE"}), \
                patch.object(deploy, "cf", cf, create=True):
            for change in [dict(Action="Modify", Replacement="Conditional"), dict(Action="Modify", Replacement="True"),
                           dict(Action="Remove"), dict(Action="Modify"), dict(Action="Dynamic")]:
                change["LogicalResourceId"] = "SyncFunction"
                cf.describe_change_set.return_value = dict(Status="CREATE_COMPLETE", Changes=[{"ResourceChange": change}])
                with self.assertRaisesRegex(SystemExit, "replacement"):
                    deploy.preview("sync", "db-sync.yaml", dict(InstanceId="app", DatabaseInstanceId="db", TickQueueName="tick"))
            cf.describe_change_set.assert_called_with(ChangeSetName="update", IncludePropertyValues=True)
            cf.execute_change_set.assert_not_called()
