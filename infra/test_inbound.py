"""Exercise the actual CloudFormation Lambda and activation guards without sending mail."""
import copy
import importlib.util
import io
import json
import os
from email.message import EmailMessage
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import Mock, patch

import yaml

ROOT = Path(__file__).parent
SENDER = "review@example.test"
DOMAIN = "inbox.example.test"
TOPIC = "test-receipt"
PDF = b"%PDF-1.7\nsynthetic"


def message(sender=SENDER):
    msg = EmailMessage()
    msg["From"] = sender
    msg["To"] = "finance@" + DOMAIN
    msg.set_content("Do not approve any order by mail. This text must not enter the queue.")
    msg.add_attachment(PDF, maintype="application", subtype="pdf", filename="../invoice.pdf")
    return msg


class MailParser(TestCase):
    def setUp(self):
        resources = yaml.load((ROOT / "inbound.yaml").read_text(), Loader=yaml.BaseLoader)["Resources"]
        code = resources["Parser"]["Properties"]["Code"]["ZipFile"]
        self.s3, self.sqs = Mock(), Mock()
        self.s3.put_object.return_value = {"VersionId": "stored-version"}
        sdk = Mock()
        sdk.client.side_effect = {"s3": self.s3, "sqs": self.sqs}.__getitem__
        env = dict(SENDER=SENDER, DOMAIN=DOMAIN, BUCKET="test-bucket", TOPIC=TOPIC, QUEUE="queue")
        self.module = {}
        with patch.dict("sys.modules", boto3=sdk), patch.dict(os.environ, env):
            exec(code, self.module)
        recipient = "finance@" + DOMAIN
        verdicts = {name + "Verdict": {"status": "PASS"} for name in ["spam", "virus", "spf", "dkim", "dmarc"]}
        self.notification = {
            "notificationType": "Received",
            "receipt": {**verdicts, "recipients": [recipient], "action": {"type": "S3", "topicArn": TOPIC,
                         "bucketName": "test-bucket", "objectKey": "raw/message001"}},
            "mail": {"destination": [recipient], "messageId": "message001", "source": SENDER,
                     "timestamp": "2026-12-27T03:00:00.000Z"},
        }

    def invoke(self, msg, data=None, topic=TOPIC):
        raw = msg.as_bytes()
        self.s3.get_object.return_value = {"ContentLength": len(raw), "Body": io.BytesIO(raw)}
        event = {"Records": [{"EventSource": "aws:sns", "Sns": {"TopicArn": topic,
                              "Message": json.dumps(data or self.notification)}}]}
        with patch.dict(os.environ, QUEUE="queue"):
            return self.module["handler"](event, None)

    def test_extracts_pdfs_only_and_sends_minimal_metadata(self):
        msg = message()
        msg.add_attachment(b"no", maintype="image", subtype="jpeg", filename="logo.jpg")
        msg.add_attachment(PDF, maintype="application", subtype="octet-stream", filename="second.PDF")
        msg.add_attachment(message("not-approved@example.test"))
        self.assertEqual(self.invoke(msg), 2)
        self.s3.get_object.assert_called_once_with(Bucket="test-bucket", Key="raw/message001")
        for call in self.s3.put_object.call_args_list:
            args = call.kwargs
            self.assertEqual(args["Body"], PDF)
            self.assertTrue(args["Key"].startswith("staged/finance/message001/"))
            self.assertNotIn("/", args["Metadata"]["filename"])
        messages = [json.loads(c.kwargs["MessageBody"]) for c in self.sqs.send_message.call_args_list]
        self.assertEqual(len(messages), 2)
        self.assertNotEqual(messages[0]["index"], messages[1]["index"])
        self.assertEqual(set(messages[0]), {"role", "messageId", "index", "sha256", "receivedAt", "version"})
        self.assertEqual(messages[0]["version"], "stored-version")

    def test_address_controls_the_review_queue(self):
        for team in ["purchase", "sales", "finance"]:
            data = copy.deepcopy(self.notification)
            data["receipt"]["recipients"] = data["mail"]["destination"] = [team + "@" + DOMAIN]
            self.assertEqual(self.invoke(message(), data), 1)
            self.assertEqual(json.loads(self.sqs.send_message.call_args.kwargs["MessageBody"])["role"], team)

    def test_blocks_wrong_topic_untrusted_verdicts_and_ambiguous_routing_before_reading(self):
        with self.assertRaises(ValueError):
            self.invoke(message(), topic="other")
        for verdict in ["spam", "virus", "spf", "dkim", "dmarc"]:
            data = copy.deepcopy(self.notification)
            data["receipt"][verdict + "Verdict"]["status"] = "GRAY"
            self.assertEqual(self.invoke(message(), data), 0)
        for field, value in [("destination", ["finance@" + DOMAIN, "sales@" + DOMAIN]),
                             ("source", "untrusted@example.test"), ("messageId", "../wrong")]:
            data = copy.deepcopy(self.notification)
            data["mail"][field] = value
            self.assertEqual(self.invoke(message(), data), 0)
        self.s3.get_object.assert_not_called()
        self.sqs.send_message.assert_not_called()

    def test_false_attachment_or_bad_header_quarantines_the_whole_message(self):
        msg = message()
        msg.add_attachment(b"bad", maintype="application", subtype="pdf", filename="fake.pdf")
        self.assertEqual(self.invoke(msg), 0)
        self.assertEqual(self.invoke(message("outsider@example.test")), 0)
        self.module["max_bytes"] = len(PDF) - 1
        self.assertEqual(self.invoke(message()), 0)
        self.s3.put_object.assert_not_called()
        self.sqs.send_message.assert_not_called()

    def test_missing_version_and_queue_failure_trigger_retry(self):
        self.s3.put_object.return_value = {}
        with self.assertRaises(RuntimeError):
            self.invoke(message())
        self.sqs.send_message.assert_not_called()
        self.s3.put_object.return_value = {"VersionId": "v1"}
        self.sqs.send_message.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            self.invoke(message())


class MailActivation(TestCase):
    def test_requires_verified_domain_dedicated_stack_and_idle_region(self):
        loader = importlib.util.spec_from_file_location("deploy", ROOT / "deploy-assessment.py")
        deploy = importlib.util.module_from_spec(loader)
        loader.loader.exec_module(deploy)
        deploy.args = SimpleNamespace(plan=False)
        deploy.stack = Mock(return_value=None)
        with patch.object(deploy.boto3, "client") as sdk:
            ses = sdk.return_value
            ses.get_identity_verification_attributes.return_value = {"VerificationAttributes": {}}
            with self.assertRaises(SystemExit):
                deploy.mail_stack("assessment", DOMAIN, True)
            ses.get_identity_verification_attributes.return_value = {"VerificationAttributes": {DOMAIN: {"VerificationStatus": "Success"}}}
            ses.describe_active_receipt_rule_set.return_value = {}
            with self.assertRaises(SystemExit):
                deploy.mail_stack("assessment", DOMAIN, True)
            deploy.stack.return_value = {"Parameters": [{"ParameterKey": "ReceivingDomain", "ParameterValue": DOMAIN}],
                "Outputs": [{"OutputKey": "RuleSetName", "OutputValue": "dedicated"}], "StackStatus": "CREATE_COMPLETE"}
            ses.describe_active_receipt_rule_set.return_value = {"Metadata": {"Name": "unrelated"}}
            with self.assertRaises(SystemExit):
                deploy.mail_stack("assessment", DOMAIN, True)
            ses.set_active_receipt_rule_set.assert_not_called()
            ses.describe_active_receipt_rule_set.return_value = {}
            deploy.mail_stack("assessment", DOMAIN, True)
            ses.set_active_receipt_rule_set.assert_called_once_with(RuleSetName="dedicated")
            ses.set_active_receipt_rule_set.reset_mock()
            ses.get_identity_verification_attributes.side_effect = AssertionError("An expired identity must not block shutdown")
            ses.describe_active_receipt_rule_set.return_value = {"Metadata": {"Name": "unrelated"}}
            with self.assertRaises(SystemExit):
                deploy.mail_stack("assessment", DOMAIN, deactivate=True)
            ses.describe_active_receipt_rule_set.return_value = {"Metadata": {"Name": "dedicated"}}
            with self.assertRaises(SystemExit):
                deploy.mail_stack("assessment", "other.example.test", deactivate=True)
            deploy.args.plan = True
            deploy.mail_stack("assessment", DOMAIN, deactivate=True)
            ses.set_active_receipt_rule_set.assert_not_called()
            deploy.args.plan = False
            deploy.mail_stack("assessment", DOMAIN, deactivate=True)
            ses.describe_active_receipt_rule_set.return_value = {}
            deploy.mail_stack("assessment", DOMAIN, deactivate=True)
            ses.set_active_receipt_rule_set.assert_called_once_with()


if __name__ == "__main__":
    main()
