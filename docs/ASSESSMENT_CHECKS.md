# Week 16 verification after the AWS rehearsal

These results are from 27–28 December 2026 on the development Mac with disposable business data. The Cognito walkthrough uses the assessment identity pool. See the [cloud rehearsal](WEEK16.md) for separate checks on the EC2 release and RDS records.

## Staff and role administration

The [administration checks](../tests/integration/staffCloud.test.ts) cover duplicate names, stale edits, invalid area combinations, administrator lockout, creation failures, role changes and browser and bearer revocation. The [database checks](../tests/integration/fulfilmentCloud.test.ts) run against both SQLite and disposable MariaDB. They check disabled users, active shipment assignments, primary and alternate approver changes, preserved leave and the immutable reference roster. The [Outbox checks](../tests/integration/emailSettings.test.ts) verify that a reused name or email cannot transfer earlier messages.

The [browser scenario](../tests/e2e/staff-admin.spec.ts) created a restricted Sales role, granted access to the Inbox, reloaded, renamed it, deleted it and checked the Users page as staff. The test passed in Chromium and both WebKit profiles. These tests use the isolated sign-in adapter.

For the separate [Cognito walkthrough](../scripts/aws/smoke-auth.ts), an administrator created a user through OrderFlow. The test harness set a permanent password on the disposable account before authenticator enrollment. It verified the restricted Outbox landing page, denied web and API access, reassigned the user to Finance, rejected the previous session and bearer token and removed the disabled binding. The test used an isolated local database and real Cognito identities. It did not reset a permanent staff account or send an invitation.

## Sales and Purchase quantities

The [integration checks](../tests/integration/fulfilmentCloud.test.ts) use the database-backed reference gateway and synthetic PDFs. They passed on SQLite and a separate loopback MariaDB 13.1.2 instance using the MySQL schema and driver.

- A PO for 100 with an ERP receipt for 95 received two simultaneous submissions of the same five-unit arrival. The board and detail returned 100 with one new receipt and one audit event.
- A 50-unit line received a 30-unit delivery twice with the same ID. Two distinct requests then tried to deliver the remaining 20. Only one succeeded. Reapplying the migrations preserved both accepted deliveries.
- An amendment that would remove delivered units was blocked. Another delivery arrived while the test file store was saving a revised export. The rejected approval left one committed revision. A refreshed approval preserved all 15 shipped units. Cancelling the balance preserved those deliveries and prevented further ones.
- The mobile handler tests used a controlled token verifier with real staff bindings. They covered cookie-only access, revoked access, Finance read-only access, retries, changed payloads and excess quantities. Chromium also exercised the web form through a reload.

The [MySQL job](../.github/workflows/ci.yml) provisions an isolated MySQL 8.4 service for each run. It has not run on GitHub yet. To reproduce locally, point `ORDERFLOW_TEST_DATABASE_URL` at a fresh disposable, loopback-only database. Use host `127.0.0.1`, an explicit port, user `orderflow_test`, database `orderflow_ci` and privileges scoped to that database. Run `npm run test:mysql`. It applies the checked-in migrations, writes synthetic data and refuses to run the scenarios over existing orders. It leaves the test database in place. The normal `npm test` run uses SQLite when this variable is unset.

### Receipt sources and approval versions

The [gateway tests](../tests/integration/fileNavisionGateway.test.ts) combined two goods receipts for the same PO, including a repeated part and an additional part. Reversing the file order produced the same totals. The [database checks](../tests/integration/fulfilmentCloud.test.ts) combined 40 and 55 imported units with one retried five-unit arrival. Both database engines returned 100 on the board and detail page, retained the newer imported timestamp and kept the previous reference version unchanged.

The [shipment tests](../tests/integration/shipments.test.ts) matched a supplier’s part code using the vendor on the PO and flagged two matches at the same vendor. The [cloud adapter tests](../tests/integration/staffCloud.test.ts) rejected duplicate receipt and item numbers, invalid receipt dates, stale approvals after a stock change and a stale cancellation after reverting to an earlier snapshot. The stale order had byte-identical JSON under both versions.

The seven-account Cognito walkthrough compared the same reference version on the Sales review, preview, order page, mobile profile and file list. Purchase saw 95 imported units on the historical order. The new shipment showed zero imported units and two recorded in OrderFlow after a repeated mobile submission. Sales had no receipt breakdown.

### Six-month replay

The [replay](../scripts/replay-runner.ts) ran against a disposable copy of the synthetic reference files on 28 December. It flagged the 28 seeded discrepancies in 128 PO lines and all eight discrepancies in 20 receipts. All 60 orders reached an approved export after simulated staff review. These checks exercise known examples. They do not measure field accuracy on Spectra’s real orders. The [measurement boundary](NAVISION_ADAPTER.md#measuring-order-processing) matters because the export has no ERP acknowledgement.

### Shipment details on the mobile API

In the [Cognito walkthrough](../scripts/aws/journey.ts), Sales and Purchase opened SHP-0004 from ORD-1042. The part PC-4402 had 100 units invoiced and 95 received. Only Purchase could see the eligible parts and supporting document references. The other five accounts could not open the shipment. For a new purchase, the recorded count reached two and then five. Retrying did not increase it.

The [route tests](../tests/integration/staffCloud.test.ts) completed the five-unit shortfall once, rejected a retry with changed quantities and denied Sales permission to record receipts. The [order tests](../tests/integration/orderDashboard.test.ts) compared two orders created from proforma invoices without a customer PO. Both the shipment list and detail used the invoiced part quantities, excluded the bank charge and agreed with the dashboard.

### Scheduled work and duplicate delivery

The [worker test](../tests/integration/staffCloud.test.ts) passed a scheduled SQS signal through the actual job service with a synthetic PO. The first check used a one-hour window. After the administrator setting changed to 48 hours, the worker saved one due-soon notice. A simulated failure acknowledging the message caused a retry. No second notice appeared. After the clock advanced beyond the deadline, two more signals produced one overdue notice. The final audit contained two alerts.

The [controller tests](../infra/test_db_sync.py) execute the Python embedded in the deployed CloudFormation template. They cover 20 combinations of EC2 and RDS states. A state-change event alone never sends a reminder. The tests also simulate a queue outage followed by an automatic database restart while EC2 is stopped. The controller still requests the database stop.

### Concurrent shipment reviews

The [database tests](../tests/integration/fulfilmentCloud.test.ts) simulated two people submitting decisions for the same over-receipt on SQLite and MariaDB. Each run saved one decision and one audit entry. Reopening the finding did not make the first request valid again. In the [browser test](../tests/e2e/story-5-shipments.spec.ts), the second tab showed the accepted decision and a refresh warning on Chromium, desktop WebKit and iPhone WebKit.

During the [isolated Cognito walkthrough](../scripts/aws/journey.ts), Purchase resolved the five-unit difference on SHP-0004 using an access token. A repeated submission returned 409. Purchase reopened it with the latest version and the original submission still returned 409. The other six accounts completed their role checks. A final check found zero temporary accounts.

The [shipment service tests](../tests/integration/shipments.test.ts) forced an audit failure during assignment and a request for missing documents. Neither operation left a new owner or sent a message. The [API tests](../tests/integration/staffCloud.test.ts) submitted a document request twice at the same time. One returned 200, the other 409, and the Outbox had one request. Sales could see internal stock shipments but could not start tracking one, take ownership or decide a finding. A deadline alert waited until an eligible Purchase contact was active again.

## Navision handoff and staff roles

On 27 December 2026, the [isolated walkthrough](../scripts/aws/smoke.sh) built a production copy and used seven temporary accounts in the assessment Cognito pool. The business database, file storage and notification outbox were local and disposable. Sales approved a synthetic PO, downloaded its PI as PDF and obtained the same JSON as the preview through both the web session and bearer API. Every other role was denied both export routes. Finance confirmed payment, Product requested stock, an assigned approver approved it and Purchase released the PO and recorded two arrivals. A native delivery of two out of five units left three on the web page after a retry. Excess delivery failed. A final check found no temporary identities in the pool.

The [export tests](../tests/integration/staffCloud.test.ts) exercised a new customer, a manual cancellation, role restrictions, an incorrect order, unpinned storage and corrupted bytes. The [amendment test](../tests/integration/fulfilmentCloud.test.ts) also passed on a disposable MariaDB 13.1.2 instance. It confirmed that a failed amendment remained unavailable and the approved amendment and cancellation matched their previews. No test connected to a Navision server.

### Historical approvals in the Cognito workspace

On 28 December 2026, the [isolated Cognito walkthrough](../scripts/aws/smoke.sh) replayed 109 steps across 12 synthetic orders in SQLite, then imported the current staff reference data. Sales downloaded both revisions of ORD-1041 through the browser and mobile API. Each pair of files matched byte for byte and agreed with its approved digest. Looking up either file through ORD-1042 returned 404. The draft ORD-1039 had no exports.

The same session created ORD-1043, confirmed its payment, submitted and approved SPR-0006 and recorded two arrivals on SHP-0007. The mobile delivery and retry left three of five units outstanding on the website. All seven temporary users signed in with Cognito MFA. A final pool check found zero temporary accounts. This run used the local Outbox and files. It did not start EC2 or RDS.

The [initialization test](../tests/integration/awsAdapters.test.ts) ran setup twice, preserved all 12 approval records and compared every download with the original revision. The five seeded SPRs were visible to their requester and hidden from a different product manager. The pending permit for PO-8341 was visible in the Purchase queue and hidden from Sales. The test also verified the approver ID on the two approved SPRs. Run `npm test -- tests/integration/awsAdapters.test.ts` for the offline checks or follow the [Cognito rehearsal procedure](AWS_DEPLOY.md#rehearsal-and-limits) for the browser and bearer requests.

## Native workflow verification

A subsequent [seven-account test](../scripts/aws/journey.ts) used bearer authentication for PO upload and initial confirmation, repeated the PUT, then reviewed and approved the same order on the web. It checked both invoice PDFs, both approved JSON downloads and the next action and customer update on the order. After payment, the Purchase account saw the correct delivery balance and no proof events. Finance and Sales could retrieve the PI. The other roles were denied. A final pool check found zero temporary users.

The [transaction test](../tests/integration/fulfilmentCloud.test.ts) submitted two confirmations for one document concurrently against SQLite and disposable MariaDB 13.1.2. Both returned the same order number. Each database contained one order, one revision and one confirmation event. A separate [failure test](../tests/integration/intake.test.ts) interrupted customer lookup during routing, verified the original document and audit counts and then retried successfully. [Mobile tests](../tests/integration/staffCloud.test.ts) covered changed upload limits, type confidence, role permissions, activity redaction and prevention of silent type changes.

## Purchase request reliability

In the [SPR integration tests](../tests/integration/spr.test.ts), a failing Outbox write left the request in Draft with no token, submission event or jobs. An edit while collecting evidence stopped submission. When the reminder audit write failed during a leave handover, the original assignee and link remained valid and the job remained pending. Replaying the job twice produced one reminder for the stand-in and revoked the former approver’s links.

The [database concurrency suite](../tests/integration/fulfilmentCloud.test.ts) passed six cases on SQLite and a disposable MariaDB 13.1.2 instance. Concurrent submissions created one set of pending jobs. After rejection, concurrent appeals opened one new round. Two concurrent job runs issued one reminder. Approval cancelled the outstanding jobs. These tests used a fake clock and an isolated Outbox. They did not deliver to staff mailboxes.

## Purchase amendments and reminders

In the [isolated Cognito walkthrough](../scripts/aws/journey.ts), Purchase recorded two units, retried the same receipt and cancelled the remaining three through the web form. The bearer API returned USD 20.20, zero remaining and both original dates. An amendment with the earlier revision returned 409. A fresh amendment restored the original five approved units before the final delivery of three. The other accounts with access to the request could not open the purchase API.

The [worker recovery test](../tests/integration/payments.test.ts) holds a reminder before delivery and marks its PO paid in the reference data. The worker suppresses that reminder. It also suppresses a stale countdown after midnight and respects a paused reminder schedule. A fake delivery adapter records the one current message after reminders resume.

The [fulfilment tests](../tests/integration/fulfilmentCloud.test.ts) ran against SQLite and temporary MariaDB. Two concurrent checks produced one payment reminder and one shipping alert. Moving both deadlines retired both pending messages. The next checks created one replacement each. Cancelling the unreceived purchase preserved the simulated SES acceptance ID and retired the remaining pending alert.

For a five-unit purchase, a new receipt invalidated the earlier review. Cancelling the remaining units left three recorded units payable at USD 30.30 and preserved the shipment and deadlines. The [mobile checks](../tests/integration/staffCloud.test.ts) cover a second example with two units payable at USD 20.20. They also cover revoked permissions, hidden shipment numbers and refusal of quantity changes on a cancellation.

## Finance confirmation and reminders

The [payment tests](../tests/integration/payments.test.ts) cover a proof whose corrected reference points to another invoice. A manual link stays on the selected order and the discrepancy requires a Finance review. An invalid correction rolls back the other edits in the same submission. A confirmed proof cannot be edited, removed or linked to a second invoice.

The [database concurrency test](../tests/integration/fulfilmentCloud.test.ts) ran on SQLite and an isolated MariaDB 13.1.2 database with the MySQL migrations. After a correction, the first review was rejected even with a reason. Two simultaneous confirmations from the new review produced one confirmation audit event and one warehouse notice.

In the [two-tab browser test](../tests/e2e/story-4-payments.spec.ts), Finance entered a reason in one tab. The other tab corrected the amount. Submitting the original tab showed a review warning, kept the order at proof received and created no warehouse notice. All three Finance scenarios and the audit filter passed on Chromium and on separate WebKit runs using the desktop Safari and iPhone 15 profiles.

The [Cognito walkthrough](../scripts/aws/journey.ts) checked the mobile API at all three stages. The invoice started as awaiting, became proof received after document confirmation, and became paid after Finance confirmed in the browser. The mobile response included the days waiting and no proof fields.

The service checks the saved draft against the current invoice before sending and before and after an AI rewrite. Tests rejected a paid or cancelled invoice, a changed invoice amount, changed numbers or currency in model output, and a response that arrived after payment. An injected audit failure left the draft unsent. The tests use simulated providers and mail delivery.

### Payment after a revision

The [Sales and Finance walkthrough](NAVISION_ADAPTER.md#what-happens-when-a-paid-order-changes) uses a separate seeded database for each [browser profile](../tests/e2e/story-4-payments.spec.ts). Sales approves a quantity change. Finance verifies a read-only proof, tries to confirm without a reason and then reconciles the revised total. The [PO tests](../tests/integration/poReview.test.ts) verify that draft edits and a change to the shipping date alone keep the earlier confirmation.

The [database tests](../tests/integration/fulfilmentCloud.test.ts) cover a stale Sales preview when Finance confirms between preview and approval. An injected failure after staging the revised file rolls back its ledger entry and the payment changes together. Only the initial export stays available, and no warehouse hold survives the rollback. The [payment tests](../tests/integration/payments.test.ts) replace the PI number, currency and amount separately. Restoring the original amount during an open review still requires a Finance decision, even when the old proof matches again. They check the original audit, hold and replacement notices, rejected reminders and the exclusion of revised amounts from outstanding totals. The [mobile test](../tests/integration/staffCloud.test.ts) compares a replacement PDF with its upload and refuses both a damaged file and a download after Inbox access is withdrawn.

## Database operations

Run `npm run measure:reads` from the repository root. The [measurement script](../scripts/measure-reads.ts) counts Prisma model calls with the same synthetic 12 orders, six shipments and a warmed reference snapshot. The counts include gateway calls. They do not measure individual SQL statements, network latency or billed AWS operations.

| View | Before | After |
| --- | ---: | ---: |
| Shipment board | 17 | 10 |
| Shipment timeline with the most linked documents | 5 | 1 |
| ORD-1042 detail | 23 | 15 |
| Order dashboard | 30 | 20 |
| Repeat shipping deadline check | 6 | 4 |
| Repeat customer payment reminder check | 6 | 3 |
| Repeat vendor payment check with 1 extra purchase due | 3 | 2 |
| Repeat vendor payment check with 25 extra purchases due | 27 | 2 |
| Native order search with one match | 30 | 15 |
| Native order search without a match | 30 | 1 |
| Suggested SPRs, original 12 orders | 27 | 6 |
| Suggested SPRs, one additional draft | 32 | 6 |
| Suggested SPRs, 20 additional drafts | 127 | 6 |

The [vendor payment check](../src/services/payments.ts) reads the released purchases and looks up notice history in one batch. The same offset can trigger a fresh reminder if the payable amount or deadline changes. The figures above measure a repeat check after the first reminders have been recorded.

The web payment board took five calls after reusing its invoice list. The mobile summary used two, one for orders and one for the order numbers with proofs. Repeating the late payment check added one lookup for previously drafted reminders. The six-call comparison for that check was measured after batching invoices and before dropping proof contents from the job.

The [SPR service](../src/services/spr.ts) and dashboard use the same [batch of approved quantities and deliveries](../src/services/fulfilment.ts). They also read partial deliveries against orders created from proforma invoices. SPR demand includes draft lines with staff edits where no approved quantities exist. A mixed test combined 740 units from an edited draft, 20 remaining on an approved order and seven remaining on a PI. The evidence presented for approval showed 767 units. The six-operation measurement uses the seeded dataset. A PI without a PO can require two additional queries for invoices and their edits.

The previous native route computed the whole dashboard before filtering. Its before figures use the dashboard measurement. The new route still reads the order list to preserve search and status ordering. It loads evidence for matching orders and skips web summary tiles. Deadline checks batch the duplicate-notice lookup. Measure p95 latency with a larger AWS dataset before deciding whether to persist a separate search index.

The additional draft experiment copies a synthetic draft into separate orders with distinct document and revision IDs and the same customer PO number. Native search for one draft went from 16 to 14 operations. For 20 drafts it went from 149 to 14. These are local Prisma operation counts, not timings on RDS. A separate five-document test compares dashboard findings to each full review, including a price override, a suggested alias, an unknown customer, an unknown part and a missing PO number.

### Catalogue lookup time

In the local `npm run measure:reads` run, the median time for 1,000 exact item numbers and 1,000 vendor codes across 10,000 synthetic products fell from 106.39 ms to 0.63 ms after [indexing the immutable snapshot](../src/adapters/navision/storedGateway.ts). The script verifies every match and rejects any database call during the lookup loop. It warms both methods and measures five batches after one warm-up batch. Loading, validating and indexing the snapshot, HTTP and AWS latency are excluded. The existing Prisma operation counts stayed the same.

## Whole PDF review

On 28 December 2026, [integration tests](../tests/integration/applicationAi.test.ts) covered the nine supported document types with simulated provider responses. They check that the draft is separate from business values until review and each confirmed document reaches its intended workflow. The [browser test](../tests/e2e/pdf-review.spec.ts) corrects a vendor PO reference and adds a line in Chromium and desktop and mobile WebKit.

A separate isolated run on the Mac and EC2 used a synthetic 12-page payment PDF. A simulated OpenAI response let us verify that one request included the original bytes, a repeated upload with the same key reused the receipt, and reviewing the draft left payment unconfirmed. EC2 used a private network namespace and disposable SQLite storage. This checks the application flow. It does not measure provider accuracy on handwriting.

## Mixed PDF and manual entry

On 28 December 2026 the [isolated Cognito walkthrough](../scripts/aws/journey.ts) uploaded a [six-page synthetic proof](../scripts/aws/scan-fixture.ts) with a searchable cover, one image of a payment slip and four searchable annexes. The web service read only page 2 with OCR. Finance selected the type with an access token. The API returned USD 1,240.00 and a page 2 highlight with the original page coordinates. AI was paused. Before the fix, the same PDF returned blank amount and currency fields.

A second PDF with six textless pages required manual entry. The API rejected a confirmation with no values, accepted the typed fields once, accepted the identical retry and rejected a changed amount. No live provider, email recipient or client ERP was involved. The walkthrough used seven temporary Cognito accounts and disposable local business data. Cleanup left zero temporary accounts.

The [transaction suite](../tests/integration/fulfilmentCloud.test.ts) passed all 10 cases on SQLite and disposable MariaDB 13.1.2. Two simulated Finance staff submitted different amounts for one unreadable PDF. Only the successful staff member's two edits and one proof were stored. Only that staff member could retry the winning entries without a conflict. Review did not authorize payment. The [worker tests](../tests/integration/staffCloud.test.ts) also rejected a changed source file before routing and verified the OCR highlights against the same evidence indexes used for model suggestions.

The scan limit applies to textless pages across one PDF. A page with positioned text and a separate image uses its text layer only. The English OCR test measures a synthetic slip, with no conclusion about handwriting, different scripts or client accuracy.

## Payment evidence

The [assessment script](../scripts/aws/evaluate-payments.ts) creates PDFs in memory and shares the worker's reader. Each set has 36 distinct documents, six per group. The groups cover standard labels, page rotation, image-only scans, alternate labels, missing amounts and distracting monetary values. It scores amount, currency and reference for a Finance upload. Expected absences count as correct only when the reader returns no value. Classification is checked separately. A wrong suggestion is a non-empty value different from the expected one. The evaluation makes no payment decisions and sends no notices.

| Local command | Matched including expected blanks | Unexpected blanks | Wrong suggestions | Local p95 |
| --- | ---: | ---: | ---: | ---: |
| `npm run evaluate:payments` | 104/108 | 4 | 0 | 480 ms |
| `npm run evaluate:payments -- --validation` | 106/108 | 2 | 0 | 470 ms |
| `npm run evaluate:payments -- --held-out` | 90/108 | 18 | 0 | 451 ms |

The first development run matched 85/108 with five incorrect suggestions and 18 blanks. The first validation run matched 82/108 with 26 blanks. Both sets informed reader changes, including joining split OCR labels and withholding ambiguous identifiers. The third set was run after those changes and is reserved for comparison. All 36 of its document types were correct. The reader matched 30/36 amounts, 36/36 currencies and 24/36 references. Twelve missing values came from unfamiliar labels and six from scans. A separate set will be needed for unbiased evaluation if these cases inform further tuning.

Each latency is a single local process's nearest-rank p95 for reading, classifying and extracting. PDF generation, queueing, AWS calls and human review time are excluded. Peak process RSS was about 789 MiB on the local held-out run, including synthetic generation and the OCR runtime.

The first test on the headless EC2 host produced blank synthetic page images because the generator used system fonts. The same worker extracted the expected amount from a scan generated on the Mac. The [generator](../scripts/aws/scan-fixture.ts) now draws the standard fonts packaged with PDF.js on both platforms. The change affects synthetic inputs, so the earlier development result of 103/108 with five blanks is not directly comparable. No parsing rules were tuned to the held-out set.

A temporary copy of the generator on EC2 produced the same held-out counts as the local run. The network-isolated process ran as the worker user with a 900 MiB memory limit. The measured p95 was 2,016 ms and peak RSS was about 620 MiB. The six-page case took 2,142 ms to read, extract and check the page 2 evidence in a separate process. These checks exclude SQS and S3 latency and concurrent uploads. They cannot establish client accuracy or production capacity.

## Testing a saved provider

On 28 December 2026, an isolated production build used temporary credentials and simulated OpenAI responses. In Chromium at 1280 pixels, **Test provider** showed the pending state, confirmed the expected item and quantity, and retained the result and one counted attempt after reload. In WebKit at 390 pixels, changing the saved model cleared the previous result. A simulated access denial counted as the second attempt and displayed an error without exposing the response body.

The [integration tests](../tests/integration/applicationAi.test.ts) cover provider selection and the shared daily allowance. For an authorized live check, an IT administrator saves the key and model in **AI and workflow** and selects **Test provider**. This sends one synthetic example, consumes one attempt and may incur a provider charge. A successful response verifies that example only.

## Live AI comparison still pending

The automated provider tests exercise OpenAI, Anthropic and Bedrock with simulated responses. No live inference is part of the standard test suite. To compare a direct provider on a configured local Cognito workspace, save its API key in **AI and workflow**, enable payment checks, select the matching provider in **AI and workflow** and explicitly run one of these commands. Each uses the same daily budget as the app and may incur API costs. To stay offline, use `npm run evaluate:payments -- --held-out`.

```sh
node --env-file=.env.cognito.local --import tsx scripts/aws/evaluate-payments.ts --openai
node --env-file=.env.cognito.local --import tsx scripts/aws/evaluate-payments.ts --anthropic
```

### Bedrock

A read-only check on 27 December 2026 covered all 17 enabled regions. The standard Runtime quotas returned no usable positive combination for this workload. The two Jamba 1.5 models in US East (N. Virginia) had a positive per-minute rate but a zero daily limit. Some models showed positive input and output limits on [the separate Mantle endpoint](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-mantle.html). The account reported no available agreement for the OpenAI and Anthropic candidates. The [GLM 5.3 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-zai-glm-5-3.html) requires a cross-region Runtime profile. Positive Mantle entries cannot enable it. No inference, agreement, quota or plan change was requested by the survey.

The account's Singapore Nova Lite daily quota and both cross-region rate limits were zero. Check with `./infra/orderflow.sh quota`. An enabled comparison requires a positive quota, an approved synthetic APAC rehearsal, available Free Plan credits and a release with a positive daily budget. The default is zero. Do not change the plan, quotas or model automatically.

For an authorized session, publish the candidate using the [operator procedure](AWS_DEPLOY.md). Run the following from an SSM shell on the running assessment host. The transient unit gets the same environment, CA bundle, working directory and user as the worker. It does not print database credentials.

```sh
base=/opt/orderflow-assessment
sudo systemd-run --wait --pipe --collect --uid=ofworker \
  --property="WorkingDirectory=$base/current" \
  --property="EnvironmentFile=$base/runtime.env" \
  --setenv="NODE_EXTRA_CA_CERTS=$base/rds-ca.pem" \
  /opt/node/bin/node --import tsx scripts/aws/evaluate-payments.ts --bedrock
```

The comparison uses the held-out set, the real model client and the same daily attempt counter as uploads. Allow up to 36 distinct requests plus cached replays. With a lower cap, an incomplete run fails and checked readings can be reused on a later UTC day. The application records model revision, request ID, token counts and validated proposals in its restricted reading table. The report totals usage for those records, including cached responses. Separate fresh calls from cache hits when assessing billing and latency. No raw prompts, credentials or personal documents belong in evidence.

Require evidence for every eligible result, no misleading amounts sent, no additional wrong suggestions and a reduction in missing or incorrect fields. Before widening access, measure actual review corrections, time and cost per document with Finance. Verify the model made no business decisions. A local score or simulated response cannot satisfy the live comparison.
