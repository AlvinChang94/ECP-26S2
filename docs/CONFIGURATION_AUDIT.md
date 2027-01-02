# OrderFlow configuration audit

Reviewed 28 December 2026. This inventory covers settings and fixed choices that affect staff, business decisions, provider calls or deployments. It groups related constants and links to the code that owns them. It excludes generated clients, dependencies, raw document contents, CSS measurements and test-only example values. The specifications in [docs/spec](spec/) were left unchanged.

## Where to make a change

| Change | Owner | How it takes effect |
| --- | --- | --- |
| OpenAI and Anthropic keys | IT administrator in **System → AI and workflow** | [Credential service](../src/services/credentials.ts) stores an encrypted version in [Parameter Store](../src/adapters/providerKeys.ts). The database holds a revision reference. Removing a key disconnects it. There is no environment or deployment fallback. |
| Provider, all three model IDs, daily limit and feature switches | Same dashboard | [Application settings](../src/services/applicationSettings.ts) load on each request and worker job. Saving records the whole form, including values equal to the initial defaults. The audit log records changes. |
| Margin visibility, document and ship-date warnings, late payment timing and suggested shipping lead time | Same dashboard | The next calculation uses the saved values. Already created records and scheduled actions keep their history. |
| Business dates, fallback currency, session idle timeout, SPR timing, vendor reminders, type confidence and PDF limits | IT administrator in **System → Business settings** | [Business settings](../src/domain/operations.ts) take effect on the next request or job. Existing signed links and scheduled deadlines remain intact. |
| Roles and area access | IT administrator in **System → Role permissions** | Create, rename and delete unused roles. Choose a template and edit the [area grants](../src/domain/access.ts) enforced on web and mobile. |
| Sender, receiving inbox and staff or warehouse routing | IT administrator in **System → Email settings** | [Email settings](../src/services/emailSettings.ts) validate selections. The [sender](../src/adapters/sesNotifier.ts) checks the current policy at dispatch. Clearing a personal route restores the receiving inbox for that person. |
| Approved SES addresses, encryption, account credentials, database, buckets, queues, origin, Cognito, Bedrock deployment limit | Infrastructure operator | The [publisher](../infra/publish.py) supplies infrastructure inputs. The [installer](../infra/ec2/assessment-db.mjs) passes the email approval list separately. The list restricts the dashboard choices. It never selects a new destination on redeploy. |
| Users and SPR routing | IT administrator in **System → Users** | [Staff administration](../src/services/staffAdmin.ts) manages the staff directory, contact details, role assignment, account access and the primary and stand-in approvers. An administrator can [reset another user's password or lost authenticator](AWS_DEPLOY.md#recover-a-lost-authenticator). Cognito keeps sign-in credentials and requires MFA. |
| Customers, items and suppliers | Reference data import | The AWS release loads a [synthetic snapshot](../scripts/aws/import-reference.ts). Linked staff changes take precedence over the roster in the snapshot. |

**Migration.** Previously saved dashboard choices survive a release. A key that existed only in an environment file or deployment secret must be entered once in OrderFlow. The installer does not copy it. No private environment files need to be committed. Removing a stored key does not revoke it with the provider.

## Initial values an administrator can change

| Control | Initial value | Validation or behaviour |
| --- | --- | --- |
| AI provider | Automatic | Prefers a saved OpenAI key, then Anthropic, then Bedrock. Off disables model calls. An unreadable selected key pauses that provider. Failed calls never reroute the payload. |
| Direct models | `gpt-6-luna` and `claude-haiku-5-5` | Configured IDs, with `gpt-` and `claude-` prefixes. Provider access and model availability require a separate live check. |
| Bedrock model or inference profile | `apac.amazon.nova-lite-v1:0` | Saving an ID never changes the deployment role, region, quota or ceiling. |
| Business time zone | Asia/Singapore | Select a listed time zone or UTC. Local dates, displayed times and day boundaries follow it, including daylight saving. Stored instants do not move. |
| Fallback currency | USD | Fills missing currency codes on exports, customer proposals and payments. Known currency codes take precedence. No exchange conversion. |
| Web session idle timeout | 15 minutes | 1–1,440 minutes. Checked on the next request, including for active sessions. Token expiry is still an upper bound. |
| SPR link validity | 48 hours | 1–720 hours from issuance of each new link. |
| SPR schedule | Remind at 24, 48 and 96 hours. Hand over at 72. Check for expiry at 144. | Whole hours from submission or appeal, 1–8,760. Up to 12 unique reminders, or blank for none. Handover has its own hour. The expiry check comes last and waits for open links. |
| Vendor payment reminders | 3 and 1 days before payment | Up to 12 distinct offsets of 0–365 days. Zero means the due date. Leave blank to pause. The calendar covers at least seven days and extends to the earliest reminder. |
| Document type confidence | 60% | 0–100%. Below this, staff select the type. Confirmation is still required at any confidence. |
| PDF intake | 15 MiB and 24 pages | 1–25 MiB and 1–100 pages for a readable, unencrypted PDF. Inbound email staging also has a 15 MiB limit. |
| Area permissions | [Initial role matrix](../src/domain/access.ts) | Each role needs a start page. Administration stays with IT. Unsupported combinations are marked with a dash. |
| Model attempts | 10 per provider per UTC day | 0–100 across the three features and optional provider checks. Failed attempts count. Classification and extraction may each consume one request. The deployment ceiling can further restrict Bedrock. |
| Document reading, payment checks, reminder rewrites | Enabled | Each feature can be disabled. Calls require an available provider in a synthetic workspace. Imported mail skips assisted extraction. |
| Show SPR margin | Hidden | Affects the margin display. |
| Missing document warning | 48 hours before due | 1–720 hours |
| Ship date warning | 2 days before shipping | 0–60 days |
| Late customer payment reminder | 7 days waiting | 1–90 days |
| Suggested shipping lead time | 7 days after receipt | 0–90 days. A person confirms the date. |
| Email | Initial approved sender and SES success simulator | Per-person routing takes priority. Reset restores the sender and simulator and preserves personal routes. Clear any real routes as well for simulator-only testing. |

See [AI choices](../src/adapters/aiConfig.ts), [workflow defaults](../src/adapters/config.ts), [validation](../src/services/applicationSettings.ts) and [email policy](../src/adapters/emailPolicy.ts). The local Outbox records messages without sending them.

## Fixed business rules worth reviewing first

These rules remain in force. Changing them needs a code change and a check against the specifications.

| Priority | Current rule and practical effect | Source |
| --- | --- | --- |
| High | Missing terms can become **advance payment**. Confirm whether Finance wants missing information to block approval. | [Money](../src/domain/money.ts), [export](../src/domain/po/exportFile.ts), [proposal](../src/services/poExport.ts), [payments](../src/services/payments.ts) |
| High | A local outbound delivery requires an invoice and packing list. The local check expects the country name **Singapore** after trimming and case normalization. A code such as **SG** takes the full checklist, including an air waybill or bill of lading and import permit. | [Shipment lookup](../src/services/shipments.ts), [checklist](../src/domain/shipment/assess.ts) |
| High | An SPR must be decided by its assigned approver. A rejected request can be appealed once. | [Configuration](../src/adapters/config.ts), [schedule](../src/domain/spr/stateMachine.ts), [SPR service](../src/services/spr.ts) |
| Medium | The sweep uses the closest applicable vendor reminder and deduplicates by purchase order and offset. Customer days waiting count complete 24-hour intervals. AI counters reset on a UTC day. | [Configuration](../src/adapters/config.ts), [dates](../src/domain/time.ts), [payment rules](../src/domain/payment/status.ts) |
| Medium | Exact payment matching requires matching amounts and currency. Finance must explain an exception. Money rounds half-up to two decimals and displayed percentages to one. The parser recognizes a fixed set of currency names and codes. | [Matching](../src/domain/payment/matching.ts), [money](../src/domain/money.ts), [label parser](../src/adapters/extractor/default/labelParser.ts) |
| Medium | Branding is **Spectra OrderFlow** and the seller is **Spectra Innovations**. Invoice layout, sample footer, notification templates and test email labelling are fixed. | [Organization](../src/domain/organization.ts), [invoice](../src/app/api/orders/%5BorderNo%5D/pi/route.ts), [PDF](../src/adapters/pdf/proformaInvoicePdf.ts), [messages](../src/domain/notifications.ts) |
| Medium | Order references start at **ORD-1001**, SPRs at **SPR-0001** and shipments at **SHP-0001**. Stored counters advance these values. The export schema, filenames, PI derivation and approval requirements are fixed. | [Sequences](../src/services/counters.ts), [export format](../src/domain/po/exportFile.ts) |
| Medium | Order status, next action, blocking flags, partial fulfilment and stock-shortage suggestions follow fixed rules. The AWS proof of concept produces approved files and uses a synthetic ERP snapshot. It has no live Navision posting or acknowledgement. | [Order status](../src/domain/order/status.ts), [flags](../src/domain/flags.ts), [suggestions](../src/domain/spr/suggestions.ts), [gateway](../src/adapters/navision/storedGateway.ts) |

Company identity, destination handling and money precision remain business decisions.

## Technical limits and safeguards

| Area | Fixed behaviour | Source |
| --- | --- | --- |
| Authorization | Six workflow templates and six Cognito enrollment groups. Templates govern document ownership, allowed uploads, SPR visibility and decisions. Cognito checks the original enrollment group independently of the editable OrderFlow role. | [Access matrix](../src/domain/access.ts), [identity checks](../src/services/identity.ts), [Cognito stack](../infra/identity.yaml) |
| Session timing | 10-minute login challenge and web tokens valid for 30 minutes. Optional mobile access tokens last 15 minutes. | [Session service](../src/services/identity.ts), [identity stack](../infra/identity.yaml) |
| Documents | Nine document types and their field lists. Layout recognition, labels, confidence scoring and templates are in code. Part matching uses a 0.25 similarity threshold and a four-character minimum for near matches. | [Intake](../src/services/intake.ts), [document catalogue](../src/domain/documents.ts), [reader](../src/adapters/extractor/default/), [part matching](../src/domain/po/partMatch.ts) |
| AI | The Singapore deployment only permits the `apac.amazon.nova-lite-v1:0` profile. Text calls time out after 20 seconds. User text is capped at 48,000 characters. Output token limits are 384 for classification or payment, 5,000 for extraction and 1,000 for a reminder. Prompts, evidence checks and provider endpoints are fixed. | [Provider clients](../src/adapters/extractor/llm/providers.ts), [document prompts](../src/adapters/extractor/llm/index.ts), [payment checks](../src/adapters/extractor/paymentAi.ts) |
| Full PDF reading | Web and mobile use the selected provider by default when the corresponding document or payment feature is enabled. Incoming email also needs admin opt-in. One request per receipt, 55 seconds, 4,000 output tokens and up to 20 lines. The local reader allows five textless pages and a 45-second OCR deadline, with a cover check for larger packets. | [Full PDF](../src/adapters/extractor/llm/wholePdf.ts), [OCR](../src/adapters/extractor/ocr.ts) |
| Payment assistance | Proof suggestions cover amount, currency and reference. Reminder rewrites must preserve specified facts and remain between half and twice the template length. A person approves delivery. | [Proof reader](../src/adapters/extractor/paymentAi.ts), [Finance service](../src/services/payments.ts) |
| Worker | The controller queues a reminder check every five minutes while EC2 is running and RDS is available. Each pass can publish eight receipts and dispatch ten notices. A read has a two-minute lease and three attempts before manual review. An uncertain email still marked as sending after five minutes goes to review. | [Queues](../infra/work.yaml), [worker](../src/services/worker.ts), [processing](../src/services/processing.ts) |
| Lists | The Inbox displays at most 100 recent documents. The audit log and Outbox default to 200 rows. | [Inbox](../src/services/intake.ts), [audit](../src/services/audit.ts), [Outbox](../src/services/outbox.ts) |
| AWS | Region, local tunnel port 3230, deployment schema, parameter paths, approved SES identities, IAM scope and the Bedrock ceiling are operational controls. The publisher requires an active Free Plan and at least USD 2 remaining credit. It disables Textract and defaults to zero Bedrock calls. This does not cap direct provider charges. | [Deployment](AWS_DEPLOY.md), [publisher](../infra/publish.py), [application stack](../infra/orderflow.yaml), [database controller](../infra/db-sync.yaml) |

## Cleanup and review scope

The review inventoried the repository and followed the web and worker entry points, adapters, scripts, infrastructure, schema and migrations, automated tests, CI and operational documentation. It combined repository searches, TypeScript reference and unused-symbol checks, repeated-block detection and runtime tests. These checks can miss dynamically referenced or rarely used code.

Removed the old server installer, remote reset commands, HTTP jobs endpoint, mock ERP browser, simulated inbox controls, obsolete clock controls, unused helpers, unused styles and duplicate view logic. Offline seed, replay, golden and private presentation tools remain separate from staff access. The CloudFormation update retains the existing disabled SSM schedule and its legacy resources to avoid deleting deployed resources. New stacks skip them.
