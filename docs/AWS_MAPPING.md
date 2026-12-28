# OrderFlow services for Week 16

The [assessment walkthrough](WEEK16.md) shows the deployed architecture. Use the [operator runbook](AWS_DEPLOY.md) to start a timed session, connect or roll back.

| Function | Local Cognito workspace | AWS assessment in Singapore |
| --- | --- | --- |
| Sign-in and access | Cognito with local staff bindings | [Cognito](../infra/identity.yaml), authenticator MFA and active staff bindings in MySQL. The [mobile API](MOBILE_API.md) checks access tokens. |
| Application | Next.js on localhost | [EC2](../infra/orderflow.yaml) through an SSM tunnel. The web service and worker run the same published release. |
| Records | SQLite | RDS MySQL over TLS stores workflow state, settings, audit events and the reference snapshot. |
| Original PDFs and approved files | Local storage | [Versioned S3](../src/adapters/s3FileStore.ts). Each review uses the recorded version. |
| PDF intake | Read inline on upload | The [SQS worker](../src/services/worker.ts) claims the saved receipt and reads the PDF. EventBridge Scheduler also queues due work. |
| Navision | Synthetic references and approved JSON files | [Navision handoff](NAVISION_ADAPTER.md) with a versioned synthetic snapshot in RDS and staff-approved exports in S3. Live posting needs Spectra’s interface and test access. |
| Mail | Outbox for testing | SES with restricted destinations. The [optional inbound stack](../infra/inbound.yaml) stages attachments for review. WhatsApp has no live integration. |
| Power and cost | Local process | [EC2 and RDS events](../infra/db-sync.yaml) and a five-minute check drive the Lambda controller. A one-time schedule ends each timed session. |

## Reading a PDF

Web and mobile receipts use the [same worker](../src/services/processing.ts). In the authenticated synthetic workspace, the selected provider reads the full upload once when the relevant feature is enabled. Finance has a separate payment prompt. Administrators can also enable this for inbound email. Each upload records its provider. The worker checks current settings before spending any budget and never switches providers for an existing job.

A [draft](../src/adapters/extractor/llm/wholePdf.ts) holds page references and editable suggestions separately from evidence. Staff review entries against the original PDF before routing. Unrecognised or supporting material can stay unconfirmed. Local-only uploads and provider failures use embedded text and [local OCR](../src/adapters/extractor/ocr.ts) for up to five textless pages. A longer scan can yield a vendor PO cover or require manual entry.

## Selecting an AI provider

Administrators use **System → AI and workflow**. [Provider setup](../README.md#ai-and-workflow-settings) covers credentials, automatic selection and feature switches. On AWS, the [deployment limits](AWS_DEPLOY.md#ai-credentials-on-aws) apply even when a feature is enabled in the dashboard. The default Bedrock deployment ceiling is zero until quota is available. Staff retain control over routing, ERP exports and payments.
