"""Read-only controller, backup and file checks for the small synthetic assessment."""
import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import re
import time

import boto3

from controls import check_controls
from publish import get_stack, REGION
from session import verify_controller

MAX_BYTES = 64 * 1024 * 1024


def check_timer(logs, group):
    # EC2 or RDS change events alone do not prove the fallback timer runs.
    now = int(time.time() * 1000)
    since = now - 900_000
    pages = logs.get_paginator("filter_log_events").paginate(logGroupName=group, startTime=since, endTime=now,
                                                           filterPattern='"aws.events" "action"')
    events = [event for page in pages for event in page["events"] if since <= event["timestamp"] <= now]
    if not events:
        raise SystemExit("No scheduled database check in the last 15 minutes. Inspect the db-sync log.")
    event = max(events, key=lambda row: row["timestamp"])
    # Parse only the fixed summary emitted by the scheduled handler. Do not print raw logs.
    summary = re.fullmatch(r"aws.events \{'ec2': '([a-z-]+)', 'rds': '([a-z0-9-]+)', "
                           r"'action': '(none|start|stop|deferred)', 'tick': '(sent|skipped)'\}",
                           event["message"].strip())
    if not summary:
        raise SystemExit("Incomplete scheduled controller result. Check the deployed Lambda version.")
    host, db, action, tick = summary.groups()
    expected = "none"
    if host in ("pending", "running") and db == "stopped":
        expected = "start"
    elif host == "stopped" and db == "available":
        expected = "stop"
    if action != expected and not (action == "deferred" and expected != "none"):
        raise SystemExit("Scheduled controller action disagrees with observed power states.")
    if (tick == "sent") != (host == "running" and db == "available"):
        raise SystemExit("Scheduled reminder dispatch disagrees with observed power states.")
    last = datetime.fromtimestamp(event["timestamp"] / 1000, tz=timezone.utc)
    print("Latest scheduled controller result", last.isoformat(), "EC2", host, "RDS", db, "action", action, "tick", tick)


def check_backups(rds, database, db=None):
    if db is None:
        db = rds.describe_db_instances(DBInstanceIdentifier=database)["DBInstances"][0]
    if not (db["StorageEncrypted"] and db["BackupRetentionPeriod"] and db.get("LatestRestorableTime")):
        raise SystemExit("Missing database encryption, retention or point-in-time recovery evidence.")
    backups = rds.describe_db_snapshots(DBInstanceIdentifier=database, SnapshotType="automated")
    available = [row["SnapshotCreateTime"] for row in backups["DBSnapshots"]
                 if row["Status"] == "available" and row["Encrypted"]]
    if not available:
        raise SystemExit("No available encrypted automated snapshot.")
    print("Backup retention in days", db["BackupRetentionPeriod"])
    print("Newest encrypted automated snapshot", max(available).isoformat())
    print("Latest restorable database time", db["LatestRestorableTime"].isoformat())


def check_files(s3, bucket):
    if s3.get_bucket_versioning(Bucket=bucket).get("Status") != "Enabled":
        raise SystemExit("Bucket versioning is not enabled.")
    listing = s3.list_object_versions(Bucket=bucket, Prefix="assessment/", MaxKeys=100)
    rows = listing.get("Versions", [])
    if listing.get("IsTruncated") or sum(row["Size"] for row in rows) > MAX_BYTES:
        raise SystemExit("Assessment exceeds the 100-version or 64 MiB verification limit. No files downloaded.")
    if not rows or listing.get("DeleteMarkers"):
        raise SystemExit("Assessment has no evidence or contains delete markers. Inspect version history.")
    counts = Counter()
    for row in rows:
        key, version = row["Key"], row["VersionId"]
        name = re.fullmatch(r"assessment/(documents|exports)/([a-f0-9]{64})\.(pdf|json)", key)
        if (not name or not version or version == "null" or row["Size"] <= 0 or
                (name[1] == "documents") != (name[3] == "pdf")):
            raise SystemExit("Unexpected assessment key, version or size.")
        obj = s3.get_object(Bucket=bucket, Key=key, VersionId=version)
        with closing(obj["Body"]) as body:
            if (obj.get("ServerSideEncryption") != "AES256" or obj.get("VersionId") != version
                    or obj["ContentLength"] != row["Size"]):
                raise SystemExit("Object metadata mismatch.")
            digest = hashlib.sha256()
            for chunk in body.iter_chunks(chunk_size=65536):
                digest.update(chunk)
            if digest.hexdigest() != name[2]:
                raise SystemExit("Assessment object failed SHA-256 verification.")
        counts[name[1]] += 1
    print(f"Verified encrypted S3 versions (PDFs {counts['documents']}, exports {counts['exports']})")
    return counts


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--stack", default="orderflow")
    parser.add_argument("--controls-only", action="store_true", help="Inspect configuration without reading files or requiring existing backups")
    args = parser.parse_args()
    app, params = get_stack(args.stack)
    sync = verify_controller(app, args.stack)
    rds = boto3.client("rds", region_name=REGION)
    s3 = boto3.client("s3", region_name=REGION)
    db = rds.describe_db_instances(DBInstanceIdentifier=app["DatabaseInstanceId"])["DBInstances"][0]
    check_controls(args.stack, app, params, db, rds, s3, sync)
    if args.controls_only:
        print("Configuration checks passed. No documents or messages read.")
        raise SystemExit(0)
    check_timer(boto3.client("logs", region_name=REGION), sync["LogGroup"])
    check_backups(rds, app["DatabaseInstanceId"], db)
    check_files(s3, app["DocumentBucketName"])
    print("Checks passed. No database restored or file compared to live database records.")
