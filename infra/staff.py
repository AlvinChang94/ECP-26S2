"""Operator commands for the synthetic assessment roster. Credentials stay off SSM."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import time

import boto3

ROOT = Path(__file__).resolve().parents[1]
REGION = "ap-southeast-1"
ROSTER = {row["id"]: row["role"] for row in json.loads((ROOT / "data/navision/staff.json").read_text())["staff"]}


def outputs(name):
    cf = boto3.client("cloudformation", region_name=REGION)
    return {i["OutputKey"]: i["OutputValue"] for i in cf.describe_stacks(StackName=name)["Stacks"][0]["Outputs"]}


def run(instance, command):
    ssm = boto3.client("ssm", region_name=REGION)
    script = """set -eu
cd /opt/orderflow-assessment/current
export NODE_EXTRA_CA_CERTS=/opt/orderflow-assessment/rds-ca.pem PATH=/opt/node/bin:/usr/local/bin:/bin:/usr/bin
node --env-file=/opt/orderflow-assessment/runtime.env --import tsx """ + command
    response = ssm.send_command(InstanceIds=[instance], DocumentName="AWS-RunShellScript",
        Comment="OrderFlow roster sync", TimeoutSeconds=60,
        Parameters={"commands": [script], "executionTimeout": ["60"]})
    for _ in range(65):
        time.sleep(2)
        try:
            state = ssm.get_command_invocation(CommandId=response["Command"]["CommandId"], InstanceId=instance)["Status"]
        except ssm.exceptions.InvocationDoesNotExist:
            continue
        if state == "Success":
            return
        if state not in ("Pending", "Delayed", "InProgress"):
            break
    raise SystemExit("Staff sync refused or timed out. Check the identity, group and existing binding.")


def initial_password(path, name):
    password = secrets.token_urlsafe(30) + "5@aZ"
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as receipt:
        receipt.write(name + "\n" + password + "\n")
    return password


def create_account(pool, staff):
    # No messages. A private local file records a unique temporary password before the first AWS write.
    name = "orderflow-" + staff
    folder = ROOT / "storage" / "staff"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / (name + ".txt")
    client = boto3.client("cognito-idp", region_name=REGION)
    request = dict(UserPoolId=pool, Username=name)
    password = initial_password(path, name)
    try:
        client.admin_create_user(**request, MessageAction="SUPPRESS", TemporaryPassword=password)
    except client.exceptions.UsernameExistsException:
        path.unlink()
        raise SystemExit("Account already exists. Use bind to link it without changing its password.")
    client.admin_add_user_to_group(**request, GroupName=ROSTER[staff])
    print("Initial login saved privately in", path.relative_to(ROOT))
    return name


def renew_unclaimed(pool, staff):
    """Replace only an unclaimed synthetic invitation, never a chosen password."""
    client = boto3.client("cognito-idp", region_name=REGION)
    name = "orderflow-" + staff
    request = dict(UserPoolId=pool, Username=name)
    user = client.admin_get_user(**request)
    if not user["Enabled"] or user["UserStatus"] != "FORCE_CHANGE_PASSWORD":
        raise SystemExit("Refusing to change a disabled account or a password already chosen by a user.")
    folder = ROOT / "storage" / "staff"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / (name + ".txt")
    pending = folder / (name + ".new")
    password = initial_password(pending, name)
    client.admin_set_user_password(**request, Password=password, Permanent=False)
    pending.replace(path)
    print("Renewed initial login in", path.relative_to(ROOT))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--stack", default="orderflow")
    parser.add_argument("action", choices=["create", "bind", "disable", "remove-smoke", "check-simulator", "renew"])
    parser.add_argument("staff", choices=ROSTER.keys())
    parser.add_argument("username", nargs="?")
    args = parser.parse_args()
    username = args.username
    instance = outputs(args.stack)["InstanceId"]
    pool = outputs(args.stack + "-identity")["PoolId"]
    if os.getenv("COGNITO_POOL_ID", pool) != pool:
        raise SystemExit("Pool mismatch")
    if args.action == "renew":
        renew_unclaimed(pool, args.staff)
        return
    if args.action == "check-simulator":
        code = """const {usesSimulatorOnly} = require('./src/adapters/emailPolicy.ts');
require('./src/services/deps.ts').getDeps().then(async ({config, db}) => {
  try {
    if (config.dataPack !== 'synthetic' || config.notifier.kind !== 'ses' ||
      !await usesSimulatorOnly(db)) process.exitCode = 1;
  } finally { await db.$disconnect(); }
}).catch(() => { process.exitCode = 1; })"""
        run(instance, shlex.join(["-e", code]))
        return
    if args.action == "create":
        username = create_account(pool, args.staff)
    if args.action == "remove-smoke":
        if not re.fullmatch("smoke-[0-9a-f]{24}", username or ""):
            raise SystemExit("Only temporary test logins can be removed")
        # The exact, random username guards the cascading session delete.
        code = """const {getDeps} = require('./src/services/deps.ts');
getDeps().then(async ({db, config}) => {
  if (config.dataPack !== 'synthetic') throw Error();
  await db.staffBinding.deleteMany({where: {staffId: process.argv[1], username: process.argv[2]}});
  await db.$disconnect();
})"""
        run(instance, shlex.join(["-e", code, args.staff, username]))
    else:
        if args.action == "disable":
            username = "--disable"
        elif not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_@.+-]{0,126}", username or ""):
            raise SystemExit("Provide a Cognito username.")
        run(instance, shlex.join(["scripts/aws/bind-staff.ts", args.staff, username]))
    print(args.staff, args.action, "complete")


if __name__ == "__main__":
    main()
