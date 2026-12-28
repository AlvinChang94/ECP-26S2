"""Configuration drift cases against fake control-plane responses."""
import json
from unittest import TestCase
from unittest.mock import Mock, patch

from controls import ROLES, check_alarm, check_bucket, check_compute, check_identity, check_jobs


class Controls(TestCase):
    def test_staff_groups_mfa_and_separate_client_callbacks(self):
        cognito = Mock()
        identity = dict(PoolId="id", PoolArn="staff", ClientId="web", Origin="http://localhost:3230")
        auth = dict(WebOrigin=identity["Origin"], MobileCallback="")
        pool = dict(Arn="staff", Policies={"PasswordPolicy": {"TemporaryPasswordValidityDays": 2}},
                    AdminCreateUserConfig={"AllowAdminCreateUserOnly": True},
                    AccountRecoverySetting={"RecoveryMechanisms": [{"Name": "admin_only", "Priority": 1}]})
        cognito.describe_user_pool.return_value = {"UserPool": pool}
        mfa = dict(MfaConfiguration="ON", SoftwareTokenMfaConfiguration={"Enabled": True})
        cognito.get_user_pool_mfa_config.return_value = mfa
        groups = dict(Groups=[{"GroupName": name} for name in ROLES])
        cognito.list_groups.return_value = groups
        web = dict(AllowedOAuthFlowsUserPoolClient=True, AllowedOAuthFlows=["code"], AllowedOAuthScopes=["openid"],
                   SupportedIdentityProviders=["COGNITO"], ExplicitAuthFlows=["ALLOW_REFRESH_TOKEN_AUTH"],
                   EnableTokenRevocation=True, PreventUserExistenceErrors="ENABLED", AccessTokenValidity=30,
                   IdTokenValidity=30, RefreshTokenValidity=1,
                   TokenValidityUnits=dict(AccessToken="minutes", IdToken="minutes", RefreshToken="days"),
                   CallbackURLs=["http://localhost:3230/auth/callback"], LogoutURLs=["http://localhost:3230/sign-in"])
        mobile = dict(web, CallbackURLs=["https://staff.example.org/app"], LogoutURLs=[],
                      AccessTokenValidity=15, IdTokenValidity=15)
        cognito.describe_user_pool_client.side_effect = lambda ClientId, **_: {
            "UserPoolClient": {"web": web, "mobile": mobile}[ClientId]}
        verify = lambda: check_identity(cognito, identity, auth)
        verify()
        for target, change in [(pool, dict(AdminCreateUserConfig={"AllowAdminCreateUserOnly": False})),
                               (pool, dict(Policies={"PasswordPolicy": {"TemporaryPasswordValidityDays": 7}})),
                               (mfa, dict(MfaConfiguration="OPTIONAL")), (mfa, dict(SoftwareTokenMfaConfiguration={})),
                               (groups, dict(NextToken="next")), (groups, dict(Groups=groups["Groups"][:-1])),
                               (web, dict(CallbackURLs=web["CallbackURLs"] + ["https://extra.example.org"])),
                               (web, dict(AllowedOAuthFlows=["implicit"])), (web, dict(EnableTokenRevocation=False)),
                               (web, dict(ClientSecret="unexpected")), (identity, dict(MobileClientId="mobile"))]:
            with patch.dict(target, change), self.assertRaises(SystemExit):
                verify()
        identity["MobileClientId"] = "mobile"
        auth["MobileCallback"] = "https://staff.example.org/app"
        verify()
        for change in [dict(AccessTokenValidity=30), dict(CallbackURLs=web["CallbackURLs"]), dict(ClientSecret="secret")]:
            with patch.dict(mobile, change), self.assertRaises(SystemExit):
                verify()
        cognito.list_users.assert_not_called()

    def test_no_secondary_network_path_or_plaintext_database(self):
        ec2, rds = Mock(), Mock()
        host = dict(VpcId="vpc", SecurityGroups=[{"GroupId": "app"}], MetadataOptions={"HttpTokens": "required"},
                    BlockDeviceMappings=[{"Ebs": {"VolumeId": "disk"}}], NetworkInterfaces=[])
        ec2.describe_instances.return_value = {"Reservations": [{"Instances": [host]}]}
        volume = dict(VolumeId="disk", Encrypted=True)
        ec2.describe_volumes.return_value = {"Volumes": [volume]}
        sql = dict(IpProtocol="tcp", FromPort=3306, ToPort=3306, UserIdGroupPairs=[{"GroupId": "app"}])
        web = dict(GroupId="app", IpPermissions=[])
        ec2.describe_security_groups.return_value = dict(SecurityGroups=[web, dict(GroupId="db", IpPermissions=[sql])])
        group = dict(DBParameterGroupName="policy", ParameterApplyStatus="in-sync")
        db = dict(Engine="mysql", StorageEncrypted=True, PubliclyAccessible=False, Endpoint={"Port":3306},
                  DBSubnetGroup={"VpcId":"vpc"}, VpcSecurityGroups=[{"VpcSecurityGroupId":"db"}], DBParameterGroups=[group])
        tls = dict(ParameterName="require_secure_transport", ParameterValue="1")
        rds.describe_db_parameters.return_value = dict(Parameters=[tls])
        verify = lambda: check_compute(ec2, rds, {"InstanceId": "app"}, db)
        verify()
        for target, change in [(db, dict(PubliclyAccessible=True)), (db, dict(StorageEncrypted=False)),
                               (db, dict(DBSubnetGroup={"VpcId":"other"})), (tls, dict(ParameterValue="0")),
                               (group, dict(ParameterApplyStatus="pending-reboot")),
                               (host, dict(MetadataOptions={"HttpTokens": "optional"})), (volume, dict(Encrypted=False)),
                               (host, dict(NetworkInterfaces=[{"Groups": [{"GroupId": "extra"}]}])),
                               (web, dict(IpPermissions=[sql])), (sql, dict(ToPort=3307)),
                               (sql, dict(UserIdGroupPairs=[{"GroupId":"other"}])),
                               (sql, dict(IpRanges=[{"CidrIp":"0.0.0.0/0"}])),
                               (sql, dict(Ipv6Ranges=[{"CidrIpv6":"::/0"}])), (sql, dict(PrefixListIds=["other"]))]:
            with patch.dict(target, change), self.assertRaises(SystemExit):
                verify()
        ec2.start_instances.assert_not_called()
        rds.start_db_instance.assert_not_called()

    def test_both_bucket_and_object_require_tls(self):
        s3 = Mock()
        public = dict(BlockPublicAcls=True, IgnorePublicAcls=True, BlockPublicPolicy=True, RestrictPublicBuckets=True)
        s3.get_public_access_block.return_value = dict(PublicAccessBlockConfiguration=public)
        s3.get_bucket_versioning.return_value = dict(Status="Enabled")
        s3.get_bucket_ownership_controls.return_value = dict(OwnershipControls={"Rules": [{"ObjectOwnership": "BucketOwnerEnforced"}]})
        s3.get_bucket_encryption.return_value = dict(ServerSideEncryptionConfiguration={"Rules": [
            {"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}}]})
        rule = dict(Effect="Deny", Action="s3:*", Principal="*", Resource=["arn:aws:s3:::test", "arn:aws:s3:::test/*"],
                    Condition={"Bool": {"aws:SecureTransport": "false"}})
        s3.get_bucket_policy.side_effect = lambda **_: {"Policy": json.dumps({"Statement": [rule]})}
        check_bucket(s3, "test")
        for target, change in [(public, dict(IgnorePublicAcls=False)), (rule, dict(Condition={})),
                               (rule, dict(Resource=rule["Resource"][:1])), (rule, dict(Effect="Allow")),
                               (s3.get_bucket_versioning.return_value, dict(Status="Suspended"))]:
            with patch.dict(target, change), self.assertRaises(SystemExit):
                check_bucket(s3, "test")
        s3.get_object.assert_not_called()

    def test_failure_alarm_checks_the_queue_target_and_threshold(self):
        cf, cw = Mock(), Mock()
        cf.describe_stack_resource.return_value = {"StackResourceDetail": {"PhysicalResourceId":"alarm"}}
        alarm = dict(Namespace="AWS/SQS", MetricName="ApproximateNumberOfMessagesVisible",
                     Dimensions=[dict(Name="QueueName", Value="failed")], StateValue="OK",
                     Period=300, Statistic="Maximum", EvaluationPeriods=1, Threshold=1,
                     ComparisonOperator="GreaterThanOrEqualToThreshold", TreatMissingData="notBreaching")
        cw.describe_alarms.return_value = {"MetricAlarms": [alarm]}
        check_alarm(cf, cw, "app", {"FailedUrl": "url/failed"})
        for bad in [dict(Dimensions=[]), dict(Threshold=100), dict(StateValue="ALARM")]:
            with patch.dict(alarm, bad), self.assertRaises(SystemExit):
                check_alarm(cf, cw, "app", {"FailedUrl": "url/failed"})
        cw.describe_alarms.return_value = {"MetricAlarms": []}
        with self.assertRaises(SystemExit):
            check_alarm(cf, cw, "app", {"FailedUrl": "url/failed"})

    def test_delivery_wiring_retry_limits_old_timers_and_dead_letters(self):
        sqs, scheduler = Mock(), Mock()
        work = dict(TickUrl="tick", TickArn="due", QueueUrl="queue", QueueArn="documents", FailedUrl="dlq")
        sync = {"TickUrl":"tick"}
        def queue(arn, seconds, retention, retries):
            return dict(SqsManagedSseEnabled="true", QueueArn=arn, VisibilityTimeout=str(seconds),
                        MessageRetentionPeriod=str(retention),
                        RedrivePolicy=json.dumps(dict(deadLetterTargetArn="failed", maxReceiveCount=retries)))
        tick, docs = queue("due", 120, 600, 3), queue("documents", 150, 604800, 4)
        failed = dict(QueueArn="failed", MessageRetentionPeriod="1209600", SqsManagedSseEnabled="true",
                      ApproximateNumberOfMessages="0", ApproximateNumberOfMessagesNotVisible="0",
                      ApproximateNumberOfMessagesDelayed="0")
        sqs.get_queue_attributes.side_effect = lambda QueueUrl, **_: {
            "Attributes": {"tick": tick, "queue": docs, "dlq": failed}[QueueUrl]}
        check_jobs(sqs, scheduler, work, {}, sync)
        scheduler.get_schedule.assert_not_called()
        work["Schedule"] = "old"
        scheduler.get_schedule.return_value = {"State": "DISABLED"}
        check_jobs(sqs, scheduler, work, {}, sync)
        for target, change in [(docs, dict(SqsManagedSseEnabled="false")), (docs, dict(RedrivePolicy="{}")),
                               (tick, dict(RedrivePolicy=docs["RedrivePolicy"])), (tick, dict(VisibilityTimeout="1")),
                               (failed, dict(ApproximateNumberOfMessagesNotVisible="1")), (sync, dict(TickUrl="other")),
                               (scheduler.get_schedule.return_value, dict(State="ENABLED"))]:
            with patch.dict(target, change), self.assertRaises(SystemExit):
                check_jobs(sqs, scheduler, work, {}, sync)
        sqs.receive_message.assert_not_called()
        sqs.send_message.assert_not_called()
