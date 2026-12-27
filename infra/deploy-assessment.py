"""Versioned Free Plan deployment. Never replace a server, database or storage implicitly."""
from pathlib import Path
import argparse
from datetime import datetime, timedelta, timezone
import os
import re
import time
import uuid

import boto3
from botocore.exceptions import ClientError
import yaml

from publish import guard, REGION
from session import verify_controller, verify_stop_schedule

ROOT = Path(__file__).resolve().parents[1]


def stack(name):
    try:
        return cf.describe_stacks(StackName=name)["Stacks"][0]
    except ClientError as err:
        if "does not exist" in err.response["Error"]["Message"]:
            return None
        raise


def outputs(name):
    return {entry["OutputKey"]: entry["OutputValue"] for entry in stack(name)["Outputs"]}


def preview(name, template, params):
    existing = stack(name)
    body = (ROOT / "infra" / template).read_text()
    if existing and existing["StackStatus"] != "REVIEW_IN_PROGRESS" and template == "orderflow.yaml":
        # Retain existing disabled resources without allocating them on new stacks.
        if any(item["OutputKey"] == "JobsScheduleName" for item in existing.get("Outputs", [])):
            params["PreserveLegacyJobs"] = "true"
        # EC2 treats a user-data edit as a possible instance replacement. Preserve
        # the boot script of existing hosts. SSM installs every subsequent release.
        original = cf.get_template(StackName=name, TemplateStage="Original")["TemplateBody"]
        if isinstance(original, str) and "  RepoUrl:" in original:
            for start, end in [("      UserData:", "  AppElasticIpAssociation:"), ("  RepoUrl:", "  InstanceType:")]:
                old = original[original.index(start):original.index(end)]
                body = body[:body.index(start) if start in body else body.index(end)] + old + body[body.index(end):]
    keys = yaml.load(body, Loader=yaml.BaseLoader).get("Parameters", {})
    previous = {param["ParameterKey"] for param in (existing or {}).get("Parameters", [])}
    parameters = []
    for key in keys:
        if key in params:
            parameters.append({"ParameterKey": key, "ParameterValue": params[key]})
        elif key in previous:
            parameters.append({"ParameterKey": key, "UsePreviousValue": True})
        elif "Default" not in keys[key]:
            raise SystemExit(f"Missing stack input {key}.")
    kind = "UPDATE" if existing and existing["StackStatus"] != "REVIEW_IN_PROGRESS" else "CREATE"
    result = cf.create_change_set(StackName=name, ChangeSetName="release-" + uuid.uuid4().hex,
        ChangeSetType=kind, TemplateBody=body, Parameters=parameters, Capabilities=["CAPABILITY_IAM"])
    change = result["Id"]
    for _ in range(100):
        # Resolve property references for the controller. The summary alone can
        # propagate an unchanged rule ARN into a conditional permission replacement.
        # Never log property values, which can include protected settings.
        plan = cf.describe_change_set(ChangeSetName=change, IncludePropertyValues=template == "db-sync.yaml")
        if plan["Status"] == "CREATE_COMPLETE":
            break
        if plan["Status"] == "FAILED":
            if "didn't contain changes" in plan["StatusReason"] or "No updates" in plan["StatusReason"]:
                cf.delete_change_set(ChangeSetName=change)
                print(name, "unchanged")
                return None
            raise SystemExit(name + " change set failed. Inspect CloudFormation events.")
        time.sleep(2)
    else:
        raise SystemExit(name + " preview timeout.")
    if "NextToken" in plan:
        raise SystemExit("Change set exceeds the review limit.")
    safe = True
    for entry in plan["Changes"]:
        res = entry["ResourceChange"]
        print(name, res["Action"], res["LogicalResourceId"], "replacement", res.get("Replacement", "-"), flush=True)
        if (res["Action"] not in ("Add", "Modify")
                or (res["Action"] == "Modify" and res.get("Replacement") != "False")):
            safe = False
    if not safe:
        raise SystemExit("Change set retained for review. Refusing removal or potential replacement.")
    if args.plan:
        print("Preview ready", plan["ChangeSetName"])
        return None
    cf.execute_change_set(ChangeSetName=change)
    cf.get_waiter("stack_" + kind.lower() + "_complete").wait(StackName=name, WaiterConfig={"Delay": 10, "MaxAttempts": 300})
    print(name, "applied", flush=True)


def reminder_queues(name):
    work = name + "-work"
    existing = (stack(work) or {}).get("Outputs", [])
    retain = any(row["OutputKey"] == "Schedule" for row in existing)
    preview(work, "work.yaml", {"RetainOldSchedule": "true" if retain else "false"})


def controller(name, app, queues):
    # Bind to the same queue as the worker, in this account and region only.
    queue = queues["TickUrl"].rsplit("/", 1)[-1]
    arn = queues["TickArn"]
    if (not re.fullmatch(rf"arn:aws:sqs:{REGION}:[0-9]{{12}}:[a-zA-Z0-9_-]{{1,80}}", arn)
            or arn.split(":")[-1] != queue
            or queues["TickUrl"] != f"https://sqs.{REGION}.amazonaws.com/{arn.split(':')[4]}/{queue}"):
        raise SystemExit("Invalid reminder queue outputs. Check the work stack.")
    preview(name + "-db-sync", "db-sync.yaml", {"InstanceId": app["InstanceId"],
            "DatabaseInstanceId": app["DatabaseInstanceId"], "TickQueueName": queue})


def infrastructure(name):
    identity, work = name + "-identity", name + "-work"
    auth = {"WebOrigin": args.origin}
    if args.mobile_callback:
        auth["MobileCallback"] = args.mobile_callback
    preview(identity, "identity.yaml", auth)
    reminder_queues(name)
    if args.plan and (not (stack(identity) or {}).get("Outputs") or not (stack(work) or {}).get("Outputs")):
        return
    pool = outputs(identity)
    queues = outputs(work)
    params = {"StaffPoolArn": pool["PoolArn"], "WorkQueueArn": queues["QueueArn"], "TickQueueArn": queues["TickArn"]}
    for key, env in [("SenderEmail", "SENDER_EMAIL"), ("DemoInbox", "DEMO_INBOX")]:
        if os.getenv(env):
            params[key] = os.environ[env]
    preview(name, "orderflow.yaml", params)
    if not args.plan or (stack(name) or {}).get("Outputs"):
        app = outputs(name)
        controller(name, app, queues)


def mail_stack(name, domain, activate=False, deactivate=False):
    if not re.fullmatch(r"([a-z0-9][a-z0-9-]*\.){2,}[a-z]{2,63}", domain):
        raise SystemExit("Mail needs a dedicated lowercase subdomain.")
    ses = boto3.client("ses", region_name=REGION)
    if not deactivate:
        verified = ses.get_identity_verification_attributes(Identities=[domain])["VerificationAttributes"]
        if verified.get(domain, {}).get("VerificationStatus") != "Success":
            raise SystemExit("Verify the dedicated SES receiving subdomain in Singapore first.")
    mail = name + "-inbound"
    current = stack(mail)
    active = ses.describe_active_receipt_rule_set().get("Metadata", {}).get("Name")
    expected = {out["OutputKey"]: out["OutputValue"] for out in (current or {}).get("Outputs", [])}
    if active and active != expected.get("RuleSetName"):
        raise SystemExit("A different regional receipt rule set is active. No changes made.")
    if activate or deactivate:
        inputs = {x["ParameterKey"]: x["ParameterValue"] for x in (current or {}).get("Parameters", [])}
        if not expected.get("RuleSetName") or inputs.get("ReceivingDomain") != domain:
            raise SystemExit("Prepare the matching mail stack first.")
        if deactivate:
            if active and not args.plan:
                ses.set_active_receipt_rule_set()
            print("Dedicated mail rule set", "deactivation preview" if args.plan else "inactive")
            return
        if current["StackStatus"] not in ("CREATE_COMPLETE", "UPDATE_COMPLETE"):
            raise SystemExit("Prepare the matching mail stack before activation.")
        if not active and not args.plan:
            ses.set_active_receipt_rule_set(RuleSetName=expected["RuleSetName"])
        print("Dedicated mail rule set", "preview" if args.plan else "active")
        return
    sender = os.getenv("APPROVED_MAIL_SENDER", "")
    if not sender:
        raise SystemExit("Set APPROVED_MAIL_SENDER to the authorized test mailbox.")
    role = cf.describe_stack_resource(StackName=name, LogicalResourceId="InstanceRole")["StackResourceDetail"]
    preview(mail, "inbound.yaml", {"ApplicationRole": role["PhysicalResourceId"], "ReceivingDomain": domain,
                                    "ApprovedSender": sender})


def start_session(name, minutes):
    app = outputs(name)
    instance = app["InstanceId"]
    ec2 = boto3.client("ec2", region_name=REGION)
    host = ec2.describe_instances(InstanceIds=[instance])["Reservations"][0]["Instances"][0]
    groups = ec2.describe_security_groups(GroupIds=[x["GroupId"] for x in host["SecurityGroups"]])["SecurityGroups"]
    if any(group["IpPermissions"] for group in groups):
        raise SystemExit("Unexpected network ingress. Inspect stack drift before starting.")
    running = host["State"]["Name"] == "running"
    if not (running and args.release) and host["State"]["Name"] != "stopped":
        raise SystemExit("Only start a stopped host with --session.")
    verify_controller(app, name)
    end = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(minutes=minutes)
    preview(name + "-rehearsal", "rehearsal.yaml", {"InstanceId": instance, "StopAt": end.strftime("%Y-%m-%dT%H:%M:%S")})
    if not args.plan:
        verify_stop_schedule(outputs(name + "-rehearsal"), instance, end)
        if not running:
            ec2.start_instances(InstanceIds=[instance])
        print("Session started. Scheduled stop", end.isoformat(), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--stack", default="orderflow")
    parser.add_argument("--origin", default="http://localhost:3230")
    parser.add_argument("--mobile-callback", default=os.getenv("MOBILE_CALLBACK"))
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--release", action="store_true", help="Apply infrastructure and schedule a 45-minute build window")
    parser.add_argument("--session", type=int, choices=range(15, 121), metavar="MINUTES")
    parser.add_argument("--automation", action="store_true", help="Update only the controller and job queues on an existing installation")
    parser.add_argument("--review", action="store_true", help="Provision the separate preproduction Well-Architected workload")
    parser.add_argument("--prepare-mail", metavar="SUBDOMAIN")
    parser.add_argument("--activate-mail", metavar="SUBDOMAIN")
    parser.add_argument("--deactivate-mail", metavar="SUBDOMAIN")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{1,50}", args.stack):
        raise SystemExit("Invalid stack name")
    cf = boto3.client("cloudformation", region_name=REGION)
    if sum(bool(x) for x in [args.session, args.release, args.prepare_mail, args.activate_mail, args.deactivate_mail, args.review, args.automation]) > 1:
        parser.error("Choose only one deployment operation")
    if not args.deactivate_mail:
        guard()
    if args.deactivate_mail:
        mail_stack(args.stack, args.deactivate_mail, deactivate=True)
    elif args.automation:
        # Install the replacement timer before retiring the previous one.
        controller(args.stack, outputs(args.stack), outputs(args.stack + "-work"))
        reminder_queues(args.stack)
    elif args.review:
        preview(args.stack + "-review", "review.yaml", {})
    elif args.prepare_mail or args.activate_mail:
        mail_stack(args.stack, args.prepare_mail or args.activate_mail, bool(args.activate_mail))
    elif args.session:
        start_session(args.stack, args.session)
    else:
        infrastructure(args.stack)
        if args.release and not args.plan:
            start_session(args.stack, 45)
