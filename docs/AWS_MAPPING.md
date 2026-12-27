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

Both workspaces use the [same reader](../src/services/processing.ts). It keeps PDF text and runs [local English OCR](../src/adapters/extractor/ocr.ts) on pages without positioned text. A cover sheet can precede a scan. Pages that contain both text and images use the text layer only. The reader preserves original page numbers and highlights.

Each PDF can have up to five pages that need OCR, within the upload limits in Business settings. More than five sends the whole receipt to manual review. Staff can enter the values from the original on the web or through the [mobile API](MOBILE_API.md#reviewing-a-scanned-pdf). Choosing S3 storage does not initiate a paid OCR job.

## Selecting an AI provider

Administrators use **System → AI and workflow**. [Provider setup](../README.md#ai-and-workflow-settings) covers credentials, automatic selection and feature switches. On AWS, the [deployment limits](AWS_DEPLOY.md#ai-credentials-on-aws) apply even when a feature is enabled in the dashboard. The default Bedrock deployment ceiling is zero until quota is available. Staff retain control over routing, ERP exports and payments.
