# Week 16 cloud assessment

**Scope** Synthetic Singapore assessment, rehearsed on 27–28 December 2026. The [storyboard](spec/ECP%2026S2%20Storyboarding.pptx), [proposal](spec/Proposal%20by%20Spectra%20Innovation.docx.pdf) and [briefing answers](spec/questions.txt) take precedence over earlier design notes. See the [operator runbook](AWS_DEPLOY.md) and [v1 API](MOBILE_API.md).

## What the assessor can see

1. Start one bounded session. Show the EC2 event in the controller log, RDS starting, the SSM tunnel and the readiness check. Open the same private URL in separate browser profiles. Use Cognito and an authenticator for each role.
2. In Sales, upload a new synthetic PDF, wait for the reader and review the highlighted evidence. Correct a field, review the regenerated preview, approve it and obtain the PI. Show a single order after a repeated upload key. Under **Navision exports**, download the approved JSON and compare it to the preview. Explain that [the handoff](NAVISION_ADAPTER.md) ends at an OrderFlow file.
3. In Finance, upload the proof with that PI number, currency and exact total. Compare the PDF and proposed fields. Show that the order is still unpaid and that Sales cannot retrieve the proof. Confirm payment. Check the dashboard and the Outbox for one warehouse notice.
4. In Product, request five units of AB1234X. Show the vendor and price from the approved reference snapshot. In the assigned approver's account, open the signed request from the Outbox and decide it. Try a forwarded or used link. Only an authorized decision can create the Purchase draft.
5. In Purchase, set both deadlines and release the approved quantity. Record two units and check the three outstanding. If the vendor cannot supply the balance, reopen the SPR, enter a reason and cancel the remaining three. Check that Finance shows USD 20.20 and the original due date. For a full delivery, record the other three units instead. A repeated receipt key cannot add units again.
6. In IT, open Users and Role permissions. Create a restricted Sales role, show its access and delete it while unused. Review the audit and delivery status. Demonstrate a denied business operation, stop EC2 and verify that MySQL follows. Leave the five-minute reconciliation rule active.

## Deployed design

```mermaid
flowchart LR
  Staff[Staff browser] <-->|Code + PKCE and TOTP| Pool[Cognito]
  Staff -->|SSM tunnel| Web
  API[API test client] -->|Bearer token via tunnel| Web
  subgraph EC2[Private application on one EC2 host]
    Web[Next.js and API v1]
    Worker[Queue worker and local OCR]
  end
  Web -->|Verify membership| Pool
  Web <-->|TLS| DB[(Private RDS MySQL)]
  Web --> Files[(Versioned S3)]
  Worker <--> DB
  Worker --> Files
  Worker <--> Queue[SQS document IDs]
  Schedule[EventBridge five-minute rule] --> Sync[Lambda power controller]
  Sync -->|Start or stop| DB
  Sync -->|EC2 running and RDS available| Ticks[SQS due jobs] --> Worker
  Web -->|API key management| SSM[SSM Parameter Store]
  Worker -->|Read key version| SSM
  Worker -.->|Only with budget and quota| Nova[Bedrock Nova Lite]
  Worker -.->|Synthetic uploads| Direct[OpenAI or Anthropic]
  Web -.->|Requested draft rewrite| Direct
  Web -.->|Only with budget and quota| Nova
  Worker --> SES[SES simulator or approved mailbox]
  Events[EC2 and RDS state changes] --> Sync
  Stop[One-time schedule] --> EC2
```

The database owns workflow state, staff bindings, short-lived web sessions, audit entries, the reference snapshot, approvals, processing leases and pending notifications. S3 stores the versioned PDFs and approved ERP import files. The reference data is synthetic. A Navision server has not acknowledged any posting. The EC2 host has no inbound security group rules. The TLS connection to MySQL verifies the RDS trust chain.

## Current AWS release

On 28 December 2026 in Singapore the web service and worker activated source SHA-256 `751a4273c937c59f87168750f6204a1cd6e20ea5aa47d3f342538740a39cc4b1`. Both ran from the expected release and the assessment health endpoint returned HTTP 200. The previous build `db3cb6e3d716` and its configuration remain available for rollback. Cleanup reclaimed 1.63 GiB and left 7.42 GiB available.

**Users and roles** are managed inside OrderFlow. On RDS all seven staff bindings remained active, including one administrator. The six initial roles matched their defaults, with no previously saved grant overrides. The migration matched three staff messages to stable user IDs. Both administration pages required authentication. A legacy persona cookie failed to grant access. Twelve API operations each rejected three unauthorized requests. The [temporary-user walkthrough](ASSESSMENT_CHECKS.md#staff-and-role-administration) used real Cognito MFA and an isolated local database. No lasting AWS staff memberships were changed during the checks.

**Power and reminders** share a controller. At 19:52 and 19:57 UTC on 27 December the scheduled checks skipped reminder dispatch while offline. The 20:02 UTC check skipped dispatch while RDS was starting. At 20:07 UTC with EC2 running and RDS available, CloudWatch showed one message sent, received and deleted. There were no visible or in-flight messages left. The final release session requested shutdown at 20:29 UTC.

## Previous shipment review release

On 28 December 2026 in Singapore, EC2 activated source SHA-256 `db3cb6e3d716a0eec206b149de9662cc7f96457d92c08855e5dff7b92f1fa66b` for the web app and worker. The [review controls](MOBILE_API.md#shipment-review) let Purchase and eligible Sales staff resolve and reopen findings, assign follow-up and request missing documents. For an incoming shipment for internal stock, only Purchase can act. The previous release `58502dd0dac4` and its protected configuration remain available for rollback. Deployment cleanup reclaimed 1.63 GiB, leaving 7.44 GiB free.

### Shipment checks

A read-only check on the private host compared the shipment board with the detail view. Both returned the same review version and five received units. All five came from OrderFlow. The imported quantity was zero and there was no external receipt number. The internal shipment had four findings and one eligible Purchase contact. The purchase and payment calendar agreed on USD 50.50.

The seven reference files matched the pinned RDS version `f5cc39fcd516`. The synthetic item AB1234X showed 160 units, a USD 10.10 purchase price and a USD 12.40 selling price. Only Sales could list the original approved order file across the six roles tested. Its approval referenced the expected version. The [recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) verified three original PDFs and the approved export against encrypted S3 versions. It found seven staff bindings, zero active sessions and no pending work. These checks made no changes to the shared order.

The EC2 service rejected missing credentials, a cookie alone and an invalid token on each of 12 API operations, including shipment reviews. The [Cognito walkthrough and database tests](ASSESSMENT_CHECKS.md#concurrent-shipment-reviews) exercised writes using disposable data. Local checks passed for type checking, lint, 807 application tests, 44 golden cases, 10 MariaDB cases, 24 Chromium scenarios, seven desktop WebKit and seven iPhone WebKit scenarios, 57 infrastructure tests and CloudFormation lint.

### Shutdown and provider limits

The deployment used a 15-minute session on the active AWS Free Plan. After verification the operator requested an early EC2 stop. The controller stopped RDS and both were confirmed stopped by 19:39:38 UTC on 27 December. AWS reported the next automatic RDS restart for 3 January 2027 at 19:39:35 UTC (4 January at 03:39:35 Singapore time). The EC2 and RDS event rules and five-minute reconciliation check were enabled. The backup and storage checks passed after shutdown. The automatic seven-day restart has yet to occur.

The Singapore Nova Lite daily token and cross-region request and token quotas all returned zero. The session made no model calls or plan changes.

## Mixed PDF release

On 28 December 2026 in Singapore, the web service and worker activated source SHA-256 `58502dd0dac4c70a88b7a0e07cc69801acd27ae9946b652800c6cd9e451d13d5`. The host kept `abe6cfe6f997` as its rollback release. The final cleanup reclaimed 1.63 GiB and reported 7.44 GiB available. The [recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) verified three PDFs and one approved Navision export against encrypted S3 versions. It found seven staff bindings, no active staff sessions and no pending work.

### Mixed PDFs and manual review

An EC2 process running as the worker user, with networking disabled, read the [six-page synthetic proof](ASSESSMENT_CHECKS.md#mixed-pdf-and-manual-entry). It used local OCR only for page 2, located USD 1,240.00 there and verified the amount highlight in 2,254 ms. The test includes extraction and evidence checks. It excludes upload time and queue delivery. The final release bundles a change to the synthetic test generator so it can draw text without system fonts. The [payment assessment](ASSESSMENT_CHECKS.md#payment-evidence) describes the original fixture failure and the separate 36-document run. The test made no provider requests. The Bedrock limit remains zero.

The [Cognito walkthrough](../scripts/aws/journey.ts) verified mobile manual entry and confirmed the same approved JSON was downloadable on web and mobile. The automated suite passed 800 application tests, 57 infrastructure tests, 44 golden cases, nine cases on disposable MariaDB, 24 Chromium scenarios and seven scenarios each on desktop and iPhone WebKit. The browser profiles used Playwright. The real ERP connection still depends on [Spectra’s interface and test company](NAVISION_ADAPTER.md#what-spectra-needs-to-confirm).

### Scheduled shutdown

The one-time schedule stopped EC2. At 19:05 UTC on 27 December, the controller was already stopping RDS. At 19:10 UTC both were stopped. The backup and S3 checks passed. AWS reported the next automatic RDS restart for 3 January 2027 at 19:09:55 UTC (4 January at 03:09:55 Singapore time). The EC2 and RDS event rules and the five-minute reconciliation schedule were enabled. These checks did not wait seven days for an automatic restart.

## Receipt and reference release

On 28 December 2026 in Singapore, EC2 activated source SHA-256 `95d66959b2bad9a35c69b5dbe96101b93549b9a0567f0da5b2f931f25d18abf1` for the web app and worker. The Free Plan check and one-time stop check passed. Cleanup retained `45674a8b0c1c` for rollback, reclaimed 1.61 GiB and left 7.46 GiB available. The presentation and earlier app stayed healthy.

### Navision versions and receipt sources

The [reference version](NAVISION_ADAPTER.md#identify-the-reference-data) and import time matched the RDS row. The synthetic snapshot `f5cc39fcd516` was less than one day old at the check. It returned 160 units of AB1234X at USD 10.10 purchase and USD 12.40 selling price. Only Sales could list the approved order and its version agreed with the ledger. The read-only recovery check verified the approved JSON and three PDFs against the encrypted versions in S3. No request went to Spectra’s ERP.

The shipment list and detail agreed on five units recorded in OrderFlow and zero imported. No invented Navision receipt number appeared. Purchase and Finance both showed USD 50.50. The existing customer order retained one payment proof, one confirmation and one warehouse notice. The web app required Cognito, rejected the former persona cookie and returned 401 on 33 unauthorized API requests.

The [isolated database and browser checks](ASSESSMENT_CHECKS.md#receipt-sources-and-approval-versions) covered split imported receipts, repeated submissions, shared supplier codes and a changed reference snapshot. The seven temporary Cognito accounts were removed. The local suite passed 806 application tests, 56 infrastructure tests, 44 golden cases, 24 Chromium scenarios and seven scenarios in each of the desktop and iPhone WebKit profiles.

### Read timings on EC2 and RDS

The [optional service timing check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) ran at 18:31 UTC on 27 December, with one synthetic order, one shipment, no active staff sessions and no pending work reported by recovery. Each backend view had one warm-up followed by 20 sequential samples. The percentiles use nearest ranks.

| Backend view | Rows | Median | 95th percentile |
| --- | ---: | ---: | ---: |
| Order dashboard | 1 | 13.43 ms | 18.56 ms |
| Shipment list | 1 | 10.74 ms | 15.50 ms |
| Mobile payment summary | 1 | 5.91 ms | 6.28 ms |

These timings include backend rules and database access in one process. They exclude sign-in, network requests from a device, rendering and startup. A larger workload and concurrent staff sessions still need separate measurements. The [catalogue benchmark](ASSESSMENT_CHECKS.md#catalogue-lookup-time) used 10,000 synthetic parts locally.

EC2 stopped after the read-only checks. The controller stopped RDS at 18:36 UTC on 27 December. AWS reported the next automatic database restart for 3 January 2027 at 18:36 UTC. Both event rules and the five-minute reconciliation schedule remained enabled. The post-stop verification found the encrypted backup and the pinned S3 versions. No restore or rollback was performed during this run.

## Purchase amendment release

On 28 December 2026 in Singapore, the web app and worker activated source SHA-256 `45674a8b0c1cbddfcc9f5ad881d2909dcfb10306f3c3af33d39f60f2dd03de3d`. The Free Plan check passed. No migration was pending. Cleanup reclaimed 1.60 GiB, left 7.47 GiB available and kept `32241bdd13b1` as the rollback build. The presentation and earlier application stayed healthy.

### Purchase, Finance and Navision

The deployed [purchase review](MOBILE_API.md#requests) showed five ordered, five received and zero remaining. The shipment detail and list agreed. Both the vendor order and Finance calendar showed USD 50.50. The existing customer order retained one exact proof, one confirmation and one warehouse notice. These were read-only checks against synthetic RDS data.

The [Navision reference snapshot](NAVISION_ADAPTER.md) still contained seven files under digest prefix `f5cc39fcd516`. It returned 160 units of AB1234X at USD 10.10 purchase and USD 12.40 selling price. Only Sales could list the approved order. The [recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) verified three PDFs and one sales order against their encrypted S3 versions. It found no pending work. No posting to Spectra took place.

The web app required Cognito. Eleven mobile operations rejected missing credentials, a web cookie and an invalid bearer token, including GET and PUT for purchase review. All 33 responses returned 401. The three Singapore Nova Lite quotas remained at zero.

### Isolated purchases

The [Cognito walkthrough](ASSESSMENT_CHECKS.md#purchase-amendments-and-reminders) used disposable business records to cancel three unreceived units and confirm the reduced amount of USD 20.20. The mobile API rejected a stale amendment, then accepted a refreshed one. All seven temporary accounts were removed. The SQLite and MariaDB tests covered concurrent reminder runs. A simulated worker restart suppressed reminders for a paid vendor order and an outdated countdown. No test sent vendor email.

### Shutdown

EC2 and RDS both reached stopped by 18:11 UTC on 27 December. AWS reported the next automatic RDS restart for 3 January 2027 at 18:10 UTC. The EC2 and RDS event rules and five-minute reconciliation schedule were enabled. The post-stop check verified the encrypted backup and S3 object versions. No database restore was attempted.

## Revised invoice release

On 28 December 2026 in Singapore, EC2 activated source SHA-256 `32241bdd13b1243c4304bb60f5acf178f38f32b485dddcbcabb1500958df65e5` for the web app and worker. Cleanup kept `45d55d09c9fc` as the previous build, reclaimed 1.61 GiB and left 7.51 GiB available. The two additive [MySQL migrations](../prisma/mysql/migrations) track earlier confirmations, protected evidence and the confirmed PI document. The previous build does not understand these fields. We used the read-only recovery check and skipped the rollback exercise across different schemas.

**Navision and payment.** The [live recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) verified three PDFs and the approved sales order against the encrypted S3 versions. Only Sales could list the JSON. The seven-file synthetic snapshot `f5cc39fcd516` returned 160 units of AB1234X at USD 10.10 purchase and USD 12.40 selling price. No data went to Spectra’s ERP.

The existing RDS invoice matched the approved order and kept its one exact proof, one Finance confirmation and one warehouse notice. Migration created no hold. The payment summary used two database queries and agreed with the detailed board. The shipment list and detail agreed on five received units. Cognito sign-in was required and all 27 unauthorized mobile checks returned 401. The Free Plan guard passed. All three Singapore Nova Lite quotas checked by the publisher were zero.

**Separate test workspaces.** The [paid order amendment](NAVISION_ADAPTER.md#what-happens-when-a-paid-order-changes) ran in Chromium and both desktop and iPhone WebKit profiles. The [tests](ASSESSMENT_CHECKS.md#payment-after-a-revision) included a simulated export failure and checked the byte content and access rules of a replacement PI. A seven-account Cognito walkthrough used disposable local business data. No temporary accounts remained. Type checking, lint, 795 application tests, 44 golden cases, six isolated MariaDB tests, 24 Chromium scenarios, ten WebKit checks, 55 infrastructure tests and CloudFormation lint passed.

**Shutdown.** The operator stopped EC2 after the read-only checks. The database controller stopped RDS and AWS reported the next automatic restart for 3 January 2027 at 17:40 UTC. The event rules and five-minute check remain enabled to stop RDS again if the host stays off.

## Finance confirmation release

On 28 December 2026 in Singapore, EC2 activated source SHA-256 `45d55d09c9fc75a681c628835a3637a874d15e3053b3196cf2307f370efece5e` for the web app and worker. Automatic cleanup kept `57d868067790` for rollback and reclaimed 1.60 GiB. The disk had 7.51 GiB free.

**Finance.** The [review checks](ASSESSMENT_CHECKS.md#finance-confirmation-and-reminders) cover simultaneous confirmations, corrections in another tab and stale reminders. On the deployed RDS assessment, the payment board and mobile summary agreed on the existing paid invoice. Its one proof matched, with one confirmation audit event and one warehouse notice. The summary used two Prisma calls. The check made no new payment or delivery. Real providers were unavailable for the reminder rewrite tests.

**Deployment.** The recovery check matched three PDFs and one approved sales order to their encrypted S3 versions and RDS records. Seven staff bindings remained active. The shipment list and detail showed five ordered and five received. Only Sales could list the approved export. The app rejected a legacy persona cookie and all 27 invalid authentication cases across nine mobile routes. The provider check still showed paused Bedrock and no registered external keys.

**Separate test environments.** The seven-account Cognito walkthrough verified each payment state with disposable business data. Type checking, lint, 787 application tests, 44 golden cases, 55 infrastructure tests, 23 Chromium scenarios and eight WebKit checks passed. All six [MySQL migration and workflow tests](../tests/integration/fulfilmentCloud.test.ts) passed on an isolated MariaDB 13.1.2 server.

## Shipment detail release

On 28 December 2026 in Singapore, EC2 activated source SHA-256 `57d8680677909a6a15c5189005a726cc6f7dbf460cf248e693161e2e7862e29b` for the web app and worker. Cleanup kept `01ed8b38b263` for rollback, reclaimed 1.58 GiB and left 7.51 GiB free.

**Order and shipment checks.** The [mobile API](MOBILE_API.md) links an order to shipment details for authorized roles. On the deployed app, the shipment list and detail showed five ordered and five received for AB1234X across two arrivals. Order detail agreed with the dashboard. The [Cognito walkthrough](ASSESSMENT_CHECKS.md#shipment-details-on-the-mobile-api) tested role separation, a five-unit shortfall and retries with disposable business data.

**Navision handoff.** The release used the same seven synthetic reference files in RDS as the previous build. The snapshot returned 160 units of AB1234X at USD 10.10 purchase and USD 12.40 selling price. Only Sales could list the approved sales order file. The [recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) matched the order file and three PDFs to their exact encrypted S3 versions. Spectra’s ERP was never contacted. See [what still needs confirmation](NAVISION_ADAPTER.md#what-spectra-needs-to-confirm).

**Verification.** Managed Cognito sign-in opened with PKCE through the tunnel. Eight mobile routes rejected all 24 invalid authentication attempts. The paused Bedrock test consumed no calls. Type checking, lint, 770 application tests, 44 golden cases, 55 infrastructure tests and 22 Chromium scenarios passed. The audit dropdown aligned with Filter and submitted correctly under desktop and mobile WebKit emulation.

## Provider test release

On 28 December 2026 in Singapore, EC2 activated source SHA-256 `01ed8b38b2636d0a180166206884853e8fc07ada0fc4ad88ad2e4ee4ea38a022` for the web app and worker. Cleanup retained `4f8c178ef940` for rollback and reclaimed 1.60 GiB, leaving 7.54 GiB free.

**Navision handoff.** The [reference gateway](NAVISION_ADAPTER.md) loaded seven synthetic data files from the RDS snapshot whose digest begins with `f5cc39fcd516`. The lookup for AB1234X returned 160 units, a USD 10.10 purchase price and a USD 12.40 selling price. Those values match the [synthetic item file](../data/navision/items.json). A read-only service check listed one approved sales order file (revision 1, `orderflow.salesOrder.v1`) for Sales and none for the other five roles. The [recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) matched three PDFs and that approved JSON to their RDS records and S3 versions. This verifies the file inside OrderFlow. Spectra has yet to confirm the ERP import format or interface.

**Provider access.** IT administrators can select **Test provider** in **AI and workflow**. The deployed service blocked the test with Bedrock paused and rejected a Sales user. Neither attempt changed usage. No external key was registered and the Singapore Nova Lite quotas were zero. [Simulated provider checks](ASSESSMENT_CHECKS.md#testing-a-saved-provider) passed on Chromium and WebKit. Live inference remains unverified.

**Other checks.** Managed Cognito sign-in with PKCE opened through the tunnel. The mobile API rejected all 15 invalid authentication cases. Type checking, lint, 767 application tests, 44 golden cases, 55 infrastructure tests and 22 Chromium scenarios passed.

**Local rehearsal.** The [historical handoff check](ASSESSMENT_CHECKS.md#historical-approvals-in-the-cognito-workspace) used an isolated SQLite database and real Cognito sign-in. The seeded order and cancellation were downloadable through the browser and mobile API with identical content. This exercise used the same application source digest as the AWS release.

## Purchase approval release

On 27 December 2026, EC2 activated source SHA-256 `4f8c178ef9403b60340748f4e3b376601276982f4f849a66a048c57fd6a36202` for both the web app and the queue worker. The installer found no pending migrations, retained `d5034198c13c` for rollback and reclaimed 1.56 GiB. Free space after activation was 7.54 GiB.

**Purchase approvals.** Submission and the one permitted appeal now save the reviewed request, evidence, link, scheduled jobs, notification and audit entry together. Reminders and reassignments commit with their job. Reassignment revokes the former recipient’s unused links. A failed write leaves the original state available for retry. The Outbox delivers through SES only after commit.

**Live checks.** On the synthetic RDS database, the existing approved request had one consumed link, no unused link and five cancelled jobs. SES acceptance IDs were present for the original request and decision in the simulator. The released vendor order had two recorded arrivals totalling its approved quantity. The reference part returned stock, vendor and price. Calculating demand took four Prisma operations on this single-order dataset. Individual fulfilment, batch fulfilment and the dashboard agreed. The [recovery check](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) verified three PDFs and the approved JSON against their RDS records. The managed sign-in page and 15 denied API checks passed through the tunnel.

**Isolated checks.** A separate seven-account Cognito walkthrough submitted a request, approved it through a signed link and recorded both partial receipts. It used disposable local business data. No temporary accounts remained in the pool. The [database and failure tests](ASSESSMENT_CHECKS.md#purchase-request-reliability) covered simultaneous submissions and appeals plus a failed handover. Type checking, lint, 762 Vitest tests, 44 golden cases, 22 Chromium scenarios, five disposable MariaDB cases, 55 infrastructure tests and CloudFormation lint passed. Live model inference, live Navision exchange and a physical phone remain unverified.

## Mobile workflow release

On 27 December 2026, EC2 activated source SHA-256 `d5034198c13caef1ce4d8f537bdfe96b7b8f6754703f379d4100d96b1ef55e1b` for the web app and worker. This build adds [mobile document confirmation, order detail, invoices and role-specific upload settings](MOBILE_API.md). Confirmation, audit entries and routing now commit in one transaction for both web and mobile. Deployment cleanup reclaimed 1.53 GiB, kept `bb475bfb5e0b` for rollback and left 7.57 GiB free.

The deployed application’s order detail, list and fulfilment services agreed on the synthetic RDS order. Its approved export matched the RDS approval and pinned S3 version. Fifteen checks against the live profile, order detail, invoice, export and document confirmation routes returned 401 for requests without credentials, with cookies alone or with an invalid bearer. The managed Cognito login page opened with the configured callback and PKCE. [Authorized HTTP workflow tests](ASSESSMENT_CHECKS.md#native-workflow-verification) used the assessment pool with isolated local data. A physical phone, public HTTPS callback, live ERP and model inference remain unverified.

Verification passed for type checking, lint, 754 Vitest tests, 44 golden cases, 22 Chromium scenarios, two WebKit dropdown checks, four disposable MariaDB integration cases, 47 infrastructure tests and CloudFormation lint.

### Application recovery on 27 December

The one-time shutdown stopped EC2 and the controller brought RDS to stopped at 15:33 UTC. A fresh 20-minute session started both services. The [recovery command](AWS_DEPLOY.md#verify-the-navision-handoff-and-rehearse-rollback) verified the timer, encrypted automated backup and complete S3 assessment inventory. The two releases had identical protected settings apart from their activation IDs, identical MySQL schemas and the same seven migrations. No staff session or pending work was detected before switching.

| Running release | Observation |
| --- | --- |
| `d5034198c13c` | Three PDF versions and one approved sales order JSON matched RDS. The four files totalled 8,863 bytes. The database had one order and seven active staff bindings. |
| `bb475bfb5e0b` | Web and worker readiness passed after 16.1 seconds. The reference snapshot, approval trail, order fields and versioned evidence matched. |
| `d5034198c13c` | The original activation was ready after 11.7 seconds. The same evidence passed again. Both service processes ran from the original build, with the rollback target intact. |

The two switches and subsequent data checks took **34.5 seconds** on the host. This measures an application rollback and return on a running EC2 instance. It excludes cold startup and the initial preflight. We did not restore MySQL or post to Navision. After the exercise, the browser reached managed Cognito sign-in with PKCE and all 15 invalid mobile requests returned 401. A follow-up read matched the source PDF digest, approval actor and reference snapshot. The maintenance guard rejected an active Session Manager tunnel. The [evidence tests](../tests/integration/recovery.test.ts) and [recovery safeguards](../infra/test_recovery.py) bring the passing totals to 757 Vitest tests and 55 infrastructure tests. All 44 golden cases passed.

## Navision handoff release

On 27 December 2026, the web app and worker activated source SHA-256 `bb475bfb5e0bae5008076c913f6aad16c3907ff5e3a05e5c59310da6620d64ea`. This release exposes approved Navision files to authorized Sales users, distinguishes exports from ERP posting and batches PO checks. Automatic cleanup reclaimed 1.54 GiB and kept `a34c3b4c7ba0` for rollback. The disk had 7.65 GiB free.

The live check matched the single saved sales order revision in RDS against its approval event, saved JSON, SHA-256 and pinned S3 version. Both export endpoints returned 401 without credentials. Managed Cognito login opened with the expected callback and PKCE. The seven existing staff bindings were retained. The [authenticated download and role walkthrough](ASSESSMENT_CHECKS.md#navision-handoff-and-staff-roles) used the same Cognito pool and a disposable local application database. No one posted a record to Spectra’s ERP.

Type checking, lint, 749 Vitest tests, 44 golden cases, 22 Chromium scenarios, two WebKit dropdown checks, 47 infrastructure tests and CloudFormation lint passed. The release had no configured AI key and Bedrock calls remained paused. The email policy still targeted the simulator.

## Dropdown and storage release

On 27 December 2026, EC2 activated source SHA-256 `a34c3b4c7ba07741308c0244c3e9e9610e2bf40f2b7531a77bcf9c95d033ad9e` with the shared dropdown styling and deployment cleanup. The web app and worker passed readiness checks. Automatic cleanup preserved `23e5ce0ed6f6` as the rollback target.

The Audit log filter and dropdown both measured 33 CSS pixels in Playwright desktop WebKit, simulated iPhone WebKit and Chromium. The browser checks used isolated staff sessions. All 22 Chromium scenarios and the two WebKit checks passed.

## Business settings release

On 27 December 2026, EC2 activated source SHA-256 `23e5ce0ed6f6644cfc3435b603ef6e2504ca92ba674fff0cd0c4355bc3273d03` for both the web app and worker. The [configuration audit](CONFIGURATION_AUDIT.md) lists the business settings, area permissions and Bedrock model now managed in OrderFlow.

The deployed application read the expected defaults from its configuration service. The check confirmed six roles, seven active staff bindings, a matching Cognito administrator, MySQL over TLS, S3, both SQS queues, a verified SES sender and eight simulator routes. All three administration URLs rejected the old persona cookie. The browser reached Cognito managed login with PKCE. No live staff sign-in, real email or model inference was performed. Bedrock remained at zero calls and neither direct provider had a registered key. The controller, backup and encrypted S3 version checks passed.

Local checks passed for type checking, lint, 746 Vitest tests, 44 golden cases, 21 Chromium scenarios, 37 infrastructure tests and CloudFormation lint. The browser tests used isolated staff sessions and covered saving settings, conflicting schedules, a changed confidence threshold and permission changes affecting direct access, uploads and sign-in destinations.

### EC2 storage maintenance

On 27 December 2026, the [cleanup tool](AWS_DEPLOY.md#ec2-release-cleanup) removed three retired assessment builds and two incomplete presentation builds. Free space rose from 1.16 GiB to 7.70 GiB. The live assessment stayed on `23e5ce0ed6f6` with `4659f91c947d` available for rollback. Both retained build directories and their protected settings were checked on EC2. The presentation workspace retained its two completed builds. All four services were running after cleanup. A repeat preview found no retired entries.

The 47 infrastructure tests include an isolated deployment and rollback sequence. The live instance did not switch versions or restart during maintenance. The updated installers run cleanup on subsequent deployments.

## Earlier dashboard release

On 27 December 2026, EC2 activated the web app and worker for source SHA-256 `4659f91c947d4541a51744183c1bf4506c6fcaefb441ccd969ae37fc9f77700f`. The [configuration audit](CONFIGURATION_AUDIT.md) covers the dashboard-managed settings and remaining fixed rules. The stack update preserved all resources. New stacks skip the disabled SSM job infrastructure.

The post-release check found zero retired settings in the EC2 runtime file, seven active bindings, a matching Cognito administrator assignment, MySQL over TLS, S3, both SQS queues, a verified sender and eight routes using the simulator. The browser reached managed login with PKCE and rejected a previous persona cookie. No direct provider key was registered. Bedrock remained paused at zero, and the check sent no real mail or inference requests. The controller, automated backup and encrypted S3 version checks passed.

Type checking, lint, 738 Vitest tests, 44 golden cases, 18 isolated Chromium tests, 37 infrastructure tests and CloudFormation lint passed. The Chromium suite uses temporary sessions and the staff PDF upload form.

## Previous release

On 27 December 2026 the AWS application and worker were updated to source SHA-256 `a9f5159db4c2a9d6b4f8a33bacefe04bd0795cd916625108cf28d93cc64b171c`. The infrastructure change updated the existing instance role without replacing compute, database or storage. EC2 applied the mail receipt and fulfilment revision migrations. The activation check matched the worker and web build. The previous web process took about 90 seconds to stop, during which the application was unavailable.

The live check confirmed TLS to RDS, seven active staff bindings, the administrator's current Cognito assignment, both SQS queues, S3 storage and a verified SES sender. The browser ignored a legacy account-selection cookie and reached Cognito with PKCE. An isolated, non-credential value was written, read by version and removed from Parameter Store on EC2. No API key was provided or external model invoked. The default destination remained the SES simulator, with no staff delivery overrides. Inbound mail remains inactive.

The local checks passed type checking, lint, 744 Vitest tests, 44 golden cases, 18 Chromium tests, 36 infrastructure tests and CloudFormation lint. Browser tests use isolated, temporary staff sessions. Real-account browser enrollment, paid provider comparisons and real mailbox delivery are separate from the automated checks.

## Evidence from the earlier AWS rehearsal

The initial rehearsal used source SHA-256 `f5b3a877cc8773dfac63e1170c5da5aef5c6db7b5c7782263ed7496482551290`. The second deployment found no pending migrations after the first applied five. These checks used the existing shared infrastructure. A fresh namespace and database restore remain unverified. See the [later application rollback](#application-recovery-on-27-december).

| Check | Observed result |
| --- | --- |
| Identity | Seven temporary users across six groups completed managed login and TOTP in Chromium. The app rejected an injected persona cookie, ID tokens on API routes, cookie-only API requests and revoked bindings. Permission checks covered the two approvers separately. |
| Sales and export | Retried authenticated multipart upload, one order ORD-1001, a reviewed ship date, an approved S3 export and an available PI. |
| Finance | S3 and SQS receipt read, human confirmation boundary, exact match, one paid order and one confirmation audit entry. Sales and Purchase could not retrieve financial evidence. |
| Purchase | SPR-0001 submitted and approved using an assigned signed link. SHP-0001 received two then three units through the API. A repeated first arrival left exactly two receipt events and five units. |
| Delivery and queues | Four SES simulator acceptances across the rehearsal including a direct diagnostic. SQS reported no outstanding document messages or dead letters at the final check. No staff mailbox delivery was tested. |
| Power | CloudWatch recorded the controller starting a stopped DB on EC2 pending and stopping an available DB on EC2 stopped. EventBridge was enabled at five-minute intervals. A test simulated a missed RDS event and the seven-day restart. |
| AI | The EC2 role reached the Nova Lite APAC inference profile, but AWS returned a daily token throttle. The regional daily quota was zero. No successful live inference is claimed. The bounded, evidence-validated integration was tested with controlled responses. |
| Local regressions | 715 Vitest tests, 44 golden cases including 75 classifications and 812 fields, 17 Playwright tests, six controller tests and four release tests passed. These are synthetic checks, not an accuracy estimate for client scans. |

The seven persistent assessment accounts were provisioned separately after smoke testing. They require a new password and authenticator enrollment. Do not publish their private bootstrap files or use the temporary-user test against those occupied roster slots.

## Earlier local Cognito and AI verification

The candidate with source SHA-256 `3034e4ff4912e3a2409c888bc1da51808bc85378660860ab8c2a4f21862b7470` adds [provider and workflow settings](../README.md#ai-and-workflow-settings). It has not been deployed to EC2. The development server used the existing Singapore Cognito pool, seven verified local staff bindings and a synthetic SQLite database. The browser rejected a persona cookie, reached managed login and returned to a valid staff session. The admin settings page loaded successfully. EC2 and RDS stayed stopped.

Type checking, lint, 741 Vitest tests, 44 golden cases, 18 Chromium tests, 36 infrastructure tests and CloudFormation lint passed. In an isolated browser check, automatic selection chose OpenAI with two test keys. Explicit changes between OpenAI and Anthropic persisted across reloads. Provider responses were simulated. The held-out offline payment check matched 90 of 108 fields with 18 blanks and zero wrong suggestions. A live model comparison and AWS deployment remain pending.

## Changes after the rehearsal

The live stack now limits the 30-day noncurrent-version cleanup to the legacy `documents/` and `releases/` prefixes. The assessment prefix retains pinned evidence. Replaying three existing synthetic PDFs with [conditional S3 writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) returned their existing versions. The operator tool checked the enabled EventBridge rule, its event filters and active Lambda target while both servers were stopped. [EventBridge pattern testing](https://docs.aws.amazon.com/eventbridge/latest/APIReference/API_TestEventPattern.html) accepted synthetic EC2 and RDS events for the configured resources and rejected both unrelated resources. The scheduled Lambda log showed both servers stopped and no action required.

An earlier application candidate with source SHA-256 `fe3f8eb46d766b5c0812b0bf24036a2351c1e6b25ac574f97910de56fa2fca73` has **not been installed on EC2**. Its conditional file writes, bounded reader retries and optional [mail intake](AWS_DEPLOY.md#optional-inbound-mail) passed local tests. The intake path uses SES → private S3 → SNS → Lambda → staged S3 and SQS → worker. It has no active rule or verified subdomain in this environment. A durable receipt prevents delayed mail from recreating a removed document. The next bounded deployment must apply the additive MySQL migrations for mail receipts and fulfilment revisions.

The candidate archive built in a clean directory using Node 22.23.5. The bundled database installer applied seven migrations over strict TLS to a disposable MariaDB 13.1.2 database. A second install reported no pending migrations and one reference snapshot. The previous global snapshot pointer remained untouched. The production web process returned the expected activation ID and the worker reported its own PID and the same ID after polling two simulated queues. Secrets Manager was simulated. Local filesystem tests covered failed activation, changed settings on the same build, legacy recovery, manual rollback and rejection of stale worker state. Linux systemd and live SSM rollback remain unverified.

With both servers stopped, `./infra/orderflow.sh verify` found a recent scheduled controller result, one day of backup retention, an encrypted automated snapshot from 26 December at 17:43 UTC and a latest restorable time of 27 December at 10:31 UTC. It retrieved three PDF versions and one JSON export by S3 version ID. All four SHA-256 values matched their keys. This check did not restore a DB or reconcile the file references in RDS.

The earlier post-rehearsal checks passed type checking, lint, 731 Vitest tests, 44 golden cases, 17 local Chromium tests, 36 Python tests and CloudFormation validation. The mail tests use simulated AWS messages. Timed startup tests reject disabled, expired and misdirected schedules before issuing a start. The [later recovery session](#application-recovery-on-27-december) verified the one-time schedule on AWS. The [database and payment report](ASSESSMENT_CHECKS.md) covers concurrent deliveries, stale approvals, read counts and 108 synthetic payment PDFs. Only the last 36 PDFs are held out for comparison. The MySQL-compatible migration checks ran on local MariaDB. The exact MySQL 8.4 CI job and the new AWS journey have not run yet. The read-only Singapore quota check returned zero for all three required Nova Lite quotas.

## Six-pillar review

The [private AWS milestone and finding register](WELL_ARCHITECTED.md) covers 25 of 57 questions. The tool identified 15 high and nine medium risks. The other 32 questions await review. The proposed owners and actions preserve the assessment as it stood before subsequent improvements, including the new quota check.

| [AWS pillar](https://docs.aws.amazon.com/wellarchitected/latest/framework/definitions.html) | Week 16 controls | Next verification |
| --- | --- | --- |
| Operational excellence | CloudFormation change sets, source digest, SSM installation, readiness checks and a timed compatible rollback | Release owner rehearses a clean build, failed installation and alarm response from a tagged commit. |
| Security | Cognito MFA, per-subject and document checks, private database, encrypted versioned evidence, restricted release contents | Platform owner separates deployment privileges from the shared instance role. Review the broad GitHub deployment role before enabling CI delivery. |
| Reliability | Conditional payment and SPR decisions, transactional notices, retryable queue signals, dead-letter alarm and EC2 recovery | Data owner restores an isolated snapshot, replays a failed job and measures recovery time. Single-host and Single-AZ outages remain possible. |
| Performance efficiency | Bounded OCR, indexed receipt keys, batch reads of document edits, flags, proofs, order details and shipment evidence | Backend owner measures p95 response time and queue age with a representative large dataset. |
| Cost optimization | Active Free Plan guard, timed EC2 stop, RDS reconciliation, AWS Budget, inference cap and no Textract call | Platform owner checks actual credits each week. EBS, database storage, backups, public IPv4, logs and secrets can still consume credits when compute is stopped. |
| Sustainability | Reuse one host, skip inference for duplicate evidence, pause reminder signals while offline and stop idle compute | Release owner measures host-hours and model attempts per useful document. |

## Weeks 17–19

- **Week 17** Repeat the isolated partial-delivery and retry check using the shared AWS database with authorized staff. Benchmark real inference when quota permits. Rehearse OCR failure and manual recovery with approved non-sensitive scans. Rehearse the staged receipt rules only with an approved mail subdomain and sender. PDFs received via email, WhatsApp or Navision currently enter through staff upload.
- **Week 18** Complete fresh-environment deployment, backup restore and incident drills, validate persistent accounts with their operators and revisit the open AWS Well-Architected findings. Test native OAuth with an owned HTTPS callback if mobile work is scheduled.
- **Week 19** Show protected continuous delivery, team and board history, measured latency, recovery and costs. Verify real mailbox delivery and ERP acknowledgement only if the client authorizes test endpoints. Keep mock and live results separate.
