# Testing

> For the current cloud deployment, use [Week 16 architecture and verification](WEEK16.md) and the [operator runbook](AWS_DEPLOY.md). The notes below describe earlier demonstration builds.

How the tests are organised, how to run them, and what they prove. For the checks a person does by hand before a demo, see [MANUAL_TEST.md](MANUAL_TEST.md).

## Commands

| Command | What runs | Time |
|---|---|---|
| `npm run typecheck` | `next typegen` (route types) then `tsc --noEmit`, TypeScript strict | ~20 s |
| `npm run lint` | ESLint with the Next.js rules | ~15 s |
| `npm test` | Vitest: unit, integration, invariant and golden tests (every `*.test.ts` under `src/` and `tests/`) | ~1 min |
| `npm run test:golden` | The golden dataset as a printed table: one row per case, accuracy per document type and per flag code | ~10 s |
| `npm run test:e2e` | Chromium tests for all six stories and staff permissions | ~1.5 min |
| `PLAYWRIGHT_PROFILE=safari npm run test:e2e` | Role administration, Finance, receipt and dropdown tests on desktop WebKit | ~1 min |
| `PLAYWRIGHT_PROFILE=iphone npm run test:e2e` | The same tests with WebKit emulating an iPhone 15 | ~1 min |
| `npm run replay` | The KPI replay over six synthetic months (not a test, but it checks that every seeded error is flagged) | ~40 s |

Install the browsers with `npx playwright install chromium webkit`. Run the three profiles one after another. Each invocation rebuilds the test app with a fresh copy of the invoices. The WebKit profiles simulate browsers and do not establish physical-device coverage.

Run one file or one test while working: `npx vitest run src/domain/shipment` or `npx vitest run -t "5 units short"`. Run one golden case: `npm run test:golden -- ship-receipt-short`.

## Results

Obtained on 25 November 2026 on Windows 11, Node.js 22.15 (after adding the AWS version):

| Check | Result |
|---|---|
| `npm run typecheck` | clean |
| `npm run lint` | clean |
| `npm test` | 599 of 599 tests passed in 33 files |
| `npm run test:golden` | 44 of 44 cases passed. Extraction: document type 75/75, fields 812/812. Rules: every expected flag found, no unexpected flag |
| `npm run test:e2e` | 12 of 12 passed |
| `cfn-lint` (both templates, ap-southeast-1 and ap-southeast-2) | no errors |
| `npm run replay` (17 November) | 60 orders and 20 receipts replayed; 36 of 36 seeded errors flagged, 0 findings that were not seeded |

The extraction figures are for **our own synthetic PDFs**, which the default reader was written for. They say nothing about Spectra's real documents. When Spectra's samples arrive, add them to the golden dataset (see [data/README.md](../data/README.md)) and expect lower numbers at first.

## The layers

### 1. Unit tests: every rule in `src/domain`

Next to each rule file, for example [src/domain/shipment/assess.test.ts](../src/domain/shipment/assess.test.ts) next to `assess.ts`. They call pure functions with plain values, so they run in milliseconds and need no database.

Most are **table-driven**: one row per case, so adding a case is adding a row.

```ts
it.each([
  ["everything agrees", 100, 100, 100, "match", "", []],
  ["the deck's example: received 5 fewer than invoiced", 100, 100, 95, "variance", "5 units short", ["QTY_VARIANCE"]],
])("%s", (_name, invoiced, packed, received, status, note, codes) => { ... });
```

| File | Rules |
|---|---|
| `src/domain/money.test.ts`, `time.test.ts` | Decimal arithmetic and rounding; Singapore business days, "in 7 hours" |
| `src/domain/flags.test.ts`, `fields.test.ts` | Flag fingerprints and decisions; current value = extracted value + edits; undo |
| `src/domain/po/checks.test.ts`, `partMatch.test.ts`, `export.test.ts` | Story 1 and 2: PO checks, alias and similar-part suggestions, export file, amendments, deliveries |
| `src/domain/spr/spr.test.ts` | Story 3: state machine, reminder schedule, stand-in routing, signed links, suggestions |
| `src/domain/payment/payment.test.ts` | Story 4: matching a proof to a PI, payment status, late payers, vendor payment reminders |
| `src/domain/shipment/assess.test.ts` | Story 5: quantity reconciliation, required documents, due-date window boundaries, shipment status |
| `src/domain/order/status.test.ts` | Story 6: `deriveOrderStatus` (status, owner, next action, delay reason, ship-date risk, tasks), customer update, tiles |
| `src/domain/kpi.test.ts` | KPI arithmetic used by the replay |
| `src/adapters/extractor/extractor.test.ts` | The default reader on sample PDFs; the LLM reader with a fake model (its answer is checked against the PDF text and falls back when it is wrong) |

### 2. The golden test: reading and rules against known answers

`data/golden` holds 44 cases: PDFs plus, for each, the expected document type, the exact text of every field, and the flags the rules must raise ([cases.json](../data/golden/cases.json)). The Navision data they are checked against is in `data/golden/navision`; earlier orders, aliases, open PIs and earlier proofs are in [context.json](../data/golden/context.json).

The runner ([scripts/golden-runner.ts](../scripts/golden-runner.ts)) keeps two questions apart:

- **Extraction accuracy** (what the reader got right): document type and each field, reported per document type.
- **Rule correctness** (what the deterministic checks did with what was read): expected flags found, missing, unexpected, reported per flag code.

A case **fails** when a document type is wrong, an expected flag is missing, or an unexpected *blocking* flag appears. An extra warning or note is listed but does not fail the case. A wrongly read field is listed under extraction and shows up as a failure only if it changes the flags.

It runs in two ways: inside `npm test` ([tests/golden/golden.test.ts](../tests/golden/golden.test.ts)), and as a readable table with `npm run test:golden`. The golden suite exercises the local reader. [Provider integration tests](../tests/integration/applicationAi.test.ts) simulate external responses. See [payment comparisons](ASSESSMENT_CHECKS.md) for separate, explicitly enabled live checks.

### 3. Integration tests: services with a real database

[tests/integration](../tests/integration). Each test gets its own world from `createWorkspace()` ([tests/helpers/workspace.ts](../tests/helpers/workspace.ts), built on [scripts/temp-workspace.ts](../scripts/temp-workspace.ts)):

- a **temporary SQLite file** with the real migration applied,
- a **temporary copy of a Navision folder** (golden, demo or replay data; exports go to its own `export/`),
- a **`FakeClock`** the test moves by hand (`workspace.clock.advanceHours(24)`), followed by `runDueJobs()` exactly as the demo clock buttons do.

Tests never share state and never touch `storage/` or `data/navision/export`. Short-cuts for common steps (take in a PO, set a ship date, approve the export) are in [tests/helpers/flows.ts](../tests/helpers/flows.ts); they call the same services the pages call.

| File | Covers |
|---|---|
| `foundation.test.ts`, `fileNavisionGateway.test.ts`, `sampleData.test.ts` | Outbox, audit log, reference counters, file store, clocks, `runDueJobs`; the Navision gateway's reads and approved writes; the sample data generator |
| `intake.test.ts`, `poReview.test.ts` | Stories 1 and 2 |
| `spr.test.ts` | Story 3, including the reminder and hand-over timeline |
| `payments.test.ts` | Story 4 |
| `shipments.test.ts` | Story 5 |
| `orderDashboard.test.ts` | Story 6, on the full seeded demo scenario (ORD-1042 blocked), plus ship-date alerts |
| `replay.test.ts` | The KPI replay's staff rules, and a short replay through the real services |
| `awsAdapters.test.ts` | The AWS pieces without an AWS account: `S3FileStore` and `SesNotifier` with fake AWS clients (test recipient, de-duplication, drafts emailed only when sent, a refused email recorded not lost), the AWS settings and their error messages, the jobs endpoint's secret, and that the MySQL schema is up to date |

### 4. Invariant tests: the design principles

[tests/invariants](../tests/invariants), one file per promise in [CLAUDE.md](../CLAUDE.md). Each tries hard to break the promise: other roles, the system user, long runs of the due jobs, tampered input.

| File | Promise |
|---|---|
| `export-needs-approved-preview.test.ts` | Nothing is written to the Navision export folder without a person approving a preview of exactly that content; the gateway itself checks the approval hash |
| `no-auto-correct.test.ts` | Every value is kept exactly as read, even when a suggestion is ready |
| `override-needs-reason.test.ts` | An override or a shipment resolution without a reason (or a name) is refused; findings never close by themselves |
| `paid-needs-finance.test.ts` | An order is never Paid without Finance's confirmation; the warehouse message appears only after it; only `confirmPaid` sets the confirmation |
| `reminders-stop-after-decision.test.ts` | SPR reminders and the hand-over stop once Janet (or the stand-in) decides |
| `approval-link.test.ts` | Expired, used, tampered, never-issued and wrongly signed approval links are rejected and logged |
| `same-input-same-output.test.ts` | Classification, extraction and the golden report are identical on every run |
| `money-never-float.test.ts` | No float columns, no float money in Navision files, no `parseFloat` on money in the code |

### 5. End-to-end tests: the screens in a real browser

The [browser tests](../tests/e2e) include a two-tab payment correction and role restrictions. The [Playwright configuration](../playwright.config.ts) starts the app with `npm run e2e:server`. Each run follows these steps.

1. Copies the application and synthetic data into [a private workspace](../scripts/e2e-prepare.ts) under `.e2e`.
2. Seeds its SQLite database and issues [short-lived staff sessions](../scripts/e2e-sessions.ts). The isolated test copy uses a fixture for the Cognito group check. Production builds include no browser test login or account selector.
3. Builds this copy and starts it on loopback port 3217. Playwright exercises session cookies and permissions. The approval tests check that anonymous requests require sign-in before opening the same link with an approver session.

So the tests never touch your demo database, and they can run while `npm run dev` is open. The tests run one after another in file order on that one seeded scenario; each uses its own order or document so they do not depend on each other's results. On a failure, Playwright keeps a screenshot and a trace in `test-results/` (`npx playwright show-trace <path>`).

| File | Happy path | Failure path |
|---|---|---|
| `story-1-capture.spec.ts` | An Inbox PO is read, highlighted on the PDF and checked against Navision | An unknown document is not routed until a person chooses its type |
| `story-2-review.spec.ts` | Accept a suggestion, override a price with a reason, approve the preview, PI available, alias remembered | Blocking findings disable the export; an override with no real reason is refused |
| `story-3-spr.spec.ts` | Pre-filled SPR, the signed-in approver decides from the link, the link then closes | Unknown part fills nothing in; a tampered link is rejected |
| `staff-admin.spec.ts` | Create, configure, rename and delete an unused role | A non-admin cannot reach user administration |
| `story-4-payments.spec.ts` | Finance confirms an exact proof; warehouse message in the Outbox | A short payment needs a reason; other roles cannot confirm |
| `story-5-shipments.spec.ts` | 5 units short and AWB missing are flagged; a resolution is recorded with a name; due-date alert in the Outbox | A resolution without a reason is refused; Finance cannot act |
| `story-6-dashboard.spec.ts` | ORD-1042 blocked with owner, next action, risk; search, filter, customer update, timeline | No-match search, unknown order is 404, the dashboard has no data entry |

### 6. The KPI replay

`npm run replay` ([scripts/replay-runner.ts](../scripts/replay-runner.ts)) runs the six-month synthetic history in `data/replay` through the real services on a simulated clock, with simulated staff, and reports order-processing time, error rate, approval turnaround and overdue orders. Only the baseline has timestamps for Navision creation. The [OrderFlow timer](NAVISION_ADAPTER.md#measuring-order-processing) stops at approved export, so the report omits percentage change for that measure. The report says plainly that the data is synthetic and the staff are simulated, and lists every simulated delay. The report is saved to `reports/kpi-replay.txt`. Change a delay with `npm run replay -- --set reviewMinutes=45`.

### 7. Continuous integration and the AWS checks

The [current release evidence](WEEK16.md#current-aws-release) includes the read-only AWS verification. Run `./infra/orderflow.sh recovery --measure` during an idle, bounded session to collect backend timings. The [catalogue benchmark](ASSESSMENT_CHECKS.md#catalogue-lookup-time) runs locally with `npm run measure:reads`.

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every push and pull request: typecheck, lint, `npm test`, the golden test, the Playwright tests, `cfn-lint` on both CloudFormation templates, and a syntax check of the server scripts. The deploy job runs only after all of them pass ([AWS_DEPLOY.md](AWS_DEPLOY.md)).

Checked by hand when the AWS version was built (25 November 2026):
- `cfn-lint` on `infra/orderflow.yaml` and `infra/github-deploy-role.yaml` for ap-southeast-1 and ap-southeast-2: no errors.
- MySQL 8.4 in Docker with `require_secure_transport=ON`: the MySQL migration applied over TLS; without the `sslaccept`/`sslcert` parameters Prisma refused (no TLS), which is why the server's `DATABASE_URL` carries them. The full demo seed (109 steps, all six stories) then ran on MySQL, the order dashboard matched the SQLite result exactly, and `POST /api/jobs/run` refused a missing or wrong secret and ran with the right one.
- See the later [Week 16 evidence](WEEK16.md) for EC2, RDS, Cognito, S3, queues, the scheduler and SES simulator checks.

On 3 December 2026, a disposable MySQL 8.4 instance enforced TLS while the full seed and the Story 5 and 6 demo ran. Rerunning initialization preserved the shipment resolution, linked PDF, dashboard status, clock and alert records. The jobs endpoint refused a missing secret and produced both alert types once for the same new order. The local run used filesystem storage and the Outbox. Live AWS service verification follows the [team-stack demo](WEEK16.md#what-the-assessor-can-see).

### 8. Spectra's real sample documents (private)

The originals presentation browser rehearsal covered the shipment checklist, inbound receipt finding, signed collection, open payment action and dashboard. The same checks passed on AWS after a presentation-service restart. A download through the app matched the original PDF's SHA-256, and all 12 selected objects were present in the encrypted S3 document bucket. [Original-document presentation setup](AWS_DEPLOY.md#private-presentation-with-original-documents)

These run only where the private folders exist (`data/Sample data/`, `data/spectra/`); they skip themselves elsewhere, including on GitHub.
- `npm run test:golden:spectra`: 16 hand-checked cases on the text-based real documents (customer PO, proforma invoices, commercial invoices, packing lists, air waybill, permits, two bank payment documents, a vendor invoice). Always uses the offline reader. Result on 1 December 2026: 16 of 16, document type 16/16, fields 129/129. The templates were written from these same documents, so this shows they work, not how they will do on new ones.
- `data/spectra/spectraSample.test.ts` (private, like the data): the real PO through the checks and the export, real proofs of payment waiting for Finance, real shipping documents linked by hand, a scanned PDF reported as unreadable.

## Writing a new test

- **A new rule** goes in `src/domain` with a table-driven test next to it. Write the test first.
- **A new screen or action** gets an integration test of its service (copy the top of any file in `tests/integration`), and, if it is part of an acceptance criterion, a step in the story's e2e test.
- **A new design promise** gets its own file in `tests/invariants`, named after the promise, starting with `// INVARIANT:`.
- **A new kind of document or flag** gets a golden case in [scripts/sample-data/golden.ts](../scripts/sample-data/golden.ts); `npm run seed:synthetic` regenerates `data/golden`.
- Never use `new Date()` in a test to mean "now": use the workspace's `FakeClock`.

## What is not tested automatically

- The ordinary test suite uses simulated AWS clients. The [operator runbook](AWS_DEPLOY.md) covers the separate Cognito walkthrough, bounded release, read-only recovery and optional service timings.
- Live OpenAI, Anthropic and Amazon Bedrock calls. Automated tests exercise provider selection, structured output, budgets, fallback and permissions with simulated responses.
- How the pages look, and anything about a real Navision, a real mailbox or WhatsApp. These are in [MANUAL_TEST.md](MANUAL_TEST.md) or are out of scope for the POC.
