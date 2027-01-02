# OrderFlow AWS operations

Use this runbook for the private Week 16 environment in Singapore. The assessment app and worker use the `orderflowassessment` database and synthetic ERP snapshot. Historical demo instructions are superseded by the Cognito sign-in flow. Never run the legacy reset, seed or update commands on this release.

## Check credits before a session

Run `./infra/orderflow.sh cost` in a private terminal. The command reads the [account plan](https://docs.aws.amazon.com/boto3/latest/reference/services/freetier/client/get_account_plan_state.html) and the stack’s [monthly budget](https://docs.aws.amazon.com/boto3/latest/reference/services/budgets/client/describe_budget.html). It shows remaining credit, expiry, actual spend, a forecast if available, and [alert states](https://docs.aws.amazon.com/boto3/latest/reference/services/budgets/client/describe_notifications_for_budget.html). The command never requests a plan upgrade or a new notification. Keep the output out of CI and shared logs.

The Singapore assessment's monthly budget is account-wide and includes credits. A low actual value can coincide with a falling credit balance. Compare the remaining balance before and after a session, allowing for reporting delays and other workloads. The template requests alerts at 80% actual and 100% forecast. The API can omit threshold units or forecast amounts. The report marks those fields as unavailable. An alert does not turn off resources or verify delivery of an email.

## Start, connect and stop

With uv installed, run `./infra/orderflow.sh start 45` to schedule shutdown, start compute and open the tunnel. Reconnect with `./infra/orderflow.sh tunnel`. Check or end the session with `./infra/orderflow.sh status` or `./infra/orderflow.sh stop`. The wrapper also accepts `./infra/orderflow.sh staff renew sam` for an expired first login. It uses the orderflow-team profile unless AWS_PROFILE is set.

For direct use of the underlying tools, use an authorized AWS profile, Python 3.11 or newer with current boto3 and PyYAML, AWS CLI and the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html). Set AWS_PROFILE to the team profile on your computer. Commands run at the repository root. All Python commands default to the stack `orderflow` and accept `--stack NAME`.

```sh
export AWS_PROFILE=orderflow-team AWS_REGION=ap-southeast-1
python3 infra/session.py status
python3 infra/deploy-assessment.py --session 45
python3 infra/session.py tunnel
```

Wait for the host to register with SSM before connecting. Open <http://localhost:3230/api/health> and wait for ready to become true, then open <http://localhost:3230>. RDS can take several minutes to resume. The web server listens on loopback. Keep the tunnel in its terminal. Use the exact hostname registered with Cognito. Browser sessions expire after 15 idle minutes or the token expiry.

End the session early from a second terminal. Closing the tunnel alone leaves the host running until the timer fires.

```sh
python3 infra/session.py stop
```

The command stops EC2, waits for both resources and prints their states. During EC2 startup it waits for the running state before requesting one stop. Status also shows AWS’s next automatic restart time when available. Before a session starts, the operator tool checks the event sources, both resource IDs, five-minute schedule, live Lambda target and function settings. A configuration check cannot guarantee that a future invocation will succeed. Before starting a stopped host, the tool [reads back the one-time EventBridge Scheduler schedule](https://docs.aws.amazon.com/scheduler/latest/APIReference/API_GetSchedule.html). It checks that the schedule is enabled with the requested UTC time, no flexible window, the expected role and the exact EC2 stop target. The operator needs `scheduler:GetSchedule` on that schedule. It can stop only this EC2 instance. The database controller is deployed separately in `orderflow-db-sync` and runs even when the application is offline.

| State observed by Lambda | Action |
| --- | --- |
| EC2 pending or running and RDS stopped | Start the configured DB |
| EC2 stopped and RDS available | Stop the configured DB |
| EC2 stopping, RDS restarting, maintenance or another transition | Wait for the next event or timer |
| EC2 running and RDS available | On a scheduled check, send a single due-job signal to the reminder queue |
| EC2 and RDS stopped | Keep checking power without sending jobs |

An EC2 or RDS event triggers a fresh state check. EventBridge also runs it every five minutes, including after the [automatic seven-day restart](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html). RDS must finish starting before AWS accepts another stop. The check is best effort and has no hard five-minute shutdown guarantee. Inspect the controller's CloudWatch log group from the `LogGroup` stack output. Use the [automation upgrade](#update-the-power-controller-and-reminders) to redeploy the controller and check the old scheduler. Running RDS alone for maintenance requires temporarily disabling the rule and restoring it afterwards.

### Verify the deployment

Run `./infra/orderflow.sh verify --controls-only` at any time, including before uploading the first document. The [configuration checks](../infra/controls.py) read the live stack references and compare them with these expectations.

- EC2 requires metadata tokens, uses encrypted EBS and has no inbound rules. RDS uses the same VPC, encrypted storage and a parameter group requiring secure transport. Only the application group can reach the database group on TCP 3306.
- Cognito requires administrator invitations, authenticator MFA, six staff groups and the expected [client callbacks, flows and token lifetimes](https://docs.aws.amazon.com/boto3/latest/reference/services/cognito-idp/client/describe_user_pool_client.html). The mobile client is checked only when configured.
- The controller and worker agree on the reminder queue. The old schedules are disabled. The [queue attributes](https://docs.aws.amazon.com/boto3/latest/reference/services/sqs/client/get_queue_attributes.html) match the encryption, retention, visibility and dead-letter settings. A nonzero dead-letter count requires investigation. Counts are approximate.
- Both S3 buckets have public access blocked, bucket-owner enforcement, default encryption, versioning and a policy denying insecure transport. This check reads configuration without opening staff records, messages or documents.

Run `./infra/orderflow.sh verify` for those checks plus the evidence checks while the servers are stopped. It looks for a completed scheduled controller run in the past 15 minutes, checks encrypted automated [RDS backups](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.html) and reports the latest restorable time. It streams S3 assessment versions into a SHA-256 check in memory. It refuses unexpected keys, missing versions, delete markers or more than 100 versions or 64 MiB. The check can consume AWS request credits. It cannot reveal missing database references or prove a restore will work. A new environment needs a scheduled check, an available snapshot and sample documents first.

Check the latest controller result. When the host is stopped, expect `tick skipped`. With EC2 running and RDS available, expect `tick sent`. A send confirms that the queue accepted a signal. Check the worker journal and the Outbox separately for job completion. A missing scheduled result, an unexpected power action or the wrong dispatch state fails verification.

When the web app and worker are running, use [the recovery check](#verify-the-navision-handoff-and-rehearse-rollback) to compare the live approval trail with the exact stored files.

### Update the power controller and reminders

For an existing installation, run `python3 infra/deploy-assessment.py --automation --plan` to inspect the two stack changes, then `python3 infra/deploy-assessment.py --automation` to apply them. This operation uses the existing instance, database and queue outputs. It leaves the power state unchanged. Check the [property changes](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DescribeChangeSet.html) before applying. The deployer rejects removals and unresolved replacement decisions.

The [controller](../infra/db-sync.yaml) checks actual power state on EC2 and RDS events. Only the five-minute [scheduled event](https://docs.aws.amazon.com/eventbridge/latest/userguide/event-reference.html) can queue `{"kind":"due"}` when both resources are ready. The worker reads current business settings and checks what is due. No reminder runs while the app is down. On resumption, the next scheduled check can take up to one interval plus queue and worker delays. Existing signals expire after ten minutes. Repeated signals are possible and the reminder rules still deduplicate notices.

The two-stack upgrade installs the controller before disabling the previous direct schedule. Existing installations keep that schedule disabled. New installations omit it. If interrupted, repeat the operation and run `./infra/orderflow.sh verify --controls-only`. Leave the EC2/RDS event rule enabled even while both servers are stopped.

## Install and update

The templates in `infra/` declare the network, IAM, RDS, S3, Cognito, SES, SQS, EventBridge, Lambda, CloudWatch, budget and backup settings. The application runs on one existing EC2 host. The release procedure reuses existing stack inputs unless explicitly overridden.

1. For a new namespace, supply authorized `SENDER_EMAIL` and `DEMO_INBOX` environment variables. CloudFormation SES identities can send verification requests. Reusing identities that another stack owns requires an import or different authorized addresses. A second environment consumes additional credits. Check the AWS plan, supported instance classes, service limits and projected cost first.
2. Run the offline checks below. Preview using `python3 infra/deploy-assessment.py --plan`. On initial creation the dependent application preview needs the identity and queue outputs. Inspect CloudFormation change sets. The deployer refuses destructive changes and possible resource replacements, including AMI drift. Review such a change separately.
3. Apply with `python3 infra/deploy-assessment.py --release`. This updates infrastructure, checks that the host security groups have no ingress, and schedules a 45-minute EC2 stop. To deploy only the stacks, omit `--release`. A fresh app stack provisions a running host, so set a stop time promptly. On pre-existing hosts, the updater preserves the original user data to avoid replacement. Application updates use SSM.
4. Run `python3 infra/publish.py`. Both commands require a Free Plan with active status and at least USD 2 remaining credit. This local safeguard cannot reserve credit or cap charges. The publisher bundles allowlisted source, migrations, lockfile and synthetic references only. It uploads the bundle with a [conditional S3 write](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html). A retry reuses an existing encrypted version only if its SHA-256 matches. EC2 fetches and verifies that exact version. An instance lock serializes installations. The build uses npm ci, Prisma generates both clients and the database installer applies forward migrations over TLS. The web and worker run as separate non-root service users. The shared instance role is a known isolation limit.
5. Read the emitted SHA-256, connect through SSM, check health, sign in and exercise the [assessment checklist](WEEK16.md). Use the stop command when finished. Keep logs free of signed approval links, cookies, tokens and personal information.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run test:golden
npm run evaluate:payments
npm run evaluate:payments -- --validation
npm run measure:reads
npx playwright install chromium
npm run test:e2e
cfn-lint infra/*.yaml
python3 -m unittest discover -s infra -p 'test_*.py'
python3 infra/publish.py --check
```

Use the [database and payment assessment instructions](ASSESSMENT_CHECKS.md) for the separate MySQL and Bedrock checks.

The default origin is `http://localhost:3230`. Use `--origin` only after provisioning a trusted external HTTPS front end. Supplying a URL does not provision DNS or TLS. A native public OAuth client is optional through `--mobile-callback`. See the [v1 contract](MOBILE_API.md).

## Local development with Cognito

The laptop can use the existing Cognito web client while EC2 and RDS stay stopped. The app uses a separate synthetic database, local files and an Outbox. It processes staff uploads inline with the same PDF reader and confirmation checks as the worker. Cloud queues, scheduled tasks and email delivery are outside this mode. Stop the local development server before opening the assessment tunnel. They share port 3230.

On a configured machine run `npm run dev:cognito` and open <http://localhost:3230/sign-in>. Use the staff account and MFA described below. A persona cookie cannot grant access. The local server needs an AWS profile with `cognito-idp:AdminGetUser` and `cognito-idp:AdminListGroupsForUser` on the assessment pool to check account and group membership. Keep the server on loopback.

For a fresh machine, install the dependencies and create a private, Git-ignored `.env.cognito.local`. Use the existing identity stack outputs for the pool, domain and public web client. Verify the registered callback is `http://localhost:3230/auth/callback` and logout is `http://localhost:3230/sign-in`. Generate an independent random signing secret. Use `.env.local` for optional local defaults. A dedicated development parameter prefix keeps dashboard keys separate from the assessment stack.

```dotenv
AWS_PROFILE=orderflow-team
AWS_REGION=ap-southeast-1
AUTH_MODE=cognito
COGNITO_POOL_ID=<PoolId>
COGNITO_CLIENT_ID=<ClientId>
COGNITO_DOMAIN=<Domain>
APP_BASE_URL=http://localhost:3230
APPROVAL_LINK_SECRET=<local random secret of at least 32 characters>
DATA_PACK=synthetic
DATABASE_URL=file:./storage/development/orderflow.db
STORAGE_DIR=storage/development
STORAGE_BACKEND=local
NOTIFIER=outbox
BEDROCK_DAILY_CALLS=0
AI_PARAMETER_PREFIX=/orderflow/development/ai
```

Initialize the isolated database once from a shell without exported Cognito or database settings. The [local environment check](../scripts/cognito-env.cjs) verifies the target before seeding. The synthetic history uses the staff document permissions and approval rules. [The initializer](../scripts/seed-scenario.ts) records the reference snapshot used for each approved file. The following import activates current reference data without changing those approvals. Bind each approved staff ID separately. These commands leave the pool and RDS unchanged.

```sh
chmod 600 .env.cognito.local
node --require ./scripts/cognito-env.cjs --import tsx scripts/seed.ts --synthetic --initialize
node --env-file=.env.cognito.local --import tsx scripts/aws/import-reference.ts
node --env-file=.env.cognito.local --import tsx scripts/aws/bind-staff.ts alex orderflow-alex
npm run dev:cognito
```

## Application settings on AWS

IT administrators change business settings, area permissions, provider models and workflow timings under **System**. The web app and worker load settings from RDS on each request or queue message. The first release uses the [documented defaults](CONFIGURATION_AUDIT.md) for missing fields. Existing jobs and signed links keep their deadlines. The deployment leaves saved choices intact.

A role grant applies to staff with the corresponding Cognito group and active binding. It cannot assign a group or override workflow ownership. The web idle limit can shorten an existing session. Its absolute expiry still follows Cognito. Incoming mail is subject to both the configured upload limits and the separate staging limit of 15 MiB per attachment.

The Bedrock field accepts a model or inference profile ID for the Singapore runtime. The [instance role](../infra/orderflow.yaml) currently permits the `apac.amazon.nova-lite-v1:0` profile and its backing model. A different profile needs a corresponding IAM change and sufficient AWS quota. Saving the ID does not change IAM, enable invocation or raise the deployment ceiling.

## AI credentials on AWS

Open **System → AI and workflow** as an IT administrator. Configure the two providers independently using the password fields. Only dashboard keys are used. Removing a key disconnects that provider. Automatic selection reevaluates the remaining providers on the next request. A missing or unreadable selected credential pauses that provider. Key format validation does not establish that a provider will accept the key.

**Test provider** sends a single synthetic item and quantity through the selected model’s [normal request path](../src/adapters/extractor/llm/providers.ts). Save configuration changes first. This optional operation uses one daily attempt and may consume provider credit. [The check](../src/services/providerCheck.ts) verifies both returned fields, timestamps the result and records the administrator in the audit log. The form submits no customer document, prompt or provider credentials. A success applies to that model and key revision. Real document quality requires separate evaluation.

If the test is disabled, review the message beside it, the daily allowance and the deployment ceiling. For an access error, check the selected credential or instance role. For a model error, check the model ID and provider access. For throttling, check the quota before retrying. A failed check never switches the workspace to another provider.

Keys are standard [Parameter Store SecureString parameters](https://docs.aws.amazon.com/systems-manager/latest/userguide/secure-string-parameter-kms-encryption.html) named `/<stack>/assessment/ai/openai` and `/<stack>/assessment/ai/anthropic`. CloudFormation scopes key management to these two names. The database records an opaque revision and a change event without the credential. Web and worker processes load the selected versions and refresh their cached values when the revision changes. For local development use the same three actions (`ssm:GetParameter`, `ssm:PutParameter`, `ssm:DeleteParameter`) on the two development paths only. Removing a stored key does not revoke it at the API provider.

For an upgrade, enter any previously environment-only credentials through the dashboard. The installer no longer imports provider secrets or writes them to the runtime file. A previously saved dashboard key keeps its revision. After confirming the provider status, retire any obsolete credentials according to your rotation policy.

The administrator's per-provider daily limit covers provider checks, document classification, extraction, payment checks and requested reminder rewrites. The deployment's `--calls` setting imposes a second ceiling on Bedrock alone. Keep it at zero while Nova has no quota. Direct API calls can consume provider credit even with Bedrock paused. To stop all model calls select **Off** or set the dashboard limit to zero.

## Email settings in OrderFlow

Sign in as an administrator and open **System → Email settings**. The page checks the two identities created by the stack using [SES GetEmailIdentity](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_GetEmailIdentity.html). The default sender and designated test inbox are the available sending identities. Delivery is limited to the designated test inbox or the [SES success simulator](https://docs.aws.amazon.com/ses/latest/dg/send-email-simulator.html). Simulator messages reach no human inbox.

The web app verifies selections before saving. The worker checks the approved addresses for each message, and the [IAM policy](../infra/orderflow.yaml) enforces the same destination limit. Staff and warehouse overrides take precedence over the default inbox. To return all traffic to simulation, clear the per-person overrides and choose the simulator as the default. At installation the release records the IAM-approved identities separately from the active settings. A new workspace starts with the approved sender and the simulator. Redeploying refreshes the approved list and preserves saved settings and routes. A saved address outside that list holds the message for review. **Reset email defaults** restores the initial sender and simulator and leaves individual routes intact. Adding a new identity still requires a stack change and SES verification. This page controls outgoing delivery. Incoming mail uses a separate receipt rule and verified subdomain.

## Staff access

Use **System → Users** for day-to-day administration. The application database holds users, roles and permissions. Local development and the assessment deployment have separate databases. They share a Cognito pool, so a login created on the laptop is a real pool account. To authorize the same login in another workspace, use **Link existing** there.

1. Under **Role permissions**, add a name and select a workflow template. The template fixes who can perform sensitive actions. Start with minimal access or the template defaults, then save the desired areas. All IT administrator templates grant control of users and settings. Changing the permission matrix takes effect on the next request.
2. Under **Users**, create a sign-in or link an enabled username with one enrollment group matching the initial workflow. An app-created sign-in uses [AdminCreateUser](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminCreateUser.html) with delivery suppressed, followed by [AdminAddUserToGroup](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminAddUserToGroup.html). Both permissions are scoped to the staff pool. A local AWS profile needs those permissions to create accounts. Share the temporary password privately. It expires in two days. The app stores no password and sends no invitation.
3. Edit a user to change their contact email, display name or assigned role. Role changes leave their original enrollment group in place. The old browser session and previously issued API tokens lose access. Changing the contact email clears its forwarding override. The Outbox uses staff IDs. Historical messages without a unique staff match stay out of personal views.
4. Replace primary and stand-in approvers in **SPR routing** before removing their SPR access. Resolve open SPRs and reassign shipments as needed. A user cannot revoke their own administration. Reassign disabled users too before deleting a role.
5. Disable a user to suspend access, then re-enable or remove their OrderFlow binding. Audit history remains. For full offboarding, also disable their Cognito identity in AWS. Pool deletion and recovery when no other administrator can sign in remain operator tasks. If Cognito created an account but group enrollment failed, verify it in AWS, repair its group and use **Link existing**. An unbound identity has no application access.

### Reset or reissue a staff password

1. Verify the person's identity. In **System → Users**, expand another active user, choose **Reset or reissue password** and check the sign-in username before confirming. An administrator cannot use this action on their own account.
2. Choose **Issue temporary password**. The dialog displays a masked, randomly generated password once. Use **Copy password** or **Show**, hand it over privately, then choose **Done**. The dialog closes automatically after two minutes. No email is sent. OrderFlow records the administrator, target and outcome in the audit log without saving the password. Earlier bootstrap files are now obsolete.
3. The user has two days to sign in and choose their own password. They enroll an authenticator on first sign-in or use their existing MFA. If the password expires or is lost, repeat these steps. If a request fails or the result is uncertain, reload the directory and issue a fresh password before handing anything over.

The app checks the stored pool, subject, username and original enrollment group against the enabled Cognito account. It uses [AdminUserGlobalSignOut](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminUserGlobalSignOut.html) for previously enrolled users and [AdminSetUserPassword](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminSetUserPassword.html) with `Permanent=false` for both paths. The instance role permits those operations only in the staff pool. Local Cognito development needs the same permissions. Existing OrderFlow sessions and API logins stop working. If an old Cognito browser session persists, sign out and start a fresh sign-in.

### Recover a lost authenticator

1. Verify the person's identity over a trusted channel, such as a callback to a known number. If someone else may know the password, issue a temporary password first and hand it to the verified user privately. Anyone who knows the password could otherwise enroll a replacement device.
2. Open **System → Users**, expand another active user's entry and choose **Reset MFA**. Check the username, confirm identity verification and select **Remove authenticator**.
3. Have the user sign in promptly with their current password (or the newly issued temporary password), scan the new QR code and enter the code from the replacement device. If their browser retained the old Cognito session, start a fresh sign-in in a private window.

The action ends sessions, leaves the password and role unchanged and records the administrator, user and outcome. [AdminDeleteSoftwareToken](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminDeleteSoftwareToken.html) removes only that user's authenticator. The staff pool still requires MFA. A missing authenticator means the user can go straight to setup at the next sign-in. If Cognito does not confirm removal, check whether setup appears before retrying. Another administrator must handle an administrator's recovery. Keep a second administrator available.

The instance role grants this operation only on the staff pool. Local Cognito development needs the same permission. OrderFlow does not receive the QR code or authenticator secret.

### Bootstrap and recovery

The initial synthetic roster has seven IDs including alex (IT), sam (Sales), priya (Product), janet and marcus (approvers), peter (Purchase) and farah (Finance). Use the operator command for initial enrollment while the host is online. For example, to bootstrap IT, run `python3 infra/staff.py create alex`. For Sales, run the command below.

```sh
python3 infra/staff.py create sam
```

This creates an invite-only Cognito user, assigns the approved group and binds the subject on the host. No invitation is sent. A private, Git-ignored file in `storage/staff/` holds the username and one-time password. Hand it to the intended operator privately, remove the local copy and complete first sign-in within two days. The user changes the password and enrolls an authenticator. Only an administrator can recover an account. If the dashboard is unavailable and an initial password expires before enrollment, run `python3 infra/staff.py renew sam` (substitute the staff ID). This issues a [new temporary password](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminSetUserPassword.html) in the same private file and refuses an already enrolled account. When reusing an existing pool user, assign the correct group first, then run `python3 infra/staff.py bind sam USERNAME`. A different subject cannot overwrite a staff binding.

For immediate app revocation, run `python3 infra/staff.py disable sam`. This invalidates the binding and sessions. Disable the account in Cognito as well when offboarding. Binding the same active Cognito user again restores access after another sign-in.

## Rehearsal and limits

For a shared assessment pool, leave port 3230 free and run `bash scripts/aws/smoke.sh --isolated --journey` from the project root with the AWS profile, AWS CLI, installed dependencies and Chromium available. This builds a private production copy on loopback with disposable SQLite storage, local files and a local Outbox. The journey loads the 12 synthetic orders before activating the current reference data. It compares the original and cancelled revisions of ORD-1041 through web and bearer API downloads, then processes a new order. It uses real Cognito MFA with temporary users, checks the activation ID and never binds to the existing assessment database. The IT step creates a restricted role and account inside OrderFlow, checks its access, changes role, verifies revocation and removes the test binding. The test removes its temporary users and working directory on exit. EC2 and RDS can remain stopped. This mode does not exercise S3, SQS, RDS or SES.

On an isolated synthetic roster with no lasting user bindings, keep the tunnel open and run `bash scripts/aws/smoke.sh`. Add `--journey` to exercise the six stories. The test provisions disposable credentials, signs in using Chromium, tests permitted and denied operations and removes each test identity and binding. It retains synthetic business documents and their audit trail. The full journey checks that delivery targets the SES simulator before making business decisions. Never run the separate local queue probe against queues owned by the live worker.

Use **System → Email settings** to choose the simulator or an approved inbox. The publisher cannot switch delivery to a real mailbox. The Free Plan account currently reports zero daily Nova Lite tokens. Use `./infra/orderflow.sh quota` or `python3 infra/publish.py --check-bedrock` for a read-only [applied quota check](https://docs.aws.amazon.com/servicequotas/2019-06-24/apireference/API_GetServiceQuota.html). This exits unsuccessfully when the model has zero daily tokens, cross-region requests per minute or cross-region tokens per minute. A nonzero `--calls` checks all three before publishing. The default `--calls 0` pauses Bedrock only. After confirming actual quota, approval for APAC processing and available credit, use a small daily limit such as `--calls 5` at publication. A limit is a count of attempts across the database per UTC day. It cannot change AWS quotas. Model results are suggestions. No Textract access is granted.

## Optional inbound mail

**Staged only.** The shared assessment has no verified receiving subdomain. Use manual PDF upload until an authorized subdomain and synthetic sender are available. The stack is independent of outbound simulator delivery. Raw messages can contain sensitive data. Keep real orders, payment details and personal mail out of this test.

1. Verify a dedicated subdomain with SES in Singapore. Its mail exchange must point to [the Singapore inbound endpoint](https://docs.aws.amazon.com/general/latest/gr/ses.html) with priority 10 and hostname `inbound-smtp.ap-southeast-1.amazonaws.com`. Never change the parent domain's MX records.
2. Set `MAIL_DOMAIN` to the lowercase subdomain and `APPROVED_MAIL_SENDER` to the approved test address. Prepare the dedicated stack. Check its change set and leave its rule set inactive while installing the worker.

```sh
python3 infra/deploy-assessment.py --plan --prepare-mail "$MAIL_DOMAIN"
python3 infra/deploy-assessment.py --prepare-mail "$MAIL_DOMAIN"
```

3. Follow the release procedure above in a bounded session. The publisher detects the prepared stack, loads the queue and bucket into the worker and applies the additive receipt migration. Verify worker health. Confirm there is no other active receipt rule set in the region.
4. Only for the approved rehearsal, select the dedicated set using `python3 infra/deploy-assessment.py --activate-mail "$MAIL_DOMAIN"`. An unrelated active set blocks the operation. Test one synthetic PDF at a time with a single recipient named `sales`, `finance` or `purchase` at that domain. The envelope sender and From address must match the approved sender. Require TLS, SPF, DKIM, DMARC, virus and spam checks. Check the correct role's inbox and audit record before confirming the document type. Replaying the same message and attachment index should produce no new document, even after removal.
5. Run `python3 infra/deploy-assessment.py --deactivate-mail "$MAIL_DOMAIN"` before stopping the rehearsal. [SES deactivation affects regional receiving](https://docs.aws.amazon.com/ses/latest/APIReference/API_SetActiveReceiptRuleSet.html). The command checks the selected set belongs to this exact stack and subdomain. It leaves queued work and retained objects intact. Stopping EC2 alone does not stop mail intake.

The [receipt rule](../infra/inbound.yaml) writes raw mail to a private versioned S3 bucket. An [SES S3 notification](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html) reaches Lambda through SNS. The parser accepts at most eight PDF attachments, 15 MiB combined, and 22 MiB raw mail. Failed trust checks leave the raw object isolated. The worker can read staged PDF versions only. SQS carries an object reference and digest. Failed messages remain eligible for retries and dead-letter handling. Mail and noncurrent object versions each have a 15-day lifecycle rule. The separate assessment evidence bucket preserves version references. Imported mail skips AI extraction for every provider.

## Private Well-Architected review

The [Week 16 report](WELL_ARCHITECTED.md) covers a subset of the standard AWS lens. The separate [CloudFormation workload](../infra/review.yaml) is private, preproduction and retained on stack deletion. It can be reviewed with both servers stopped.

```sh
python3 infra/deploy-assessment.py --review
python3 infra/review.py
python3 infra/review.py --report
```

For a **new** workload, check the [evidence and proposed owners](../infra/review-baseline.json) against the actual installation before recording the baseline with `python3 infra/review.py --apply --milestone --report`. The tool checks choice IDs and refuses to overwrite another reviewer's notes or answers. It reuses the [named milestone](https://docs.aws.amazon.com/wellarchitected/latest/APIReference/API_CreateMilestone.html) on repeat runs. The report reads that snapshot so later changes remain separate. Make subsequent assessments in the AWS console, saving a new milestone with test evidence for each closed finding. Keep the workload private.

## Recovery and continuous deployment

Inspect `systemctl status orderflow-web orderflow-worker`, their journals and the protected `/var/log/orderflow-assessment-install.log` via SSM. Never copy the environment file. Check disk before repeated deployments. Keep the current and prior known-good builds and their matching protected settings.

Each new installation stages an immutable reference snapshot in RDS. The installer switches one `active` link to select the build, root-only settings and snapshot ID together. Each activation has a distinct ID even when reusing a build. The installer requires a 200 response with the expected ID and a worker that polled each configured queue successfully. The worker records its PID and activation in a [systemd runtime directory](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#RuntimeDirectory=). The first upgrade preserves the legacy build and its configuration. Only legacy recovery uses the older readiness check without a worker marker.

A failed activation restores and rechecks the previous pair. A failed first installation or failed recovery stops both services. The deployment command reports failure even if recovery succeeds. To undo a successful release during an existing session, check the previous settings are still appropriate for the database schema, identity configuration, mail destination and AI allowance. Then run `./infra/orderflow.sh rollback`. It uses the host lock and will never start EC2. It requires the new installer and a previous activation. A successful rollback swaps the two entries, so repeating it switches back. Verify `/api/health`, sign-in, worker logs and a sample workflow before ending the session.

Rollback cannot undo database migrations, documents, decisions, messages or infrastructure changes. Keep schema upgrades backward-compatible and test restoration to an isolated database before any incompatible migration. Do not reset a live database to troubleshoot a build.

An accepted SES response records a message ID. A failed or uncertain send stays in review to avoid duplicating a notice. Check the queue dead-letter alarm and document processing state before redrive. Document work messages contain IDs. Mail messages also carry version and integrity metadata. An expired processing lease can be reclaimed. Persistent reading failures fall back to human entry.

After publishing, CI runs the configuration checks using the deployment role. A failed check reports a failed deployment job. It does not undo an activated release. GitHub Actions uses the `aws` environment, the role ARN secret `AWS_DEPLOY_ROLE_ARN` and the variables `AWS_REGION`, `STACK_NAME`, `SENDER_EMAIL`, `DEMO_INBOX` and optional `MOBILE_CALLBACK`. Restrict the environment to reviewed main-branch deployments. The reference OIDC role template has broad deployment permissions and needs review before enabling it. Set `DEPLOY_ENABLED=true` only when that environment is ready. CI includes a disposable MySQL 8.4 service for migrations, partial deliveries and concurrent retries. CI deploys main after tests, previews guarded changes, arms the timer and publishes. No long-lived AWS keys belong in CI.

### Verify the Navision handoff and rehearse rollback

Use the read-only command after two successful installations and at least one approved order. It waits for the running host and database. It checks the controller, automated backup and encrypted S3 versions, then [reads the live records](../infra/ec2/verify-live.ts) as the application user. It checks the pinned reference snapshot, original PDF versions, approved JSON, approval actors and PO revisions. It includes customer cards and manual cancellations. It prints counts and release hashes. It does not mark files as downloaded or submit anything to an ERP.

```sh
./infra/orderflow.sh recovery
```

**Optional read timings** Use an idle synthetic assessment. See the [first timed run](WEEK16.md#read-timings-on-ec2-and-rds). The same check can time the order dashboard, shipment list and mobile payment summary through their backend functions.

```sh
./infra/orderflow.sh recovery --measure
```

The probe skips startup and authentication. It warms each view once, runs 20 sequential reads and reports row counts, median and 95th percentile in milliseconds. It checks for active sessions and pending work before sampling and stops if the size of a view changes during measurement. The timing output contains no order details. This mode keeps the current release running and cannot be combined with a rollback. Use a representative test workload before setting performance targets.

**Optional interruption test** Use only during a maintenance window on the private synthetic stack. Close all tunnels and pause uploads first. Allow at least 12 minutes on the shutdown timer after RDS is ready. Copy the two full hashes from the command above in the indicated order. Both the web app and worker restart twice.

```sh
./infra/orderflow.sh recovery --rehearse CURRENT_SHA256 PREVIOUS_SHA256
```

The [operator command](../infra/recovery.py) verifies the exact EC2 shutdown target, checks for Session Manager connections and inspects the document and optional inbound queues. The [host script](../infra/ec2/rehearse.py) takes the deployment lock and checks the release pair, settings, MySQL schema and migrations. It refuses unexpired staff sessions, unfinished documents, pending dispatches and imminent scheduled jobs. These are point-in-time checks. Keep staff and new work out of the maintenance window.

The host runs both switches under one lock. Each build must pass the web and worker readiness checks. The reference snapshot, file and approval records and selected order fields must match before, during and after the exercise. The script attempts to restore the original release even if the previous release fails its data check. If a check fails or the operator disconnects, inspect the SSM command status, service readiness and release pointers before taking action. Running a second manual rollback without checking could switch away from a healthy build. A successful rehearsal proves application rollback for this pair. Restoring MySQL from a backup remains a separate drill.

### Rolling back changes to invoice handling

The December 28 invoice migrations add nullable columns. Retain the previous build, but check the schema before switching. A build that predates invoice reconciliation cannot see the payment hold or the confirmed PI source. Keep staff and workers from processing orders with the older code. Use the read-only recovery command above and deploy a corrected compatible build if the records already depend on these fields.

## EC2 release cleanup

Both the assessment and presentation installers run [the cleanup helper](../infra/ec2/prune.py) under the same host lock as rollback. Before building, the installer frees space from earlier deployments and keeps a completed build requested for reuse. Once the new build passes its health checks, it saves the former active version as `previous` and reclaims older builds. This runs during deployment and needs no timer or additional AWS resources.

- The assessment retains both activation records, their protected settings and the builds they use. Two settings revisions can share one build. Repeating the same build with identical settings preserves an existing rollback target.
- The separate presentation workspace retains its current and previous ready builds. The old standalone application in `/opt/orderflow/app` is outside cleanup.
- Cleanup removes retired deployment directories, their obsolete activation records and matching legacy environment files. It leaves RDS, S3 versions, shared secrets and system logs alone. Allow space for a third build while a deployment is underway.
- A missing rollback pointer suspends removal for that workspace. An invalid pointer or a process still using a retired build blocks cleanup. Check service working directories and the deployment links before retrying. Never select a rollback target by the directory timestamp.

For an existing running session, preview the files and directories across both workspaces. Run the second command to apply the same policy without restarting the app.

```sh
./infra/orderflow.sh cleanup --dry-run
./infra/orderflow.sh cleanup
```

The commands use SSM and never start a stopped instance. Neither command changes the shutdown schedule. Use `./infra/orderflow.sh rollback` to switch the assessment to its previous activation.

## Saving money

Stopping compute preserves the database, versioned documents, EBS disk, secrets, queues, logs and fixed IP. These resources can still use credits. For retirement, deactivate any dedicated inbound rule and review its retained mail before removing that stack. Stop both services, retain required evidence and a recoverable database snapshot, then remove the rehearsal and sync stacks before the host stack and finally the work and identity stacks. Review retained buckets, object versions, snapshots and the user pool separately. Never delete the shared team environment as part of a rehearsal.

## Private documents

Keep original client documents and derived data out of the synthetic AWS assessment, release archive and model requests. Historical presentation instructions that used account selection no longer provide browser access.
