"""Status, stop and private access for the deployed OrderFlow assessment."""
import argparse
from datetime import datetime, timezone
import json
import subprocess
import time

import boto3
from publish import REGION, get_stack, wait_for_host


def verify_stop_schedule(timer, instance, end):
    scheduler = boto3.client("scheduler", region_name=REGION)
    schedule = scheduler.get_schedule(Name=timer["ScheduleName"])
    target = schedule["Target"]
    if (schedule["State"] != "ENABLED" or schedule.get("ScheduleExpressionTimezone") != "UTC"
            or schedule["ScheduleExpression"] != end.strftime("at(%Y-%m-%dT%H:%M:%S)")
            or end <= datetime.now(timezone.utc)
            or schedule["FlexibleTimeWindow"]["Mode"] != "OFF"
            or target["Arn"] != "arn:aws:scheduler:::aws-sdk:ec2:stopInstances"
            or target["RoleArn"] != timer["StopRoleArn"]
            or json.loads(target.get("Input", "{}")) != {"InstanceIds": [instance]}):
        raise SystemExit("Shutdown schedule does not match this session. Check the rehearsal stack.")


def check_sync(app, sync, events, functions):
    """Validate the two event sources, fallback timer and the actual target before starting."""
    rule = events.describe_rule(Name=sync["RuleName"])
    pattern = json.loads(rule.get("EventPattern", "{}"))
    _, partition, _, region, account, _ = rule["Arn"].split(":", 5)
    resources = {f"arn:{partition}:ec2:{region}:{account}:instance/{app['InstanceId']}",
                 f"arn:{partition}:rds:{region}:{account}:db:{app['DatabaseInstanceId']}"}
    if (rule["State"] != "ENABLED" or rule.get("ScheduleExpression") != "rate(5 minutes)"
            or set(pattern.get("source", [])) != {"aws.ec2", "aws.rds"}
            or set(pattern.get("resources", [])) != resources
            or set(pattern.get("detail-type", [])) != {"EC2 Instance State-change Notification", "RDS DB Instance Event"}):
        raise SystemExit("Database sync rule is disabled or misconfigured. Check the db-sync stack.")
    targets = events.list_targets_by_rule(Rule=sync["RuleName"])["Targets"]
    function = functions.get_function_configuration(FunctionName=sync["FunctionName"])
    env = function.get("Environment", {}).get("Variables", {})
    if ([t["Arn"] for t in targets] != [function["FunctionArn"]] or function["State"] != "Active"
            or env.get("APP_INSTANCE") != app["InstanceId"] or env.get("DATABASE") != app["DatabaseInstanceId"]):
        raise SystemExit("Database controller target mismatch. Check the db-sync stack.")
    print("Database sync enabled. EC2 and RDS events plus a five-minute check.", flush=True)
    return env.get("TICK_URL")


def verify_controller(app, stack):
    sync, _ = get_stack(stack + "-db-sync")
    tick = check_sync(app, sync, boto3.client("events", region_name=REGION), boto3.client("lambda", region_name=REGION))
    return {**sync, "TickUrl": tick}


def state(app, ec2, rds):
    instance = ec2.describe_instances(InstanceIds=[app["InstanceId"]])["Reservations"][0]["Instances"][0]
    database = rds.describe_db_instances(DBInstanceIdentifier=app["DatabaseInstanceId"])["DBInstances"][0]
    return instance["State"]["Name"], database["DBInstanceStatus"], database.get("AutomaticRestartTime")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["status", "stop", "tunnel"])
    parser.add_argument("--stack", default="orderflow")
    args = parser.parse_args()
    app, _ = get_stack(args.stack)
    ec2 = boto3.client("ec2", region_name=REGION)
    rds = boto3.client("rds", region_name=REGION)
    if args.action == "tunnel":
        if state(app, ec2, rds)[0] not in ("running", "pending"):
            raise SystemExit("Start a bounded session before connecting.")
        print("Waiting for Session Manager and MySQL...", flush=True)
        wait_for_host(app)
        print("Open http://localhost:3230 once the tunnel is ready. Interrupting the tunnel leaves the shutdown timer armed.", flush=True)
        subprocess.run(["aws", "--region", REGION, "ssm", "start-session", "--target", app["InstanceId"],
                        "--document-name", "AWS-StartPortForwardingSession",
                        "--parameters", '{"portNumber":["3230"],"localPortNumber":["3230"]}'], check=True)
        return
    last = None
    stop_requested = False
    for _ in range(121):
        host, database, restart = state(app, ec2, rds)
        current = (host, database)
        if current != last:
            print("EC2", host, "RDS", database, flush=True)
        if args.action == "status" or current == ("stopped", "stopped"):
            if restart:
                print("Next AWS RDS restart", restart.isoformat(), flush=True)
            verify_controller(app, args.stack)
            return
        if host == "running" and not stop_requested:
            ec2.stop_instances(InstanceIds=[app["InstanceId"]])
            stop_requested = True
        if host not in ("pending", "running", "stopping", "stopped"):
            raise SystemExit("Check the EC2 transition before retrying.")
        last = current
        time.sleep(10)
    raise SystemExit("Shutdown incomplete. Check the database controller log and database events.")


if __name__ == "__main__":
    main()
