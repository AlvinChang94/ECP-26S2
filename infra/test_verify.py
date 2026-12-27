"""The assessment verification command has no write, restore or power operations."""
from datetime import datetime, timezone
import hashlib
import io
from unittest import TestCase
from unittest.mock import Mock, patch

from botocore.response import StreamingBody
from verify_assessment import MAX_BYTES, check_backups, check_files, check_timer


class Verification(TestCase):
    def test_timer_requires_recent_scheduled_result(self):
        logs = Mock()
        paginate = logs.get_paginator.return_value.paginate
        paginate.return_value = [{"events": []}]
        with self.assertRaisesRegex(SystemExit, "scheduled"):
            check_timer(logs, "group")
        self.assertIn("aws.events", paginate.call_args.kwargs["filterPattern"])
        def event(host, db, action, tick, timestamp=999_000):
            return {"timestamp": timestamp, "message": "aws.events " + str(dict(ec2=host, rds=db, action=action, tick=tick))}
        with patch("verify_assessment.time.time", return_value=1000):
            valid = event("running", "available", "none", "sent", 998_000)
            for good in [valid, event("stopped", "available", "stop", "skipped"),
                         event("pending", "stopped", "deferred", "skipped"),
                         event("stopped", "stopped", "none", "skipped")]:
                paginate.return_value = [{"events": []}, {"events": [good]}, {"events": []}]
                check_timer(logs, "group")
            for bad in [event("running", "available", "none", "skipped"),
                        event("stopped", "available", "none", "skipped"),
                        event("stopped", "stopped", "none", "sent"), {"timestamp": 999_000, "message": "incomplete"}]:
                paginate.return_value = [{"events": [valid]}, {"events": [bad]}]
                with self.assertRaises(SystemExit):
                    check_timer(logs, "group")
            paginate.return_value = [{"events": [dict(valid, timestamp=1)]}]
            with self.assertRaises(SystemExit):
                check_timer(logs, "group")

    def test_snapshot_requires_encryption_and_availability(self):
        now = datetime.now(timezone.utc)
        rds = Mock()
        rds.describe_db_instances.return_value = {"DBInstances": [
            dict(StorageEncrypted=True, BackupRetentionPeriod=1, LatestRestorableTime=now)]}
        for state, encrypted in [("creating", True), ("available", False)]:
            rds.describe_db_snapshots.return_value = {"DBSnapshots": [dict(Status=state, Encrypted=encrypted)]}
            with self.assertRaisesRegex(SystemExit, "snapshot"):
                check_backups(rds, "test")
        rds.describe_db_snapshots.return_value = {"DBSnapshots": [
            dict(Status="available", Encrypted=True, SnapshotCreateTime=now)]}
        check_backups(rds, "test")
        rds.restore_db_instance_from_db_snapshot.assert_not_called()

    def test_scoped_versioned_reads_fail_closed(self):
        s3 = Mock()
        s3.get_bucket_versioning.return_value = {"Status": "Enabled"}
        key = "assessment/documents/" + hashlib.sha256(b"pdf").hexdigest() + ".pdf"
        row = dict(Key=key, VersionId="v1", Size=3)
        for item in [dict(IsTruncated=True), dict(DeleteMarkers=[{}]), dict(Versions=[]),
                     dict(Versions=[{**row, "Key": "other"}]), dict(Versions=[{**row, "Size": MAX_BYTES + 1}])]:
            s3.list_object_versions.return_value = {"Versions": [row], **item}
            with self.assertRaises(SystemExit):
                check_files(s3, "test")
        s3.get_object.assert_not_called()
        s3.list_object_versions.return_value = {"Versions": [row]}
        for data, version in [(b"bad", "v1"), (b"pdf", "v2"), (b"pdf", "v1")]:
            body = io.BytesIO(data)
            s3.get_object.return_value = dict(Body=StreamingBody(body, 3), ContentLength=3,
                                              VersionId=version, ServerSideEncryption="AES256")
            if data == b"pdf" and version == "v1":
                self.assertEqual(check_files(s3, "test")["documents"], 1)
            else:
                with self.assertRaises(SystemExit):
                    check_files(s3, "test")
            self.assertTrue(body.closed)
        s3.get_object.assert_called_with(Bucket="test", Key=key, VersionId="v1")
