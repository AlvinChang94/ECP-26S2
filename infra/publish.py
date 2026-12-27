"""Publish a content-addressed application source bundle and activate it via SSM."""
import argparse
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import shlex
import tarfile
import time

import boto3
from botocore.exceptions import ClientError

ROOT = Path(__file__).resolve().parents[1]
REGION = "ap-southeast-1"


def bundle():
    names = {"package.json", "package-lock.json", "tsconfig.json", "next.config.ts",
             "prisma.config.ts", "prisma.mysql.config.ts", "scripts/make-mysql-schema.mjs",
             "scripts/copy-pdf-worker.mjs", "infra/ec2/install-assessment.sh", "infra/ec2/assessment-db.mjs",
             "infra/ec2/activate.py", "infra/ec2/prune.py"}
    names.update("scripts/aws/" + name + ".ts" for name in ("import-reference", "worker", "bind-staff", "evaluate-payments", "scan-fixture"))
    for directory, extensions in [("src", {".ts", ".tsx", ".css", ".svg", ".ico"}),
                                  ("prisma", {".sql", ".prisma", ".toml"})]:
        for path in (ROOT / directory).rglob("*"):
            if path.suffix in extensions and "generated" not in path.parts and ".test." not in path.name and path.is_file():
                names.add(str(path.relative_to(ROOT)))
    for name in ("items", "vendors", "customers", "customerOrders", "staff", "goodsReceipts", "purchaseOrders"):
        file = "data/navision/" + name + ".json"
        if not json.loads((ROOT / file).read_text())["_note"].startswith("SYNTHETIC SAMPLE DATA"):
            raise SystemExit("Reference snapshot is not synthetic.")
        names.add(file)
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as archive:
        for name in sorted(names):
            file = ROOT / name
            if file.is_symlink() or not file.resolve().is_relative_to(ROOT) or file.name.startswith("."):
                raise SystemExit("Invalid release input.")
            data = file.read_bytes()
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o644
            archive.addfile(entry, io.BytesIO(data))
    return gzip.compress(raw.getvalue(), mtime=0)


def get_stack(name, optional=False):
    try:
        stack = boto3.client("cloudformation", region_name=REGION).describe_stacks(StackName=name)["Stacks"][0]
    except ClientError as exc:
        if optional and exc.response["Error"]["Code"] == "ValidationError" and "does not exist" in exc.response["Error"]["Message"]:
            return {}, {}
        raise
    if optional and stack.get("StackStatus") == "REVIEW_IN_PROGRESS":
        return {}, {}
    if optional and stack["StackStatus"] not in ("CREATE_COMPLETE", "UPDATE_COMPLETE"):
        raise SystemExit("Optional mail stack is unhealthy. Refusing a partial configuration.")
    return ({v["OutputKey"]: v["OutputValue"] for v in stack["Outputs"]},
            {p["ParameterKey"]: p["ParameterValue"] for p in stack.get("Parameters", [])})


def wait_for_host(app):
    instance = app["InstanceId"]
    ssm = boto3.client("ssm", region_name=REGION)
    rds = boto3.client("rds", region_name=REGION)
    for _ in range(100):
        agents = ssm.describe_instance_information(Filters=[{"Key": "InstanceIds", "Values": [instance]}])["InstanceInformationList"]
        db = rds.describe_db_instances(DBInstanceIdentifier=app["DatabaseInstanceId"])["DBInstances"][0]
        if db["DBInstanceStatus"] == "available" and agents and agents[0]["PingStatus"] == "Online":
            return ssm
        time.sleep(10)
    raise SystemExit("Host and database did not become ready in time.")


def check_bedrock():
    """Check the account's applied APAC Nova Lite limits without invoking the model."""
    quotas = boto3.client("service-quotas", region_name=REGION)
    limits = {
        "L-45E0AD92": "daily model tokens (base quota)",
        "L-89F8391A": "cross-region requests per minute",
        "L-7C42E72A": "cross-region tokens per minute",
    }
    blocked = []
    for code, label in limits.items():
        result = quotas.get_service_quota(ServiceCode="bedrock", QuotaCode=code)["Quota"]
        if "Amazon Nova Lite" not in result["QuotaName"] or result["QuotaCode"] != code:
            raise SystemExit("Quota definition changed. Inspect the Singapore service quotas.")
        print("Nova Lite", label, result["Value"])
        if result["Value"] <= 0:
            blocked.append(code)
    if blocked:
        raise SystemExit("Zero Bedrock quota. Keep --calls 0. No inference or quota change requested.")
    print("Positive quotas. Model access and remaining capacity still require a live test.")


def guard():
    plan = boto3.client("freetier", region_name="us-east-1").get_account_plan_state()
    if (plan["accountPlanType"] != "FREE" or plan["accountPlanStatus"] != "ACTIVE"
            or float(plan["accountPlanRemainingCredits"]["amount"]) < 2):
        raise SystemExit("Requires an active AWS Free Plan with at least $2 in remaining credits.")


def store_release(s3, bucket, key, content, digest):
    checksum = base64.b64encode(bytes.fromhex(digest)).decode()
    for attempt in range(3):
        try:
            result = s3.put_object(Bucket=bucket, Key=key, Body=content, ServerSideEncryption="AES256",
                                   IfNoneMatch="*", ChecksumSHA256=checksum)
        except ClientError as error:
            code = error.response["Error"]["Code"]
            if code == "ConditionalRequestConflict" and attempt < 2:
                continue
            if code != "PreconditionFailed":
                raise
            result = s3.head_object(Bucket=bucket, Key=key, ChecksumMode="ENABLED")
        if (result.get("ChecksumSHA256") != checksum or result.get("ServerSideEncryption") != "AES256"
                or not result.get("VersionId") or result["VersionId"] == "null"):
            raise SystemExit("Missing or mismatched release checksum, encryption or version.")
        return result["VersionId"]


def publish(args):
    content = bundle()
    digest = hashlib.sha256(content).hexdigest()
    print("Source SHA-256", digest, flush=True)
    if args.check:
        return
    guard()
    if args.calls:
        check_bedrock()
    app, params = get_stack(args.stack)
    identity, _ = get_stack(args.stack + "-identity")
    work, _ = get_stack(args.stack + "-work")
    bucket = app["DocumentBucketName"]
    key = f"releases/{digest}.tar.gz"
    config = {"master": app["DatabaseSecret"], "runtime": app["RuntimeSecret"], "signing": app["SigningSecret"],
              "dbHost": app["DatabaseEndpoint"], "environment": {
                  "AUTH_MODE": "cognito", "ORDERFLOW_ENV": "aws", "AWS_REGION": REGION, "APP_BASE_URL": identity["Origin"],
                  "COGNITO_POOL_ID": identity["PoolId"], "COGNITO_CLIENT_ID": identity["ClientId"], "COGNITO_DOMAIN": identity["Domain"],
                  "DATA_PACK": "synthetic", "DATABASE_SSL": "true", "QUEUE_URL": work["QueueUrl"], "TICK_URL": work["TickUrl"],
                  "BEDROCK_DAILY_CALLS": str(args.calls),
                  "STORAGE_BACKEND": "s3", "S3_BUCKET": bucket, "NOTIFIER": "ses",
                  "AI_PARAMETER_PREFIX": f"/{args.stack}/assessment/ai",
              }}
    # Mirror IAM's boundary, without selecting the active sender or destination.
    config["emailPolicy"] = {"sender": params["SenderEmail"], "inbox": params["DemoInbox"]}
    mail, _ = get_stack(args.stack + "-inbound", optional=True)
    if mail:
        config["environment"].update(MAIL_QUEUE_URL=mail["QueueUrl"], MAIL_BUCKET=mail["Bucket"])
    if identity.get("MobileClientId"):
        config["environment"]["COGNITO_MOBILE_CLIENT_ID"] = identity["MobileClientId"]
    s3 = boto3.client("s3", region_name=REGION)
    print("Waiting for SSM and MySQL", flush=True)
    ssm = wait_for_host(app)
    version = store_release(s3, bucket, key, content, digest)
    sh = shlex.quote
    settings = base64.b64encode(json.dumps(config).encode()).decode()
    command = f"""set -eu
umask 077
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cd "$stage"
aws s3api get-object --region {REGION} --bucket {sh(bucket)} --key {sh(key)} --version-id {sh(version)} release.tar.gz >/dev/null
echo '{digest}  release.tar.gz' | sha256sum --check --status
echo '{settings}' | base64 -d > bootstrap.json
tar -xzf release.tar.gz infra/ec2/install-assessment.sh infra/ec2/activate.py infra/ec2/prune.py
bash infra/ec2/install-assessment.sh '{digest}' "$stage/bootstrap.json" > /var/log/orderflow-assessment-install.log 2>&1
"""
    run_release_command(ssm, app["InstanceId"], command, digest)


def maintenance_host(stack, action):
    guard()
    app, _ = get_stack(stack)
    host = boto3.client("ec2", region_name=REGION).describe_instances(InstanceIds=[app["InstanceId"]])
    if host["Reservations"][0]["Instances"][0]["State"]["Name"] != "running":
        raise SystemExit(action + " requires a running session. No instance started.")
    return app


def rollback(stack):
    app = maintenance_host(stack, "Rollback")
    command = """set -eu
umask 077
exec 9>/var/lock/orderflow-release
flock -n 9
python3 -I /opt/orderflow-assessment/activate.py --rollback >> /var/log/orderflow-assessment-install.log 2>&1
"""
    run_release_command(wait_for_host(app), app["InstanceId"], command, "rollback")


def cleanup(stack, dry_run):
    app = maintenance_host(stack, "Cleanup")
    # Run the same code before the first upgrade, even on a nearly full host.
    source = base64.b64encode((ROOT / "infra/ec2/prune.py").read_bytes()).decode()
    command = f"""set -eu
umask 077
exec 9>/var/lock/orderflow-release
flock -n 9
echo '{source}' | base64 -d | python3 -I - all {"--dry-run" if dry_run else ""}
"""
    run_release_command(boto3.client("ssm", region_name=REGION), app["InstanceId"], command, "cleanup")


def run_release_command(ssm, instance, command, digest):
    result = ssm.send_command(InstanceIds=[instance], DocumentName="AWS-RunShellScript", Comment="OrderFlow assessment " + digest[:16],
        TimeoutSeconds=1800, Parameters={"commands": [command], "executionTimeout": ["1800"]})
    for _ in range(210):
        time.sleep(10)
        try:
            invocation = ssm.get_command_invocation(CommandId=result["Command"]["CommandId"], InstanceId=instance)
            state = invocation["Status"]
        except ClientError as exc:
            if exc.response["Error"]["Code"] == "InvocationDoesNotExist":
                continue
            raise
        if state in ("Pending", "InProgress", "Delayed"):
            continue
        if digest in ("cleanup", "recovery"):
            print(invocation.get("StandardOutputContent", "").rstrip())
            if state != "Success":
                raise SystemExit(digest.title() + " " + state + ". Check the SSM command and deployment links.")
            return
        if state != "Success":
            raise SystemExit("Release " + state + ". Inspect the protected EC2 installation log.")
        print("Rollback healthy" if digest == "rollback" else "Healthy release " + digest, flush=True)
        return
    raise SystemExit("SSM command still running. Check its status before retrying.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--stack", default="orderflow")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--rollback", action="store_true")
    mode.add_argument("--cleanup", choices=("preview", "apply"))
    mode.add_argument("--check-bedrock", action="store_true", help="Read applied quotas only and exit")
    parser.add_argument("--calls", type=int, choices=range(101), default=0, metavar="DAILY_BEDROCK_LIMIT")
    args = parser.parse_args()
    if not re.fullmatch("[A-Za-z][A-Za-z0-9-]{1,50}", args.stack):
        raise SystemExit("Invalid stack name")
    if args.rollback:
        if args.calls:
            parser.error("Rollback uses the previous configuration unchanged.")
        rollback(args.stack)
    elif args.cleanup:
        if args.calls:
            parser.error("Cleanup cannot change provider settings.")
        cleanup(args.stack, args.cleanup == "preview")
    elif args.check_bedrock:
        check_bedrock()
    else:
        publish(args)
