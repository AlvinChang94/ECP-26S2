"""Offline checks for the release envelope and restricted staff credentials."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import Mock, patch

from botocore.exceptions import ClientError

import publish
import staff


class Release(TestCase):
    def test_release_carries_identity_policy_separately_from_runtime_settings(self):
        app = dict(InstanceId="host", DocumentBucketName="files", DatabaseSecret="db", RuntimeSecret="runtime",
                   SigningSecret="signing", DatabaseEndpoint="mysql")
        identities = dict(SenderEmail="sender@example.org", DemoInbox="inbox@example.org")
        login = dict(Origin="http://localhost:3230", PoolId="pool", ClientId="web", Domain="identity")
        work = dict(QueueUrl="queue", TickUrl="tick")
        with (patch.object(publish, "bundle", return_value=b"test"), patch.object(publish, "guard"),
              patch.object(publish, "get_stack", side_effect=[(app, identities), (login, {}), (work, {}), ({}, {})]),
              patch.object(publish.boto3, "client"), patch.object(publish, "wait_for_host"),
              patch.object(publish, "store_release", return_value="version"), patch.object(publish, "run_release_command") as run):
            publish.publish(SimpleNamespace(check=False, calls=0, stack="test"))
        command = run.call_args.args[2]
        payload = command.split("' | base64 -d > bootstrap.json")[0].rsplit("'", 1)[-1]
        config = json.loads(base64.b64decode(payload))
        self.assertEqual(config["emailPolicy"], {"sender": identities["SenderEmail"], "inbox": identities["DemoInbox"]})
        env = config["environment"]
        self.assertEqual(env["AI_PARAMETER_PREFIX"], "/test/assessment/ai")
        self.assertEqual(env["BEDROCK_DAILY_CALLS"], "0")
        self.assertFalse(any("@" in value for value in env.values()))
        self.assertEqual(set(config), {"master", "runtime", "signing", "dbHost", "environment", "emailPolicy"})

    def test_bundle_is_repeatable_and_excludes_private_inputs(self):
        data = publish.bundle()
        self.assertEqual(data, publish.bundle())
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
            names = tar.getnames()
            self.assertIn("scripts/aws/worker.ts", names)
            self.assertIn("scripts/aws/evaluate-payments.ts", names)
            self.assertIn("scripts/aws/scan-fixture.ts", names)
            self.assertIn("infra/ec2/assessment-db.mjs", names)
            self.assertIn("infra/ec2/prune.py", names)
            self.assertIn("infra/ec2/activate.py", names)
            self.assertIn("data/navision/staff.json", names)
            self.assertTrue(any(n.startswith("prisma/mysql/migrations/") for n in names))
            for n in names:
                self.assertFalse(n.startswith(("storage/", "tests/", "src/generated/", ".env")))
                self.assertNotIn(".test.", n)
                if n.startswith("data/"):
                    self.assertEqual(Path(n).parent, Path("data/navision"))
                    self.assertIn(b"SYNTHETIC SAMPLE DATA", tar.extractfile(n).read())

    def test_release_reuses_only_matching_encrypted_versions(self):
        s3 = Mock()
        existing = ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        conflict = ClientError({"Error": {"Code": "ConditionalRequestConflict"}}, "PutObject")
        digest = hashlib.sha256(b"bundle")
        valid = dict(VersionId="A", ServerSideEncryption="AES256", ChecksumSHA256=base64.b64encode(digest.digest()).decode())

        def publish_bundle():
            return publish.store_release(s3, "bucket", "key", b"bundle", digest.hexdigest())

        s3.put_object.side_effect = [conflict, valid, existing]
        s3.head_object.return_value = valid
        self.assertEqual(publish_bundle(), "A")
        self.assertEqual(publish_bundle(), "A")
        self.assertEqual(s3.put_object.call_args.kwargs["IfNoneMatch"], "*")
        s3.head_object.assert_called_once_with(Bucket="bucket", Key="key", ChecksumMode="ENABLED")
        s3.put_object.side_effect = existing
        for change in [dict(VersionId="null"), dict(ChecksumSHA256="bad"), dict(ServerSideEncryption=None)]:
            s3.head_object.return_value = {**valid, **change}
            with self.assertRaises(SystemExit):
                publish_bundle()

    def test_rollback_never_starts_a_stopped_host(self):
        with patch.object(publish, "guard"), patch.object(publish, "get_stack", return_value=({"InstanceId": "app"}, {})), \
                patch.object(publish.boto3, "client") as sdk:
            sdk.return_value.describe_instances.return_value = {"Reservations": [{"Instances": [{"State": {"Name": "stopped"}}]}]}
            with self.assertRaisesRegex(SystemExit, "running session"):
                publish.rollback("test")
            sdk.return_value.start_instances.assert_not_called()
            sdk.return_value.send_command.assert_not_called()

    def test_cleanup_never_starts_a_stopped_host(self):
        with patch.object(publish, "guard"), patch.object(publish, "get_stack", return_value=({"InstanceId": "app"}, {})), \
                patch.object(publish.boto3, "client") as sdk:
            sdk.return_value.describe_instances.return_value = {"Reservations": [{"Instances": [{"State": {"Name": "stopped"}}]}]}
            with self.assertRaisesRegex(SystemExit, "running session"):
                publish.cleanup("test", False)
            sdk.return_value.start_instances.assert_not_called()
            sdk.return_value.send_command.assert_not_called()

    def test_cleanup_preview_takes_release_lock_and_has_no_bootstrap_credentials(self):
        with patch.object(publish, "maintenance_host", return_value={"InstanceId": "app"}), \
                patch.object(publish.boto3, "client"), patch.object(publish, "run_release_command") as run:
            publish.cleanup("test", True)
        command = run.call_args.args[2]
        self.assertIn("flock -n 9", command)
        self.assertIn("python3 -I - all --dry-run", command)
        self.assertNotIn("bootstrap.json", command)

    def test_parameterless_stack(self):
        with patch.object(publish.boto3, "client") as sdk:
            sdk.return_value.describe_stacks.return_value = {"Stacks": [
                {"Outputs": [{"OutputKey": "QueueUrl", "OutputValue": "test"}]}
            ]}
            self.assertEqual(publish.get_stack("test"), ({"QueueUrl": "test"}, {}))

    def test_plan_guard_precedes_any_release_writes(self):
        with patch.object(publish.boto3, "client") as sdk, patch.object(publish, "bundle", return_value=b"test"):
            for kind, status, credit in [("PAID", "ACTIVE", 100), ("FREE", "EXPIRED", 50), ("FREE", "ACTIVE", 1)]:
                sdk.return_value.get_account_plan_state.return_value = {
                    "accountPlanType": kind, "accountPlanStatus": status, "accountPlanRemainingCredits": {"amount": credit}}
                with self.assertRaises(SystemExit):
                    publish.publish(SimpleNamespace(check=False))
            sdk.return_value.put_object.assert_not_called()
            sdk.return_value.send_command.assert_not_called()

    def test_nova_release_requires_all_three_positive_applied_quotas(self):
        with patch.object(publish.boto3, "client") as sdk, patch.object(publish, "bundle", return_value=b"test"):
            client = sdk.return_value
            client.get_account_plan_state.return_value = dict(accountPlanType="FREE", accountPlanStatus="ACTIVE",
                                                              accountPlanRemainingCredits={"amount": "20"})
            for missing in ["L-45E0AD92", "L-89F8391A", "L-7C42E72A", None]:
                def quota(ServiceCode, QuotaCode):
                    self.assertEqual(ServiceCode, "bedrock")
                    return {"Quota": dict(QuotaCode=QuotaCode, QuotaName="Amazon Nova Lite",
                                           Value=0 if missing == QuotaCode else 1000)}
                client.get_service_quota.side_effect = quota
                if missing:
                    with self.assertRaisesRegex(SystemExit, "Zero Bedrock quota"):
                        publish.publish(SimpleNamespace(check=False, calls=1))
                else:
                    publish.check_bedrock()
            client.put_object.assert_not_called()
            client.send_command.assert_not_called()
            client.request_service_quota_increase.assert_not_called()

    def test_renewal_only_for_unclaimed_staff(self):
        with TemporaryDirectory() as tmp, patch.object(staff, "ROOT", Path(tmp)), patch.object(staff.boto3, "client") as sdk:
            client = sdk.return_value
            for enabled, status in [(True, "CONFIRMED"), (False, "FORCE_CHANGE_PASSWORD")]:
                client.admin_get_user.return_value = {"Enabled": enabled, "UserStatus": status}
                with self.assertRaises(SystemExit):
                    staff.renew_unclaimed("pool", "sam")
            client.admin_set_user_password.assert_not_called()
            client.admin_get_user.return_value = {"Enabled": True, "UserStatus": "FORCE_CHANGE_PASSWORD"}
            staff.renew_unclaimed("pool", "sam")
            receipt = Path(tmp) / "storage/staff/orderflow-sam.txt"
            self.assertEqual(receipt.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(receipt.read_text().splitlines()), 2)
            self.assertFalse(client.admin_set_user_password.call_args.kwargs["Permanent"])


if __name__ == "__main__":
    main()
