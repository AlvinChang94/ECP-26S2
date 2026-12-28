# Spectra OrderFlow: proof of concept

A web app for SCCCI x NYP AI Innovation Challenge 26S2, problem statement PS11 (Spectra Innovations: purchase and sales order automation around Microsoft Dynamics Navision). Staff sign in through Amazon Cognito with authenticator MFA. The private AWS stack runs the web app and worker on EC2 with RDS MySQL, versioned S3 storage, SQS, SES and EventBridge.

**People approve every export and payment.** OpenAI, Anthropic or Amazon Bedrock can help classify uploads, extract fields, check proof-of-payment values and reword reminder drafts. Matching, validation, routing, statuses and reminder schedules use TypeScript rules. The [Navision handoff](docs/NAVISION_ADAPTER.md) uses a synthetic reference snapshot. Sales approves and downloads JSON files from OrderFlow. There is no live ERP connection.

Eligible uploads use one full-PDF request for classification and extraction. The selected provider receives all pages, including handwriting and attachments. Staff can select **Read locally without AI**. [Local OCR](docs/ASSESSMENT_CHECKS.md#mixed-pdf-and-manual-entry) is a fallback for up to five scanned pages. Both the web app and the [mobile API](docs/MOBILE_API.md#reviewing-a-scanned-pdf) require a person to check the draft before routing it.

## Run the AWS app

From an authorized workstation with the team AWS profile and Session Manager installed, run `./infra/orderflow.sh start 45` to start a stopped stack for 45 minutes. For a running stack use `./infra/orderflow.sh tunnel`. Open <http://localhost:3230> and sign in with your assigned staff account. Check status with `./infra/orderflow.sh status`. To finish early use `./infra/orderflow.sh stop`. The [operations guide](docs/AWS_DEPLOY.md) covers setup, deploying changes and checking the automatic shutdown.

The AWS release uses synthetic data. All browser sessions require a Cognito identity, a matching enrollment group and an active staff binding with an OrderFlow role. A signed approval link also requires the assigned approver to sign in. Without Cognito, staff access is unavailable.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs local development with Cognito on port 3230 after [workstation setup](docs/AWS_DEPLOY.md#local-development-with-cognito) |
| `npm run seed` / `npm run reset-demo` | Resets offline fixtures only, on Spectra's documents when `data/spectra` is present (private), otherwise on the synthetic data |
| `npm run seed:synthetic` | Regenerates the synthetic sample data and loads the synthetic demo (what GitHub and the end-to-end tests use) |
| `npm run seed:spectra` | Loads the demo on Spectra's documents (needs the private `data/Sample data` and `data/spectra` folders) |
| `npm run typecheck` | Checks types |
| `npm run lint` | Checks code style |
| `npm test` | Unit, integration, invariant and golden tests (Vitest) |
| `npm run test:golden` | Runs every golden case and prints a pass/fail table with accuracy figures |
| `npm run test:e2e` | Runs Chromium on an isolated database at port 3217. See [browser profiles](docs/TESTING.md#commands) to include desktop and mobile WebKit. |
| `npm run replay` | Replays six synthetic months and saves four measures to `reports/kpi-replay.txt`. [Processing time](docs/NAVISION_ADAPTER.md#measuring-order-processing) ends at approved export. ERP creation time remains unknown. |

Deployments automatically retain the active and previous versions on EC2. See [EC2 release cleanup](docs/AWS_DEPLOY.md#ec2-release-cleanup) for a manual preview and cleanup during a running session.

## Use Cognito locally

Run `npm run dev:cognito` on a [configured workstation](docs/AWS_DEPLOY.md#local-development-with-cognito) and open <http://localhost:3230/sign-in>. This uses the real staff accounts and MFA with a separate synthetic SQLite workspace, local files and an Outbox. It runs without EC2, RDS or the SSM tunnel. Use Node.js 22.13 or newer and run `npm ci` first. Stop the local server before opening a tunnel to the AWS application.

For the [Navision walkthrough](docs/NAVISION_ADAPTER.md#demonstrate-the-handoff), sign in locally as Sales and open [ORD-1041](http://localhost:3230/orders/ORD-1041). Both the approved order and the subsequent cancellation are available under **Navision exports**. In Purchase, [SHP-0004](http://localhost:3230/shipments/SHP-0004) shows the difference between 100 units invoiced and 95 received on GR-2048.

## Configuration

The [configuration audit](docs/CONFIGURATION_AUDIT.md) lists the dashboard controls, deployment limits and business rules that still require a code change. Deployments preserve saved choices. If a key previously existed only in a local environment file or deployment secret, save it in the dashboard before using that provider.

## Business settings and permissions

Sign in as an IT administrator and open **System**. OrderFlow stores your choices in the application database and audits changes. No environment edits or restart are needed.

- **Business settings** controls the workspace time zone, fallback currency, web session idle timeout, SPR link validity, reminder hours, handover and expiry checks, vendor payment reminders, document type confidence and PDF limits.
- **[Users](http://localhost:3230/settings/users)** lets an administrator create or link Cognito sign-ins, edit contact details, assign roles, disable access, remove disabled users from this workspace and set the primary and stand-in SPR approvers.
- **[Role permissions](http://localhost:3230/settings/permissions)** lets an administrator add and rename roles, set their page access and delete unused roles. Each role uses one of the six workflow templates. The web app and mobile API enforce saved changes. See [staff access](docs/AWS_DEPLOY.md#staff-access) for login, suspension and recovery.
- **AI and workflow** controls the Bedrock model or inference profile ID, direct providers and late customer payment reminders.

New SPR submissions and appeals use the saved schedule. Existing jobs and signed links keep their deadlines. A changed currency fallback only fills missing values. See the [configuration audit](docs/CONFIGURATION_AUDIT.md) for defaults, ranges and deployment limits.

## AI and workflow settings

On AWS, open **System → AI and workflow** as an IT administrator. Paste an OpenAI or Anthropic API key into its password field and save. You can configure both, replace either or remove a dashboard key. AWS Systems Manager stores the keys as encrypted parameters. Saving a key does not call the model. The dashboard is the only place to configure these keys. Removing one disconnects that provider until an admin saves another key. See [credential setup and rotation](docs/AWS_DEPLOY.md#ai-credentials-on-aws).

After saving the provider and model, choose **Test provider** to verify access. This optional check sends one fixed example and compares the returned item and quantity with the expected values. It uses one daily request and can consume provider credits. Changing the model or replacing the key requires a new check for that configuration.

The dashboard reports key presence, the active model and usage. Administrators can select a provider, change model IDs, pause features, set daily limits, adjust document and shipping warnings, set reminder and shipping lead times, and control margin visibility. Saved changes take effect for new requests and worker jobs and appear in the audit log.

- **Automatic** selects OpenAI when its key is present, then Anthropic if only that key is present, then Bedrock if enabled. An explicit selection overrides automatic routing. An unavailable provider leaves the local result in place. The app never retries another provider automatically.
- Direct defaults are [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) and [Claude Haiku 5.5](https://platform.claude.com/docs/en/about-claude/models/overview). Each direct provider starts at 10 attempts per UTC day across all features. Classification and extraction can use two requests for one upload. Failed attempts count. Set the limit to zero or choose **Off** to pause calls. Direct API calls use the selected provider's account and can incur charges.
- Only use approved documents in the synthetic workspace. Document reading controls Sales and Purchase. Payment checks control Finance and can transmit full bank documents. Incoming email requires its own switch and the relevant feature. Private data packs stay offline. Each queued file stays with its original provider or falls back to local reading. No AI result automatically confirms an order or payment.

## Email settings

**System → Email settings** shows SES verification status, the outgoing sender, the default receiving inbox and individual routes for staff and the warehouse. Select the simulator to test without delivery. Only approved stack addresses can be used for real delivery. Incoming PDF intake requires the [separate receiving setup](docs/AWS_DEPLOY.md#optional-inbound-mail).

## AWS architecture

Start with the [Week 16 rehearsal](docs/WEEK16.md), [AWS deployment guide](docs/AWS_DEPLOY.md), [Well-Architected findings](docs/WELL_ARCHITECTED.md) and [mobile API](docs/MOBILE_API.md). The deployment uses the Singapore region, synthetic data, the SES simulator and an encrypted Session Manager tunnel. Nova Lite inference is paused while the account has no daily token quota.

Use `./infra/orderflow.sh cost` privately to check remaining credit and budget status. Run `./infra/orderflow.sh verify --controls-only` to [check live settings](docs/AWS_DEPLOY.md#verify-the-deployment) with both servers stopped.

[GitHub Actions](.github/workflows/ci.yml) runs tests on pushes to main and on pull requests. Deployment is opt-in through the protected AWS environment.

## Where to read next

| Document | For |
| --- | --- |
| [AWS proof-of-concept plan](docs/AWS_POC_PLAN.md) | Original migration plan for Cognito, Bedrock and automated AWS deployments, with Week 16 and 19 acceptance tests |
| [docs/DEVELOPER_GUIDE.md](docs/DEVELOPER_GUIDE.md) | New to Next.js? Start here: tour of the code, how one request travels, recipes for common changes |
| [docs/FEATURE_MAP.md](docs/FEATURE_MAP.md) | Each acceptance criterion: screen, route, rule, test, how to demo it |
| [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) | Earlier fixture walkthrough (ORD-1042). Use the Week 16 guide for AWS. |
| [docs/TESTING.md](docs/TESTING.md) and [docs/MANUAL_TEST.md](docs/MANUAL_TEST.md) | How the tests are organised; what to check by hand before demo day |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Design choices and where the build differs from the deck |
| [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md) | Open questions for Spectra |
| [docs/AWS_DEPLOY.md](docs/AWS_DEPLOY.md) | Deploying to AWS, CI/CD, saving money, troubleshooting |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The AWS design and how it meets the six Well-Architected pillars |
| [docs/AWS_MAPPING.md](docs/AWS_MAPPING.md) | Each deck service: built or planned, and which adapter it is |
| [docs/NAVISION_ADAPTER.md](docs/NAVISION_ADAPTER.md) | Navision reference data, approved exports and remaining integration steps |
| [data/README.md](data/README.md) | What the sample data is and how to swap in Spectra's real data |
| [CLAUDE.md](CLAUDE.md) | The standing rules of the project |

## What it does

The six stories share a [Navision reference gateway](docs/NAVISION_ADAPTER.md). The AWS app displays the version and first import time of its synthetic RDS snapshot. Sales can download approved files from S3 through OrderFlow. Purchase can compare [imported receipts with recorded arrivals](docs/NAVISION_ADAPTER.md#check-a-split-receipt). Spectra’s live ERP remains disconnected.

| Story | Screen | In one line |
| --- | --- | --- |
| 1 Capture and check a PO | Inbox and upload, PO review | Staff upload a PDF received through email, WhatsApp or Navision. The reader proposes values for comparison with PDF evidence and ERP data. |
| 2 Review and remember | PO review, preview, alias memory | Fix or accept each finding (with a reason), undo any change, remember part-number corrections, approve the Navision handoff files and download the PI. |
| 3 SPR from a part number | SPRs, approval link | The assigned approver signs in to use a signed link on AWS. Approval creates a Purchase draft. The default plan sends reminders after 24 and 48 hours, hands over at 72 and reminds the stand-in at 96. |
| 4 Payment tracking | Payments | Finance checks the proof and confirms payment. A [revised invoice](docs/NAVISION_ADAPTER.md#what-happens-when-a-paid-order-changes) pauses packing and reminders until Finance reconciles the earlier payment. |
| 5 Receipts and shipment documents | Receipts and shipments | Purchase compares invoice, packing list and receipts by part and can cancel the unreceived balance. Finance sees the revised amount. Missing shipment documents trigger deadline alerts. Staff can assign follow-up, request a missing document and review discrepancies on the web or through the [mobile API](docs/MOBILE_API.md#shipment-review). |
| 6 Order dashboard | Order dashboard, order page | Status, owner, next action, delay reason and ship-date risk per order, all derived from stories 1 to 5; search, timeline, a customer-ready update. |

Follow [the local demo](docs/DEMO_SCRIPT.md) for ORD-1042 or [the AWS rehearsal](docs/WEEK16.md) for the assessment.

## Test results

On 28 December 2026, typecheck, lint, 812 Vitest tests, 44 golden cases, 11 disposable MariaDB tests, 25 Chromium scenarios, 16 WebKit checks, 69 infrastructure tests and CloudFormation lint passed. The [Week 16 evidence](docs/WEEK16.md) separates the AWS browser rehearsal from local results. See [payment evaluation and database measurements](docs/ASSESSMENT_CHECKS.md) for reproducible local checks.

## Remaining integrations

The AWS release uses synthetic ERP references and versioned import files. Live Navision posting, direct WhatsApp delivery, inbound mail automation, an external phone endpoint and live model inference remain open. The SES simulator is the default test destination. The requirements are in [docs/spec](docs/spec/).
