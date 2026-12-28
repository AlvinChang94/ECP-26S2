"""Check the deployed assessment against the identity, work and storage templates.

Only control-plane reads. Do not fetch documents, secrets, users or queue payloads.
"""
import json

import boto3

from publish import get_stack, REGION

ROLES = {"sales", "finance", "purchase", "admin", "approver", "product_manager"}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def check_client(client, callback, minutes, logout=None):
    expected = {
        "AllowedOAuthFlowsUserPoolClient": True, "AllowedOAuthFlows": ["code"],
        "AllowedOAuthScopes": ["openid"], "SupportedIdentityProviders": ["COGNITO"],
        "ExplicitAuthFlows": ["ALLOW_REFRESH_TOKEN_AUTH"], "EnableTokenRevocation": True,
        "PreventUserExistenceErrors": "ENABLED", "CallbackURLs": [callback],
        "TokenValidityUnits": {"AccessToken": "minutes", "IdToken": "minutes", "RefreshToken": "days"},
        "AccessTokenValidity": minutes, "IdTokenValidity": minutes, "RefreshTokenValidity": 1,
    }
    for key, value in expected.items():
        require(client.get(key) == value, f"Cognito client setting differs from the identity template: {key}.")
    require(not client.get("ClientSecret") and client.get("LogoutURLs", []) == ([logout] if logout else []),
            "Unexpected Cognito client secret or sign-out destination.")


def check_identity(cognito, identity, params):
    pool_id = identity["PoolId"]
    pool = cognito.describe_user_pool(UserPoolId=pool_id)["UserPool"]
    mfa = cognito.get_user_pool_mfa_config(UserPoolId=pool_id)
    require(pool["Arn"] == identity["PoolArn"] and pool["AdminCreateUserConfig"]["AllowAdminCreateUserOnly"]
            and pool["AccountRecoverySetting"]["RecoveryMechanisms"] == [{"Name": "admin_only", "Priority": 1}],
            "Cognito must use the staff pool with administrator-only sign-up and recovery.")
    require(pool.get("Policies", {}).get("PasswordPolicy", {}).get("TemporaryPasswordValidityDays") == 2,
            "Temporary password expiry must match the two-day staff recovery window.")
    require(mfa.get("MfaConfiguration") == "ON" and mfa.get("SoftwareTokenMfaConfiguration", {}).get("Enabled")
            and not mfa.get("SmsMfaConfiguration") and not mfa.get("EmailMfaConfiguration"),
            "Cognito authenticator MFA differs from the staff policy.")
    groups = cognito.list_groups(UserPoolId=pool_id, Limit=60)
    require(not groups.get("NextToken") and {g["GroupName"] for g in groups["Groups"]} == ROLES,
            "Unexpected Cognito group roster. Check all six staff roles.")
    origin = params["WebOrigin"]
    require(identity["Origin"] == origin, "Cognito sign-in origin changed.")
    web = cognito.describe_user_pool_client(UserPoolId=pool_id, ClientId=identity["ClientId"])
    check_client(web["UserPoolClient"], origin + "/auth/callback", 30, origin + "/sign-in")
    callback = params.get("MobileCallback")
    require(bool(identity.get("MobileClientId")) == bool(callback), "Cognito mobile client and callback disagree.")
    if callback:
        require(callback.startswith("https://"), "Mobile callback must use HTTPS.")
        mobile = cognito.describe_user_pool_client(UserPoolId=pool_id, ClientId=identity["MobileClientId"])
        check_client(mobile["UserPoolClient"], callback, 15)
    print("Cognito invite-only, authenticator MFA, six groups, web client. Native client",
          "verified" if callback else "not provisioned")


def check_compute(ec2, rds, app, db):
    host = ec2.describe_instances(InstanceIds=[app["InstanceId"]])["Reservations"][0]["Instances"][0]
    require(host["MetadataOptions"]["HttpTokens"] == "required", "EC2 metadata tokens must be required.")
    volumes = [m["Ebs"]["VolumeId"] for m in host["BlockDeviceMappings"] if "Ebs" in m]
    require(volumes, "No EC2 volume found.")
    attached = ec2.describe_volumes(VolumeIds=volumes)["Volumes"]
    require({v["VolumeId"] for v in attached if v["Encrypted"]} == set(volumes), "Missing or unencrypted EBS volume.")
    require(db["Engine"] == "mysql" and db["StorageEncrypted"] and db["PubliclyAccessible"] is False
            and db["Endpoint"]["Port"] == 3306 and db["DBSubnetGroup"]["VpcId"] == host["VpcId"],
            "RDS must be encrypted and private in the application VPC.")
    pg = db["DBParameterGroups"]
    require(len(pg) == 1 and pg[0]["ParameterApplyStatus"] == "in-sync", "RDS parameter group not in sync.")
    tls = rds.describe_db_parameters(DBParameterGroupName=pg[0]["DBParameterGroupName"],
        Filters=[{"Name": "parameter-name", "Values": ["require_secure_transport"]}])
    require([p.get("ParameterValue") for p in tls["Parameters"] if p["ParameterName"] == "require_secure_transport"] == ["1"],
            "RDS secure transport is not required.")
    web = {g["GroupId"] for g in host["SecurityGroups"]}
    for nic in host["NetworkInterfaces"]:
        web.update(g["GroupId"] for g in nic["Groups"])
    database = {g["VpcSecurityGroupId"] for g in db["VpcSecurityGroups"]}
    require(len(web) == len(database) == 1 and not web & database, "Unexpected security group membership.")
    groups = ec2.describe_security_groups(GroupIds=sorted(web | database))["SecurityGroups"]
    rules = {g["GroupId"]: g["IpPermissions"] for g in groups}
    require(rules.get(next(iter(web))) == [], "Unexpected EC2 inbound access.")
    incoming = rules.get(next(iter(database)), [])
    require(len(incoming) == 1, "Expected one database ingress rule.")
    rule = incoming[0]
    require(rule["IpProtocol"] == "tcp" and rule.get("FromPort") == rule.get("ToPort") == 3306
            and [g["GroupId"] for g in rule["UserIdGroupPairs"]] == list(web)
            and not any(rule.get(key) for key in ("IpRanges", "Ipv6Ranges", "PrefixListIds")),
            "Database ingress must allow MySQL from the application group only.")
    print("EC2 ingress closed, metadata tokens required, encrypted EBS, private MySQL with TLS required")


def check_bucket(s3, bucket):
    block = s3.get_public_access_block(Bucket=bucket)["PublicAccessBlockConfiguration"]
    require(all(block.get(k) for k in ("BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets")),
            "S3 public access controls incomplete.")
    require(s3.get_bucket_versioning(Bucket=bucket).get("Status") == "Enabled", "S3 versioning disabled.")
    ownership = s3.get_bucket_ownership_controls(Bucket=bucket)["OwnershipControls"]["Rules"]
    require(ownership == [{"ObjectOwnership": "BucketOwnerEnforced"}], "S3 bucket ownership changed.")
    config = s3.get_bucket_encryption(Bucket=bucket)["ServerSideEncryptionConfiguration"]
    require([r.get("ApplyServerSideEncryptionByDefault", {}).get("SSEAlgorithm") for r in config["Rules"]] == ["AES256"],
            "S3 default encryption differs from the template.")
    policy = json.loads(s3.get_bucket_policy(Bucket=bucket)["Policy"])
    arn = f"arn:aws:s3:::{bucket}"
    require(any(rule.get("Effect") == "Deny" and rule.get("Principal") == "*" and rule.get("Action") == "s3:*"
                and set(rule.get("Resource", [])) == {arn, arn + "/*"}
                and rule.get("Condition") == {"Bool": {"aws:SecureTransport": "false"}}
                for rule in policy["Statement"]), "S3 policy must reject insecure transport on both bucket and objects.")


def check_jobs(sqs, scheduler, work, app, sync):
    require(sync.get("TickUrl") == work["TickUrl"], "Controller target differs from the worker reminder queue.")
    for name in (app.get("JobsScheduleName"), work.get("Schedule")):
        if name:
            require(scheduler.get_schedule(Name=name)["State"] == "DISABLED", "An obsolete job schedule is active.")
    attrs = ["QueueArn", "SqsManagedSseEnabled", "RedrivePolicy", "MessageRetentionPeriod", "VisibilityTimeout"]
    counts = ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"]
    failed = sqs.get_queue_attributes(QueueUrl=work["FailedUrl"], AttributeNames=attrs + counts)["Attributes"]
    require(failed.get("SqsManagedSseEnabled") == "true" and failed.get("MessageRetentionPeriod") == "1209600"
            and failed["QueueArn"] not in (work["QueueArn"], work["TickArn"]), "Unexpected dead-letter queue configuration.")
    require(all(failed.get(name) == "0" for name in counts), "Inspect the dead-letter queue. No messages consumed.")
    require(work["QueueArn"] != work["TickArn"], "Document and reminder queues must be distinct.")
    for key, visibility, retention, attempts in (("Queue", 150, 604800, 4), ("Tick", 120, 600, 3)):
        row = sqs.get_queue_attributes(QueueUrl=work[key + "Url"], AttributeNames=attrs)["Attributes"]
        policy = json.loads(row.get("RedrivePolicy", "{}"))
        require(row.get("SqsManagedSseEnabled") == "true" and row["QueueArn"] == work[key + "Arn"]
                and row.get("VisibilityTimeout") == str(visibility) and row.get("MessageRetentionPeriod") == str(retention)
                and policy.get("deadLetterTargetArn") == failed["QueueArn"] and str(policy.get("maxReceiveCount")) == str(attempts),
                f"Check encryption, timeout, retention and redrive on {key}.")
    print("SQS encryption, retries, controller target and retention verified. No dead letters reported.")


def check_alarm(cf, cloudwatch, stack, work):
    alarm_id = cf.describe_stack_resource(StackName=stack + "-work", LogicalResourceId="FailureAlarm")
    name = alarm_id["StackResourceDetail"]["PhysicalResourceId"]
    alarms = cloudwatch.describe_alarms(AlarmNames=[name])["MetricAlarms"]
    require(len(alarms) == 1, "Missing dead-letter alarm.")
    alarm = alarms[0]
    expected = dict(Namespace="AWS/SQS", MetricName="ApproximateNumberOfMessagesVisible",
                    Dimensions=[{"Name": "QueueName", "Value": work["FailedUrl"].rsplit("/", 1)[-1]}],
                    Statistic="Maximum", Period=300, EvaluationPeriods=1, Threshold=1,
                    ComparisonOperator="GreaterThanOrEqualToThreshold", TreatMissingData="notBreaching")
    require(all(alarm.get(k) == v for k, v in expected.items()), "Dead-letter alarm differs from the work stack.")
    require(alarm["StateValue"] != "ALARM", "CloudWatch reports a dead-letter alarm. Check its history.")
    sends = alarm.get("ActionsEnabled") and alarm.get("AlarmActions")
    print("CloudWatch dead-letter alarm", alarm["StateValue"], "actions configured" if sends else "console only")


def check_controls(stack, app, params, db, rds, s3, sync):
    identity, auth = get_stack(stack + "-identity")
    work, _ = get_stack(stack + "-work")
    require(params.get("StaffPoolArn") == identity["PoolArn"] and params.get("WorkQueueArn") == work["QueueArn"]
            and params.get("TickQueueArn") == work["TickArn"], "Application stack references different staff or work resources.")
    check_compute(boto3.client("ec2", region_name=REGION), rds, app, db)
    check_identity(boto3.client("cognito-idp", region_name=REGION), identity, auth)
    check_jobs(boto3.client("sqs", region_name=REGION), boto3.client("scheduler", region_name=REGION), work, app, sync)
    check_alarm(boto3.client("cloudformation", region_name=REGION), boto3.client("cloudwatch", region_name=REGION),
                stack, work)
    for key in ("DocumentBucketName", "DataPackBucketName"):
        check_bucket(s3, app[key])
    print("Both S3 buckets have public access blocked, owner enforcement, encryption, versioning and TLS policy")
