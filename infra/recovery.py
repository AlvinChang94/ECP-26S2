"""Verify the live assessment, optionally exercising a compatible rollback and return."""
import argparse
import base64
from datetime import datetime, timezone
from pathlib import Path
import re

import boto3

from publish import REGION, get_stack, maintenance_host, run_release_command, wait_for_host
from session import verify_controller, verify_stop_schedule
from verify_assessment import check_backups, check_files, check_timer


def require_idle(stack, ssm, instance):
    sessions = ssm.describe_sessions(State="Active", Filters=[{"key": "Target", "value": instance}])
    if sessions.get("NextToken") or sessions["Sessions"]:
        raise SystemExit("Close Session Manager connections before a rehearsal.")
    sqs = boto3.client("sqs", region_name=REGION)
    names = ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"]
    for suffix in ("-work", "-inbound"):
        queues, _ = get_stack(stack + suffix, optional=suffix == "-inbound")
        if not queues and suffix == "-inbound":
            continue
        counts = sqs.get_queue_attributes(QueueUrl=queues["QueueUrl"], AttributeNames=names)["Attributes"]
        if any(counts.get(name) != "0" for name in names):
            raise SystemExit("Work queue is busy. No release changed.")


def recovery(stack, expected=None, measure=False):
    if measure and expected:
        raise SystemExit("Measure reads separately from a rollback.")
    if expected and (len(set(expected)) != 2 or any(not re.fullmatch("[a-f0-9]{64}", digest) for digest in expected)):
        raise SystemExit("Specify two distinct full release digests from the read-only check.")
    app = maintenance_host(stack, "Recovery verification")
    instance = app["InstanceId"]
    sync = verify_controller(app, stack)
    ssm = wait_for_host(app)
    check_timer(boto3.client("logs", region_name=REGION), sync["LogGroup"])
    check_backups(boto3.client("rds", region_name=REGION), app["DatabaseInstanceId"])
    check_files(boto3.client("s3", region_name=REGION), app["DocumentBucketName"])
    stop_at = 0
    if expected:
        require_idle(stack, ssm, instance)
        timer, params = get_stack(stack + "-rehearsal")
        end = datetime.strptime(params["StopAt"], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
        verify_stop_schedule(timer, instance, end)
        stop_at = int(end.timestamp())
    # The script runs to completion under one lock even if the operator disconnects.
    directory = Path(__file__).parent / "ec2"
    host = base64.b64encode((directory / "rehearse.py").read_bytes()).decode()
    probe = base64.b64encode((directory / "verify-live.ts").read_bytes()).decode()
    command = f"""set -eu
umask 077
exec 9>/var/lock/orderflow-release
flock -n 9
echo '{host}' | base64 -d | python3 -I - '{probe}' {stop_at} {"--measure" if measure else " ".join(expected or [])}
"""
    run_release_command(ssm, instance, command, "recovery")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack", default="orderflow")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--measure", action="store_true", help="Run 20 warm read samples per view in an idle synthetic assessment.")
    mode.add_argument("--rehearse", nargs=2, metavar=("CURRENT", "PREVIOUS"),
                        help="Briefly restart the private web app and worker twice. Requires an idle assessment.")
    args = parser.parse_args()
    recovery(args.stack, args.rehearse, args.measure)
