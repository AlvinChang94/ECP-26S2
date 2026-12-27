# OrderFlow on AWS

**Free plan proposal · PS11 · Weeks 10–19**

This is the original proposal. See [Week 16 evidence and remaining work](WEEK16.md) for current status and [deployment](AWS_DEPLOY.md) for the supported cloud commands. The assessment uses local OCR, an optional Bedrock payment check and an SES simulator. The [first Well-Architected milestone](WELL_ARCHITECTED.md) is recorded. Automatic mail intake is staged pending an approved subdomain and sender. The [local payment comparison and database checks](ASSESSMENT_CHECKS.md) include a held-out set for the live model run.

**First milestone** — A Finance user signs in, uploads a new payment PDF and sees the reference, currency and amount highlighted. A second user can see the order's payment status but cannot open the proof or confirm payment. Finance confirms receipt, the warehouse gets one notification and the dashboard updates. Replacing the running application preserves the entire trail.

Build this first because it exercises identity, permissions, storage, actual AI inference, deterministic matching, a human decision and an external side effect in one short demo. Then extend the same infrastructure to the other five stories. Keep the Next.js application, TypeScript rules, Prisma schema and CloudFormation. Deploy the web app and a background worker from the same tested release on the existing Singapore EC2 host. Keep RDS MySQL. Use Cognito for staff access and Amazon Nova Lite on Bedrock for the synthetic AI demonstration.

[Delivery sequence](#delivery-sequence) · [Architecture](#target-architecture) · [Permissions](#identity-and-permission-model) · [AI](#document-processing-and-ai) · [Six stories](#connecting-the-six-stories) · [Cloud automation](#cloud-automation) · [Well-Architected](#well-architected-review) · [Budget](#budget-and-operating-hours)

**Stay on the AWS Free plan.** Aim for **zero out-of-pocket spend through the assessment**. Set a target of **$25/month in credit use**. At 80 active hours per month, the existing infrastructure costs about **$13.64/month** before usage-based extras. At 730 active hours, it costs about **$47.05**. Schedule demos and testing instead of leaving both servers on.

**Two different kinds of savings matter.** Monthly allowances can cover authentication, queues and scheduling. EC2, RDS, disk, IP addresses and AI consume credits. The [Free plan ends](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) when the balance runs out or the account reaches its expiry date, whichever comes first. Export approved data and evidence before then. Never upgrade the plan automatically. Keep live credit balances, resource IDs and contact details out of this public repository.

## What counts as complete

Use the [storyboard](spec/ECP%2026S2%20Storyboarding.pptx) (especially slides 6–7, 9–26 and the speaker notes), [client proposal](spec/Proposal%20by%20Spectra%20Innovation.docx.pdf) and [briefing answers](spec/questions.txt) as the product requirements. Use the IT3120 Week 16 and Week 19 assessments to plan demonstrations. The architecture, timing, thresholds and permission details below are proposals for the team to test.

- All six stories work against the same deployed data, with named staff accounts, real time, real PDFs, real AWS processing and verified test mailboxes. No persona switch, demo clock, bulk seed, manual job trigger or local business file is needed to use the service.
- Staff can upload PDFs received through WhatsApp or exported from Navision. A dedicated email subdomain receives PDFs automatically. Direct WhatsApp delivery requires an approved business integration. Show manual forwarding accurately.
- The first release uses a versioned ERP reference dataset and produces staff-approved import files. Live Navision is a separate acceptance gate in the storyboard. No claim of posting until the client sandbox acknowledges a write. No money moves through OrderFlow.
- A protected workflow can build a fresh environment, install a tested release, upgrade it, recover it and retire it. Show the resulting AWS resources, audit events, metrics and cost. Keep offline adapters for automated tests and development only.

## What the code already does

| Starting point in this checkout | Migration work |
| --- | --- |
| [Session](../src/app/_lib/session.ts) trusts a staff ID cookie. [Access rules](../src/domain/access.ts) already limit areas and some shipment actions. [PDF downloads](../src/app/api/documents/%5Bid%5D/file/route.ts) check the inbox area. | Replace the identity source. Authorize each operation and document, including reads by ID, downloads and server actions. |
| [SPR approvals](../src/services/spr.ts) use signed links and names. [Payments](../src/services/payments.ts) already require Finance. | Bind links to signed-in assignees, migrate actor references to stable IDs and make contested writes atomic. |
| [Intake](../src/services/intake.ts) stores a PDF, then waits for extraction before creating the document. The prototype supported PDF text, Textract and an optional direct Anthropic client. | Persist the receipt immediately. Move processing to a queue, add Bedrock and retain the PDF evidence and manual entry paths. |
| [Dependencies](../src/services/deps.ts) still construct a folder inbox and file-based Navision gateway. The [document catalog](../src/domain/documents.ts) files vendor POs without routing them. | Move shared state to RDS and S3. Add inbound email and connect approved SPRs to vendor POs, partial receipts and shipment checks. |
| [CloudFormation](../infra/orderflow.yaml) defines EC2 over HTTP on port 3000, private MySQL, S3, SES, Scheduler → SSM, secrets and a budget. [CI](../.github/workflows/ci.yml) can deploy through an [OIDC role](../infra/github-deploy-role.yaml) with PowerUserAccess. The retired updater fetched a branch and built it on the host. | Carry forward the useful resources and tests. Add HTTPS, scoped roles, repeatable releases, observable jobs and recovery. Verify the actual stack, account entitlements and deployment history before changing anything. |

**Local baseline at `a8b300c`.** A clean install passed typecheck, lint, 709 tests and 44 synthetic golden cases. All 17 Chromium tests passed after pre-creating the empty test SQLite file in a temporary checkout. Reproduce the fresh-database issue on the CI runner and fix the test setup where needed. These results cover the current demo. The Free Tier review used read-only AWS metadata. It did not deploy this design or invoke an AI model.

## Delivery sequence

Treat each row as an increment with a demonstration. Start the account checks immediately. Do the identity and document experiments in parallel with the deployment work. If the schedule slips, defer optional AI wording and additional scaling work first.

| Target | Work to merge | Exit test and evidence |
| --- | --- | --- |
| **Week 10 · access and constraints** | Inventory existing stack resources, regions, drift, active SES rules, data ownership, available credits and IAM limits. Secure a delegated test domain. First check the remaining credits, expiry and model entitlement. In a short-lived rehearsal, try a synthetic payment PDF with Bedrock, local OCR on a scan, Cognito login and verified SES delivery. Check the current MySQL migrations. | Save redacted service responses, estimated spend and a list of external dependencies. Resolve any subscription, model or DNS restrictions before depending on them. A fake response cannot pass this test. |
| **Weeks 10–11 · automated foundation** | Provision the stacks below, publish the versioned application bundle, run migrations, load synthetic reference data explicitly and deploy a health endpoint. Keep business routes closed until authentication works. | Starting with the bootstrap prerequisites, one workflow creates a working HTTPS environment. A second run leaves data intact. A deliberately unhealthy release rolls back. |
| **Weeks 11–12 · identities and durable data** | Implement Cognito, staff bindings, role and record checks, real clock, protected approval routes, RDS reference tables and S3 export storage. | Two separately signed-in browsers see different actions. Reject a forged persona cookie, a forbidden PDF request, a forwarded approval and a disabled user's existing session. Restart the web service and read the same order and PDF. |
| **Weeks 12–13 · first complete workflow** | Ship the Finance milestone above. Include the worker, extraction status, grounded Bedrock fields, outbox delivery, audit and dashboard. | Run an unfamiliar scan and a short payment through the deployed service. Show a real model request ID, the mismatch, manual correction and one warehouse notification after confirmation. Replay the event. |
| **Weeks 13–15 · join the stories** | Connect SES intake, PO review and exports, SPR approval and escalation, vendor PO preparation, shipment reconciliation, assignments and the shared timeline. Add the Navision sandbox adapter if access is available. | Follow one order across roles. Cover an amendment, cancellation, partial fulfilment, delegation and an unmatched invoice. Restart the worker and verify catch-up. |
| **Week 16 · cloud assessment** | Recreate the stack from a tagged release in a fresh namespace. Run the role tests, failure drills and six-pillar review. | Show automatic provisioning and a persisted subsystem per person, including two relevant managed services each. Save deployment logs, the release digest, architecture diagram, alarms and open risks. |
| **Weeks 17–19 · evidence and final demo** | Rehearse cutover and recovery, resolve high risks, repeat the AI comparison, measure KPIs and cost, then promote the tested release. | Demonstrate a PR moving through CI/CD, Kanban history, a rollback, the integrated scenarios and a measured baseline comparison. Each presenter explains their infrastructure, trade-offs and spend. |

### Suggested team split

Use the existing presentation split. Each person owns application code, infrastructure changes, negative tests and a short runbook for their subsystem. Review one another's pull requests. Track each exit test on the board from **Ready → In progress → Review → Verified on AWS**, with a link to its evidence. For Week 16, prioritize a clean environment build and a six-pillar review. For Week 19, add evidence of continuous deployment, board history and each subsystem's share of the budget.

| Owner | Persistent workflow | Managed services to demonstrate |
| --- | --- | --- |
| Arfan · stories 1–2 | Capture, evidence, field corrections, alias suggestions, reviewed export and PI | S3 versions, Bedrock and RDS |
| Alvin · stories 3–4 | Identity, delegation, SPRs, payment proof, confirmation and reminders | Cognito, Scheduler, SES and RDS |
| Thaddeus · stories 5–6 | Vendor PO hand-off, receipt variance, missing documents, ownership and order timeline | S3 evidence, RDS, SQS and Scheduler alerts |

Share the deployment pipeline. Each person should be able to show which resources their changes create and what happens if one fails.

## Target architecture

```mermaid
flowchart LR
  staff[Staff browser] -->|Sign in| auth[Cognito managed login]
  staff -->|HTTPS| proxy
  subgraph host[EC2 · Singapore]
    proxy[TLS reverse proxy] --> web[Next.js web service]
    worker[OrderFlow worker]
    worker --> ocr[PDF.js or local OCR]
  end
  web -->|Code exchange| auth
  web --> db[(Private RDS MySQL)]
  web --> files[(Private S3 PDFs and exports)]
  mail[SES inbound] --> raw[(S3 raw mail)]
  mail -->|Receipt via SNS| parser[Lambda attachment parser]
  raw --> parser
  parser --> files
  parser --> queue[SQS work queues]
  timer[EventBridge Scheduler] --> queue
  queue --> worker
  queue -.-> failed[Dead-letter queues]
  worker <--> db
  worker -->|Publish pending work| queue
  worker <--> files
  worker -->|Approved synthetic spans| ai[Bedrock · Nova Lite APAC]
  worker --> send[SES outbound]
  worker -.->|Phase 2| erp[Navision sandbox]
```

**Two processes, one EC2 instance.** Run Next.js and a bounded worker as separate systemd services on the existing t3.small. Build in CI to leave memory for requests and one PDF at a time. Keep the [domain rules](../src/domain) independent of AWS and preserve the SPR state machine. Use Lambda for isolated email parsing, where it needs no database access. This avoids a second always-on server, a load balancer and a NAT gateway. Accept single-host downtime for coursework. Revisit Fargate and a load balancer if continuous availability or independent scaling becomes a requirement.

**Network.** Use a team-controlled subdomain on the existing Elastic IP, an automated [DNS-validated TLS certificate](https://letsencrypt.org/docs/challenge-types/) and a reverse proxy. Restrict port 443 to team addresses for the demo. Bind Next.js to loopback and close public port 3000. Provision DNS validation and renewal through a narrowly scoped workflow. Set the [Cognito callback](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html), sign-out URL and emailed links to the same HTTPS origin. Keep MySQL in isolated subnets, allow only the application security group over verified TLS, and keep administration in Systems Manager. Verify certificate renewal after long stops. A delegated subdomain is an assumption for the public demo and email intake. Use a tunnel to localhost for development if DNS is pending.

**State.** Keep sessions, jobs, assignments and business data in RDS. Keep source PDFs, import snapshots and approved exports in private encrypted, versioned S3 buckets with separate access policies. Use bounded connection pools and graceful worker shutdown. Serve sensitive pages and PDFs without shared caching. Design each service to survive host replacement without local data.

## Identity and permission model

Provision an invite-only Essentials [Cognito user pool](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-admin-create-user-policy.html), app client, branded managed login, callback and sign-out URLs, [TOTP MFA](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-mfa-totp.html) and [six groups](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-user-groups.html). Use seven named test accounts so the primary and alternate approver can sign in separately. No shared passwords or ability to grant oneself a group.

1. Use the server-side [authorization code flow with PKCE](https://docs.aws.amazon.com/cognito/latest/developerguide/using-pkce-in-authorization-code.html), one-time state and nonce. [Verify tokens](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-tokens-verifying-a-jwt.html) against the expected issuer, signature, expiry, token use and client or audience. Store an opaque session ID in a Secure, HttpOnly, SameSite cookie. Keep credentials off the browser. Expire idle sessions and revoke them on logout.
2. Map issuer and subject to one active staff ID in RDS. Require exactly one recognized role matching the provisioned assignment. Deny missing, disabled or conflicting mappings. A controlled provisioning job manages group changes, invalidates existing sessions and reconciles drift. Check active status and role version on every request. Recheck group membership for sensitive decisions. Log immutable actor ID, display name and role at the time of action.
3. Extend `src/domain/access.ts` with action and record policies. Enforce them in data queries, service mutations, Server Actions, route handlers, PDF and PI downloads, searches, timelines and notifications. Filter returned fields and dashboard counts. Validate request origin and CSRF protections for writes. Remove persona, clock and job controls server-side in the AWS build. Fail startup on local storage, demo secrets or missing AWS settings. Reserve the system actor for authenticated background work.

| Group | Allowed work | Boundary to demonstrate |
| --- | --- | --- |
| Sales | Customer POs, PI, edits, overrides with reasons, aliases, preview and approved export, sales shipments and order status | Sees payment status only. Cannot retrieve bank proofs or mark Paid. |
| Product manager | Look up parts and stock, create, edit, submit and appeal own SPRs | Cannot decide an SPR or edit a submitted request. |
| Approver | View evidence and decide currently assigned SPRs. Primary approver manages their availability. | A different approver, including the stand-in before hand-over, cannot act. |
| Finance | Review PI and proof, resolve matches, confirm receipt, review and send reminders, see vendor dues and order status | Cannot alter sales quantities, release vendor POs or approve SPRs. |
| Purchase | See approved requisitions, prepare and release reviewed vendor POs, manage receipts, shipping documents, assignments and variances | Cannot confirm payment or authorize an SPR. |
| IT administrator | Manage approved settings and inspect redacted system audit and delivery metadata | Cannot read business PDFs, reuse approval links, redirect arbitrary mail or make business decisions. |

The first five roles come from the storyboard. Retain the code's separate IT role with reduced access. Treat Warehouse as a notification recipient for this release. Confirm any extra warehouse, management or logistics access with Spectra. AWS instance and function roles are separate from staff permissions.

**Approval links.** Keep the emailed signed, expiring, single-use link. A GET opens evidence after sign-in. A deliberate POST makes the decision. Preserve a safe return path through login without putting the token into identity-provider requests, logs or analytics. In one transaction check the authenticated staff ID against both the recipient and current assignment, pending state, revision, token validity and separation from the requester. Consume the token, invalidate siblings, cancel reminders, append audit and enqueue the result. Reassignment and appeals invalidate old links. Test two simultaneous decisions and a link opened by a mail scanner.

## Document processing and AI

**Use Bedrock where staff currently retype values.** Start with proofs of payment, then unfamiliar customer POs and vendor invoices. On a remittance advice containing a transaction ID, a PI reference and several amounts, the model proposes which printed spans correspond to the PI, currency and paid amount. The reviewer can click each value to see the source. [Payment matching](../src/domain/payment/matching.ts) still determines exact, short, over or unmatched.

1. **Receive.** An authorized upload or a [Singapore SES receipt rule](https://docs.aws.amazon.com/general/latest/gr/ses.html) starts intake. Configure a dedicated MX record, [raw mail delivery to S3](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html) and an SNS notification for the parser. Restrict test senders, check [spam and virus verdicts](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html), quarantine failures and strip non-PDF attachments. Restrict the parser role to raw mail, staged PDFs and its queue. Use separate sales, finance and purchase aliases to scope unreviewed items. Unknown or misdirected items stay restricted for reassignment. The sender never establishes authority.
2. **Acknowledge.** Validate actual PDF contents, the existing 15 MB limit, page count and encryption. Keep an immutable source and record its hash and S3 version. Create a receipt and pending work together in MySQL. Deduplicate transport retries by upload request ID or SES message ID plus attachment index. A second legitimate submission of the same bytes retains its own provenance and duplicate warning. Reconcile orphaned S3 objects. Return a tracking page immediately.
3. **Read.** Use PDF.js for text and page coordinates. For scans, run a local OCR engine on the same EC2 worker with one page in memory at a time, a timeout and manual fallback. Test OCR quality and peak memory on a low-quality scan. The [implemented reader](../src/services/processing.ts) uses local OCR on up to five pages without positioned text. The Free Plan deployment needs no Textract permissions.
4. **Propose.** Add a Bedrock [Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html) adapter behind the [existing reader interface](../src/adapters/extractor/llm/index.ts). Use the instance role, finite retries and an allowlisted model profile. Send only needed numbered spans, removing unrelated bank and personal details. Start with synthetic payment proofs and use the model on unfamiliar layouts or ambiguous fields. The first live test must verify the deployed role can actually invoke the model.
5. **Check evidence.** [Nova Lite](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html) supports Converse but lacks native structured output enforcement. Ask for JSON with allowed field names, raw values or null and source IDs. Validate with Zod, verify each value against complete source tokens and derive page boxes from the reader. Reject a proposed 100 taken from 1,100.00. Reject malformed, truncated or unsupported answers. Keep ambiguous candidates separate. Preserve raw strings, decimal arithmetic, correction history and reasons. Treat PDF text as untrusted and test malicious instructions inside it. Give the model no tools, write authority or control over payments, routing, email or export.

6. **Review.** Show Received → Reading → Needs review → Confirmed, with a visible manual-entry path on timeout, throttling or unusable output. Preserve prior edits on retries. Once staff confirm, run the existing routing and validation rules. As an optional second use, let Finance request alternative reminder wording. Insert verified facts using fixed placeholders, keep the original template on failure and require review before sending.

**Model and region gate.** [AWS lists Bedrock for both plans and Textract’s trial for the Paid plan](https://aws.amazon.com/free/ai/). Use `apac.amazon.nova-lite-v1:0` for synthetic data. Requests from Singapore can be processed [elsewhere in APAC](https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html). Deny real documents by default. If Singapore-only processing is required, use an approved in-region model after verifying entitlement, or keep that data on the deterministic reader. Do not trigger a Marketplace subscription or use a direct model-provider key as a fallback.

**Evaluation gate.** Compare PDF.js and local OCR alone against the same pipeline with Bedrock on a held-out set of at least 30 synthetic or approved PDFs, including scans, rotated pages, unusual labels, duplicates, missing amounts and misleading text. Use the same documents in both runs. Record exact field accuracy by type, wrong accepted values, manual corrections, time to review, p95 latency, tokens and cost per document. Keep zero unsupported values and zero unauthorized business actions as release gates. Enable each additional document type only if corrections fall without increasing wrong critical fields. Preserve the existing synthetic suite separately. Retain model, prompt and schema versions and request IDs in restricted records. Keep raw prompts, documents and tokens out of logs and CI artifacts.

## Connecting the six stories

| Stories | Required hand-off | Acceptance case |
| --- | --- | --- |
| **1–2 · sales** | Check PO lines against the current ERP snapshot. Preserve negotiated pricing exceptions, alias suggestions, reasons, undo, amendments and cancellation. Preview the exact customer card and order export. Generate the PI from approved data. | An alias suggests the correct item without editing the source. A price difference requires a recorded decision. Changing a field invalidates the preview. Repeating an approved export produces one revision. |
| **3 · purchasing** | Part number fills vendor and purchase price. Keep shortage recommendations optional. Route the SPR to Janet or her delegate, show stock and price evidence, retain reminders and one appeal. Approval creates a linked vendor PO **draft** for Purchase to review and release. | Show leave cover, a reminder at 24 hours, escalation notice at 48 and stand-in at 72. Confirm who receives the manager notice without granting them decision rights. Prove that approval cancels reminders and makes the vendor PO visible to receipts and Finance. Use prepared due timestamps in test fixtures. |
| **4 · Finance** | Read the payment proof, match against open PIs and show exceptions. Only Finance confirms funds. Then enqueue the warehouse notice. Preserve customer reminder drafts and vendor payment deadlines. | A short or duplicated proof never marks the order Paid. Confirm once and trace the event through SES. Verify the PI recipient and timing with Spectra before enabling customer or warehouse attachments. |
| **5–6 · receipts and dashboard** | Match invoice, packing list and goods receipt per part. Track partial receipts, vendor amendments and cancellations, AWB or BL, permits and due dates. Persist assignments and resolutions. Derive status, owner, risk and next action from the same records. | Invoice 100 units, receive 95, omit the AWB. Show the five-unit variance and missing document, alert the owner, link an unmatched PDF manually, receive the balance and resolve with a named reviewer. Sales sees the updated timeline and a customer-safe summary. |

### Navision and data migration

- Implement an AWS-backed [NavisionGateway](../src/adapters/navision/gateway.ts). Import the approved reference pack from S3 into versioned MySQL tables. Validate with the existing schemas and activate only a complete snapshot. Show its source and age. Keep staff login bindings separate from ERP records. User-facing intake remains PDF-only. Before sending any real Spectra document to S3, Textract or Bedrock, obtain data-owner approval covering services, region, retention and deletion. Keep the client pack offline by default.
- Store preview-approved export bytes in S3 using [conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html), with an RDS ledger keyed by entity, revision and content hash. A retry with identical content is safe. A conflict requires a fresh review. Track prepared, approved, exported and acknowledged separately. Preserve delivered quantities and historical revisions on amendments and cancellations.
- Ask Spectra early for NAV version, permitted API or file exchange, sandbox company, field mappings, connectivity and write permissions. Run read-only reconciliation first. Then test one approved sales order, customer card, vendor PO and receipt against the sandbox, including a repeated request and a timeout after submission. Reconcile uncertain writes by external reference before retry. Keep posting disabled until reconciliation passes.
- Rehearse beside the demo for a bounded window using synthetic records. Tear down the temporary compute after the rehearsal and operate only one shared environment. For any authorized carry-over, snapshot RDS, inventory S3 versions and collect exports still on EC2. Migrate identities by a reviewed mapping, preserve historical labels, quarantine ambiguous matches and invalidate old sessions and approval links. Reissue pending approvals only to verified assignees. Compare counts, hashes, totals by currency, open jobs and audit history. Freeze writes for final sync and keep a single active sender and scheduler. Never run the reset script against the new environment.

## Cloud automation

Keep **CloudFormation** as the single infrastructure definition. Keep existing stateful resource IDs and extend the current stack. Use a temporary namespace for clean-create tests. The groups below describe ownership and dependency order. Separate new templates where useful and never replace retained resources just to reorganize the templates.

| Stack | Resources and responsibilities |
| --- | --- |
| **Bootstrap** · once per account | GitHub OIDC provider or existing ARN, restricted deployment and CloudFormation execution roles, versioned S3 artifact bucket and IAM boundaries. Restrict trust to the repository and protected environment, and set its branch rules. |
| **Foundation** · retain | VPC, subnets, routes, security groups, database subnet and parameter groups, encrypted RDS, backups, S3 buckets and policies, Secrets Manager, budget and tags. Protect database, user pool and document buckets against accidental replacement or deletion. |
| **Identity and channels** | Cognito pool, clients, groups, login branding, stable DNS names and certificate validation, SES domain and DKIM records, inbound rules, parser Lambda, topics, queues, dead-letter queues, scoped model permissions and job roles. Automate receipt rule activation with a scoped, reversible deployment step. Never displace an unrelated active rule set. |
| **Runtime and operations** | EC2 launch template, encrypted EBS, Elastic IP, TLS proxy, DNS, SSM deployment document, Scheduler → SQS, log groups, dashboard and alarms. Keep the [EventBridge and Lambda controller](../infra/db-sync.yaml) that makes MySQL follow EC2. |

**One-time inputs.** An authorized operator runs the versioned bootstrap using a federated session. Supply a delegated DNS zone, account and region, protected GitHub environment, spending ceiling and approved test addresses. Check service eligibility, DNS delegation, mailbox verification and model availability before deploying. Fail safely if a capability requires an account upgrade. Provision users from a restricted roster with an idempotent invitation job. Keep personal details and passwords out of Git, templates and build logs. Restrict SES to verified recipients in the [sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html).

**Release workflow**

1. **Pull request** — Run clean install, typecheck, lint, unit, invariant, golden and Playwright tests. Add MySQL migration tests from empty and previous schema, template lint, IAM and network policy checks, dependency scanning and tests for prohibited local configuration. No deployment credentials for untrusted PRs.
2. **Build once** — On protected main, use OIDC and [scoped CloudFormation roles](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html). Build for the host OS and CPU architecture, including native modules and generated Prisma clients. Publish the tested web and worker bundle, Lambda packages, templates and migration manifest under the commit ID in private S3. Pin object versions and digests. Exclude private packs, environment files, storage and credentials from the build context. Serialize deployments per environment.
3. **Preview and apply** — Run [drift checks](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-stack-drift.html) and inspect [change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html). Block unintended replacement of retained resources, public data access and privilege expansion. Use a restricted SSM document to verify the new bundle, stage a release directory and run one locked, backward-compatible migration before switching services. Use separate DB users and dedicated Lambda roles. Web and worker share the host IAM role, so keep its permissions minimal and isolate processes with OS users. Reserve the master secret for provisioning. Test rotation and reconnect.
4. **Prove and promote** — Health-check the new release, run synthetic authenticated and denied requests plus a queued extraction and verified delivery. Promote the same digest to the demo environment after review. Record outputs and redacted evidence. Run the clean-create rehearsal again before Week 16. Bootstrap and teardown must work without a console-built dependency.
5. **Recover** — On failed health checks, automatically switch the release symlink to the previous version, restart both services, roll back the parser version and rerun the checks. Postpone destructive schema changes until the previous release is retired. Test database restore and reconciliation separately. After business writes begin, roll back the software against the current data.

### Reliable events

Write the business change, audit entry and [transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) row together. The worker publishes pending events and leases jobs using conditional updates. Scheduler sends a tick every five minutes to replace SSM and the HTTP jobs endpoint. Retain the existing [due-job rules](../src/services/jobs.ts). Recheck state and assignment before dispatch. Use [SES event publishing](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html) to distinguish queued, accepted, delivered, bounced and uncertain outcomes. Reconcile an ambiguous SES timeout before resending.

Design for [duplicate SQS delivery](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html). Use unique event IDs, bounded retries with backoff, expiring leases, dead-letter alarms and an audited replay command. Recover missing callbacks and stale pending jobs on a sweep. Test a worker crash between a side effect and acknowledgement. Show that one payment decision, approval or export survives retries.

## Well-Architected review

Create a workload in the AWS Well-Architected Tool. Review [all six pillars](https://docs.aws.amazon.com/wellarchitected/latest/framework/definitions.html) now, in Week 16 and before the final presentation. Save [milestones](https://docs.aws.amazon.com/wellarchitected/latest/userguide/milestones.html) and track each high-risk finding with an owner, due date and verification link. The following are proposed targets to measure.

| Pillar | Design and test | Evidence |
| --- | --- | --- |
| Operational excellence | Automate create, upgrade, rollback and pause. Correlate upload, job, decision and delivery IDs. Alarm on failed deployments, stale jobs and dead letters. | Clean deployment log, CloudWatch dashboard and timed rollback drill. |
| Security | MFA, least privilege, TLS, encrypted storage, scoped secrets and redacted logs. Run the permission matrix against real sessions and direct resource requests. Restrict CloudTrail and business audit access. | Denial results for all six roles, CloudTrail infrastructure change and an audit trail naming the approver. Zero unauthorized reads or writes in the suite. |
| Reliability | Kill a worker mid-job, retry a duplicate and force AI failure. Restore [RDS to a new instance](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html) and recover an S3 version. Target recovery within 2 hours and at most 15 minutes of data loss while active. | Reconciled record counts, hashes and outstanding notices, measured recovery time and data gap. One EC2 host and Single-AZ RDS accept downtime. Test redundancy before promising continuous availability. |
| Performance efficiency | On a six-month dataset and 10 concurrent staff, target dashboard p95 under 2 seconds and upload acknowledgement under 2 seconds after bytes arrive. Measure OCR and model latency separately. | Load report, slow queries, connection count and oldest queued event. Tune indexes or concurrency first. |
| Cost optimization | Tag by project, environment and owner. Limit input pages, model calls, tokens, retries and worker concurrency. Set actual and forecast alerts. | Compare forecast to billed cost by subsystem and cost per 100 documents. Test the inference cap and manual fallback. |
| Sustainability | Reuse extraction by content hash within the same access boundary and reader version. Skip OCR on usable text, avoid duplicate inference, expire staging data and stop idle compute. | Compare OCR pages, tokens, retained GB and instance-hours per 100 documents at equal accuracy. |

### Budget and operating hours

Use one shared environment with time-limited development sessions. These estimates use Singapore public rates checked 27 December 2026. Treat them as gross credit consumption before tax or any other workloads. Keep the [Free plan](https://aws.amazon.com/free/free-tier-faqs/) active and check [plan state and remaining credits](https://docs.aws.amazon.com/cli/latest/reference/freetier/get-account-plan-state.html) in a private dashboard before each rehearsal.

| Monthly allowance | How OrderFlow fits |
| --- | --- |
| [Cognito Lite or Essentials](https://aws.amazon.com/cognito/pricing/) · 10,000 direct monthly active users | Seven test accounts with authenticator-app MFA. Avoid SMS and the Plus tier. |
| [SQS](https://aws.amazon.com/sqs/pricing/) · 1 million requests | Long-poll for work while active. Count empty receives, deletes and retries. |
| [EventBridge Scheduler](https://aws.amazon.com/eventbridge/pricing/) · 14 million invocations | A five-minute schedule running 31 days fires 8,928 times. Disable business ticks when paused. |
| [Lambda](https://aws.amazon.com/lambda/pricing/) · 1 million requests and 400,000 GB-seconds | Small mail parser and scheduled start/stop actions. Avoid functions that sit waiting for RDS startup. |
| [CloudFormation](https://aws.amazon.com/cloudformation/faqs/) · no extra fee for native AWS resource types | Keep provisioning, deployment and recovery automated. Underlying resources still incur usage. |

The new plan uses credits for eligible [EC2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html) and [MySQL RDS](https://aws.amazon.com/rds/free/) usage. Do not apply legacy 750-hour promotions to these rates. Allow for S3, [SES](https://aws.amazon.com/blogs/messaging-and-targeting/introducing-amazon-simple-email-service-ses-pricing-plans/), CloudWatch, network and AI usage. Verify each allowance against the account because other projects can share it.

| Current stack component | Rate and assumption | Monthly cost in USD |
| --- | --- | ---: |
| [EC2 and EBS](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/ap-southeast-1/index.csv) | Linux t3.small plus 20 GB gp3 at $0.096/GB-month | $0.0264 × EC2 hours + $1.92 |
| [RDS MySQL](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/ap-southeast-1/index.csv) | Single-AZ db.t4g.micro plus 20 GB gp2 at $0.138/GB-month | $0.025 × DB hours + $2.76 |
| [Elastic IP](https://aws.amazon.com/vpc/pricing/) | $0.005/hour for 730 hours, including idle hours | $3.65 |
| [Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/) | Three existing secrets at $0.40 each | $1.20 |

| EC2 hours | RDS hours | Core subtotal | Interpretation |
| ---: | ---: | ---: | --- |
| 0 | 0 | **$9.53** | Both stopped. Disks, IP and secrets remain. |
| 0 | 730 | **$27.78** | Web server stopped while MySQL keeps running. |
| 80 | 80 | **$13.64** | Recommended for coursework. About 20 hours a week. |
| 240 | 240 | **$21.87** | Longer integration sessions. |
| 730 | 730 | **$47.05** | Continuous processing with the current host sizes. |

**Example AI budget.** At the [Singapore Nova Lite rates](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/ap-southeast-1/index.csv), 100 calls averaging 3,000 input and 500 output text tokens cost about **$0.041**. That assumes one call per document at $0.000081 per thousand input tokens and $0.000324 per thousand output tokens. More calls, images and longer documents change the total. Cap daily calls and tokens, track usage per document, and retain manual entry when a cap is reached.

**Monthly target.** Reserve $14 for scheduled infrastructure, $1 for model testing, $5 for extra secrets, email, storage, logs, DNS and networking, and $5 for rehearsal overlap or recovery. Check actual usage weekly. Domain registration, unusual CPU bursting, extra environments and long-lived snapshots need separate estimates. Keep the template's $30 alert as a backstop. Configure [budget filters](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create-filters.html) to exclude credits when measuring gross spend. Alert at 80% of target and on low credit balance. Set a second alert ahead of plan expiry. Budget notifications alone do not enforce the limit.

**Automate idle hours through CloudFormation.** The [database controller](AWS_DEPLOY.md#saving-money) uses EC2 as the switch. The assessment now has a timed stop and application readiness checks. Coordinated intake draining remains a later drill.

1. **Start** — Start EC2. The controller starts RDS. Wait for both services before testing. In the proposed session workflow, check HTTPS, Cognito and the worker before opening intake.
2. **Pause** — Warn active users, close intake and drain work. Stop EC2. The controller stops RDS once EC2 is stopped. Keep the controller active while the app is off.
3. **Recheck** — RDS [restarts after seven days](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html). The controller checks both services on state changes and every five minutes, then stops MySQL again if EC2 is still off. Review the action logs and credit consumption.
4. **Reduce idle cost further** — For a new stack with automated DNS, consider [auto-assigned IPv4](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-instance-addressing.html) and update the same HTTPS hostname on startup. At 80 hours this saves about $3.25/month before DNS charges. Verify login redirects and emailed links across restarts before retiring a static address.
5. **Finish** — Run a continuous window to test real escalation timing. Pausing interrupts logins, email intake and timely reminders. Export required data and evidence before credit exhaustion, then retire disposable resources and review retained backups, objects, addresses and secrets.

## Final demonstration and evidence

1. Show the release commit, automatic deployment, clean health checks and a board item with its test evidence. Use separate browser profiles for each signed-in person.
2. Receive a new customer PO by email. Show the source highlight, negotiated price review, alias suggestion and preview approval. Show the export or sandbox acknowledgement with its true status.
3. Submit an SPR by part number. Show a forwarded link being refused, the assigned approver's decision and the resulting vendor PO draft. Trace the reminder and delegation path with a prepared due request.
4. Upload a scanned proof. Show the Bedrock result and a mismatch. Confirm funds as Finance, trace the warehouse notice and show that Sales cannot see the proof. Resolve the partial receipt and missing AWB case. Refresh the same order in the other browser.
5. Replay one duplicate message and show the unchanged business result. Present measured recovery, service costs and outstanding risks. Keep redacted run evidence for slow operations such as database restore.

Use the same six-month cohort on both sides of the comparison. Measure **PO arrival to Navision creation**, **discrepant PO and receipt lines divided by checked lines**, **SPR submission to decision** and **orders open past the promised ship date**. Report sample size, missing timestamps, cancellations and partial deliveries. If the ERP is unavailable, label the first measure as time to approved export. Separate underlying discrepancies from detection accuracy. Label synthetic replay and simulated staff timing clearly. Claim business improvement only with a comparable client baseline.
