# Deploying OrderFlow to AWS

How to run OrderFlow on your own AWS account with real email (Amazon SES), document storage (Amazon S3), a managed database (Amazon RDS for MySQL) and scheduled reminders (Amazon EventBridge Scheduler). Everything is created by one CloudFormation template, [infra/orderflow.yaml](../infra/orderflow.yaml). Nothing is clicked together in the console.

The laptop version keeps working exactly as before: with no AWS settings, `npm run dev` uses SQLite, a local folder and the Outbox page.

> **Costs money.** The stack runs a small EC2 server and a small RDS database around the clock until you stop or delete them. Check the [AWS Pricing Calculator](https://calculator.aws/) for your region, and see "Saving money" below. A budget alert emails you at 80% of the monthly budget (default USD 30).

## What gets created

| Piece | Service | Used by |
|---|---|---|
| App server: Amazon Linux 2023, Node.js 22, the Next.js app as a service, fixed public IP | EC2, Elastic IP | Every story |
| Database: MySQL 8.4, encrypted, TLS required, private subnets, daily backups (1 day kept on the free plan) | RDS for MySQL | Every story |
| PDFs (POs, proofs of payment, shipping documents): private, encrypted, versioned | S3 | Story 4 (proofs), stories 1 and 5 |
| Spectra's data pack (their sample documents and what the team built from them): a second private, encrypted, versioned bucket the server can only read | S3, Systems Manager Parameter Store (the bucket's name) | The Spectra demo ([DATA_SOURCES.md](DATA_SOURCES.md)) |
| Email: approvals, payment reminders, warehouse notices, shipment document requests and ship-date alerts | SES | Stories 3 to 6 |
| Due jobs every 5 minutes: SPR reminders, payment reminders, shipment document deadlines and ship-date risk alerts | EventBridge Scheduler + Systems Manager | Stories 3 to 6 |
| Database password, approval-link secret, jobs secret | Secrets Manager | Server setup |
| Network: VPC, public subnets for the server, private subnets for the database | VPC | |
| Monthly budget alert; automatic recovery if the server's host fails | Budgets, CloudWatch | |

[ARCHITECTURE.md](ARCHITECTURE.md) explains the design and how it meets the AWS Well-Architected pillars.

## Before you start

1. **AWS CLI v2, signed in.** Run `aws configure` (access key) or `aws configure sso` (single sign-on), then check with `aws sts get-caller-identity`. Your keys stay in `C:\Users\<you>\.aws\`, never in this project or in Git. If the check says `ExpiredToken`, sign in again (`aws sso login`, or new keys).
2. **Pick a region.** `ap-southeast-1` (Singapore) is closest to Spectra; your CLI's default may be another one. Use the same region in every command below.
3. **The code must be on GitHub, public, on the branch you deploy.** The server clones it on first boot (`RepoUrl`, `RepoBranch` parameters). Push before you deploy.
4. **Two email addresses you can open:** `SenderEmail` (what OrderFlow sends from) and `DemoInbox` (where every email goes; the people in the sample data have made-up addresses). They may be the same address.
5. **Your public IP**, so only you can open the app (it has no real login yet): `curl https://checkip.amazonaws.com`, then add `/32`.

## Deploy

From the project folder. Bash or Git Bash (in PowerShell, put each command on one line and drop the `\`):

```bash
aws cloudformation deploy \
  --region ap-southeast-1 \
  --stack-name orderflow \
  --template-file infra/orderflow.yaml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    AllowedCidr=203.0.113.25/32 \
    SenderEmail=you@example.com \
    DemoInbox=you@example.com
```

It takes 25 to 40 minutes: the database alone takes about 10, then the server installs, creates the tables, loads the demo data and builds the app. The stack only finishes when the app answers, so a finished stack is a working app.

**While it runs, open your mailbox.** SES sends a verification email to `SenderEmail` (and to `DemoInbox` if it is different). Click the links. No email can be sent until you do.

When it is done:

```bash
aws cloudformation describe-stacks --region ap-southeast-1 --stack-name orderflow --query "Stacks[0].Outputs" --output table
```

Open `AppUrl` (for example `http://54.x.x.x:3000`).

## Try stories 3 and 4 on AWS

**Story 3: SPR approval by email.**
1. Pick **Priya Nair**, SPRs, "Open pre-filled SPR", give a reason, **Submit to Janet**. (In the app, the approval request is in Janet's Outbox only: pick **Janet** to see it there.)
2. Within a minute an email arrives in `DemoInbox`: "[OrderFlow test] SPR-0006: approval needed for ...". The first line says it would have gone to Janet.
3. Click the link in the email. It opens the app (from an address inside `AllowedCidr`) without a login. Approve or reject: Priya gets the decision by email.
4. Reminders: leave an SPR undecided. EventBridge Scheduler runs the due jobs every 5 minutes, so the 24-hour reminder arrives 24 hours later. To see it sooner, press **+24 h** in the top bar; the next scheduled run (or the button itself) sends it.

**Story 4: payments.**
1. Pick **Farah Lim**, Payments, open ORD-1034, **Confirm paid**. The warehouse email arrives in `DemoInbox` (in the app it is the warehouse's mail, so only **Alex Wong**, the IT administrator, sees it in the Outbox).
2. Upload a proof of payment on the Inbox page: the PDF is stored in the S3 bucket (`DocumentBucketName` output; look in the S3 console under `documents/`).
3. ORD-1036's payment reminder draft: review it and click **Send**; it is emailed then, not before.

The **Outbox** page still lists every message. On AWS it also shows whether SES accepted it, or why not.

## Demo stories 5 and 6 on the team stack

These steps use the team's existing stack and the synthetic demo. Use its `AppUrl`, `DocumentBucketName`, `DatabaseInstanceId` and `JobsScheduleName` outputs. The full example starts with `ORD-1042` blocked and the `PO-8341` air waybill still in the Inbox. Confirm that starting state before presenting.

1. **Story 6, find the blocker.** As Sam Tan, search the Order dashboard for `ORD-1042`. Show the promised date, ship-date risk, Peter Goh as owner, and the next action. Open the order to show the customer update and timeline, then follow the shipment task to `PO-8341`.
2. **Story 5, review the shipment.** As Peter Goh, show 100 invoiced, 100 packed and 95 received. Show the missing AWB or BL and the permit waiting for confirmation. Click **Request document** beside AWB or BL. Show the new Outbox entry and its SES status, then show the test copy in the team's verified `DemoInbox`.
3. **Save the review and upload the evidence.** Record a reason for the quantity finding, confirm the permit, then upload [the sample air waybill](../data/inbox/awb-pacific-components-po-8341.pdf) from **Inbox and upload** and confirm its type. Reopen the shipment and PDF. Show the resolution with Peter's name, the audit entry and the AWB or BL marked **Present**. Show the new `documents/` object in `DocumentBucketName`. The stored object key is `documents/<SHA-256 of the PDF>.pdf`.
4. **Show persistence and the dashboard update.** Reopen the dashboard as Sam. `ORD-1042` becomes **Ready to ship** while its promised date is still ahead. The dashboard derives this from the saved shipment, decision and order data. With the team stack available for a demonstration restart, run `sudo systemctl restart orderflow` in Session Manager. Reopen the shipment and dashboard to show the resolution, uploaded PDF and derived status survived. `DatabaseInstanceId` identifies the RDS instance holding the records.
5. **Show a fresh scheduled run and both alerts.** As Sam, follow [step 6 of the synthetic demo](DEMO_SCRIPT.md#6-a-new-po-from-email-to-navision-stories-1-and-2-as-sam) to approve a new order. Enter tomorrow's date according to the app's demo clock as the promised ship date. In **Receipts and shipments**, start tracking its order number with the required documents still missing. Wait for the next EventBridge invocation without using the clock or **Run due jobs** buttons. Open the resulting **Document due-date alert** and **Ship-date alert** in the Outbox and check the verified demo inbox. Match the time with **Systems Manager → Run Command → Command history**, where the scheduled command is named **OrderFlow due jobs**. Historical alerts from first boot stay in the Outbox. New alerts use SES.

For the assessment, show the saved shipment and PDF after the restart for **Implementation**, the S3 object and scheduled command with its SES emails for **Cloud Native Development**, and the existing stack's resources alongside [infra/orderflow.yaml](../infra/orderflow.yaml) for **Infrastructure as Code**. Use the same order or shipment reference in the app, email and run output so the evidence can be followed across services.

## Private presentation with original documents

The originals workspace uses the reviewed originals manifest, the selected source PDFs and source-backed Navision records in `data/spectra-originals/`. Locally, set `DATA_PACK="spectra-originals"` in the ignored `.env.presentation` file, run `npm run presentation:import`, then `npm run presentation:preview`. The preview opens at `http://127.0.0.1:3221`. The import can be rerun against the same workspace without duplicating deliveries or PDFs.

On AWS, `infra/ec2/setup-presentation.sh` installs a verified private release archive alongside the existing app. Run `python3 scripts/spectra/package-presentation.py /path/to/release.tar.gz` to build it and print its SHA-256. Stage the archive in the existing private data pack bucket, then use Systems Manager to invoke the installer with the downloaded archive and its SHA-256. The presentation has its own MySQL database, uses the existing private document bucket and binds to `127.0.0.1:3222`. It fetches the current RDS credentials from Secrets Manager at startup. Use a Session Manager port-forwarding session to that port. The presentation uses the Outbox and preserves the original app's database and EventBridge schedule. Dates and receipts missing from the documents stay unknown in the presentation.

## Looking inside the server

There is no SSH and no open port 22. Use Session Manager (install the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) once):

```bash
aws ssm start-session --region ap-southeast-1 --target <InstanceId output>
sudo tail -n 100 /var/log/orderflow-setup.log     # first-boot setup
sudo journalctl -u orderflow -n 100                # the running app
sudo /usr/local/bin/orderflow-run-jobs             # run the due jobs now
```

Each scheduled run is also listed under Systems Manager, Run Command, Command history.

## Resetting the demo or updating the server from a laptop

```bash
npm run aws:reset-demo   # empties the database, reloads Spectra's pack, replays the history (about 3 minutes)
npm run aws:reset-demo -- story3   # the same, but only Story 3's history and Inbox document (a focused demo)
npm run aws:update       # fetches the latest main, installs, migrates, builds, restarts (about 5 minutes)
```

Both use the AWS CLI you are signed in with, find the server from the stack's outputs (`ORDERFLOW_STACK` and `AWS_REGION` change the defaults `orderflow` and `ap-southeast-1`), and print the server's output. The same commands can be run in a Session Manager shell on the server: `sudo /usr/local/bin/orderflow-reset-demo`. A reset keeps the email settings and does not email the replayed history.

## Scanned PDFs and Amazon Textract

On AWS, a PDF with no text layer (a scan) is read by Amazon Textract after it is stored in S3; a PDF with text is read by pdf.js as on a laptop, with no Textract call. The document page shows "Scanned PDF (no text layer): read with Amazon Textract." Reading a scan takes a few seconds to a minute, while the import waits. If Textract fails, the document is still taken in and the page says why, and the person types the values instead (the same as on a laptop: choose the type, type the values from the PDF, confirm). Textract is refused with `SubscriptionRequiredException` on AWS accounts on the Free plan; upgrading the account to the Paid plan enables it with no code change. `SCAN_READER=none` in the server's `.env` turns it off. Cost: about USD 1.50 per 1,000 pages (text detection).

## Changing the sender or the receiving inbox

No redeploy is needed. Sign in as **Alex Wong** (IT administrator), open **Email settings**, type the new addresses and **Save**: the next email uses them. For an address SES has not verified yet, click **Send verification email** and then the link SES emails to it (check spam); until then, emails from or to it fail and the Outbox says why. **Use the stack's addresses again** goes back to `SenderEmail` and `DemoInbox`. Every change is in the audit log; a demo reset keeps the settings.

**One inbox per person.** Under "Who receives each person's email", give any staff member (for example the stand-in, Marcus Lee) or the warehouse its own inbox; several people may share one. Blank means the receiving inbox. Click **Send verification email** for each new inbox and then the link SES sends to it.

Addresses verified from that page are SES identities outside the stack. Do not later put one of them in the stack's `SenderEmail` or `DemoInbox`: CloudFormation would fail because the identity already exists (delete it in the SES console first).

## Spectra's data on AWS

Spectra's documents never go to GitHub (the repository is public). They reach the server through the private data-pack bucket:

1. On a team laptop that has the pack (`data/Sample data` and `data/spectra`), signed in with `aws configure`:

   ```bash
   aws cloudformation describe-stacks --region ap-southeast-1 --stack-name orderflow --query "Stacks[0].Outputs[?OutputKey=='DataPackBucketName'].OutputValue" --output text
   npm run pack:upload -- <that bucket name>
   ```

   [scripts/spectra/upload-pack.ts](../scripts/spectra/upload-pack.ts) mirrors the two folders to `pack/` in the bucket (the Inbox and the fabricated PDFs are rebuilt by the seed, so they are left out).
2. On the server, reload the demo (this empties the database):

   ```bash
   aws ssm send-command --region ap-southeast-1 --instance-ids <InstanceId> --document-name AWS-RunShellScript      --parameters 'commands=["/usr/local/bin/orderflow-reset-demo"]'
   ```

   [infra/ec2/reset-demo.sh](../infra/ec2/reset-demo.sh) downloads the pack ([load-data-pack.sh](../infra/ec2/load-data-pack.sh)), seeds and restarts. The top bar then says "Demo workspace (some values assumed)". A new server loads the pack on first boot by itself; with an empty bucket it starts on the synthetic demo.

To go back to the synthetic demo on AWS, empty the bucket's `pack/` folder and run `orderflow-reset-demo` again.

## Updating the app

After you push to the branch the server uses:

```bash
aws ssm send-command --region ap-southeast-1 --instance-ids <InstanceId> --document-name AWS-RunShellScript \
  --parameters 'commands=["/usr/local/bin/orderflow-update"]'
```

`orderflow-update` ([infra/ec2/update.sh](../infra/ec2/update.sh)) fetches the code, installs, applies new database migrations, builds and restarts. It never reloads the demo data. With continuous deployment switched on (below), a push to `main` does all of this for you.

**The team stack's server image is pinned.** The template's default `AmiId` is "the latest Amazon Linux 2023", which CloudFormation looks up again on every update: whenever AWS has released a newer image, any stack update replaces the server. Since 8 Dec 2026 the team stack uses `AmiId=/orderflow/app-ami` instead, a Parameter Store entry (created by hand, outside the template) that holds the image the server already runs, so ordinary updates only stop and start the same server. To patch the operating system on purpose, put a newer image id in `/orderflow/app-ami` (or deploy with `AmiId=/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64`): that replaces the server. A replacement keeps the Elastic IP, the RDS records, the demo clock and the S3 files, and runs setup from `RepoBranch` (`main`); it loses what lives only on the server's disk: the Mock Navision export files and the presentation workspace (`infra/ec2/setup-presentation.sh`, reinstall it afterwards). Always preview with `--no-execute-changeset` and check `Replacement` for `AppInstance` and `Database`.

## Continuous integration and deployment

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every push and pull request: typecheck, lint, the Vitest suite, the golden test, the Playwright end-to-end tests, and `cfn-lint` on the templates. It needs no setup.

Deployment from GitHub is switched off until you set it up, once:

1. Create the deploy role: GitHub signs in to AWS with a short-lived token, so no AWS keys are stored in GitHub.
   ```bash
   aws cloudformation deploy --region ap-southeast-1 --stack-name orderflow-github-deploy \
     --template-file infra/github-deploy-role.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides GitHubRepository=AlvinChang94/ECP-26S2 AppStackName=orderflow
   ```
   (Add `CreateOidcProvider=false` if the account already trusts GitHub's token provider.)
2. In the GitHub repository, Settings, Environments: create an environment called `aws`.
3. Settings, Secrets and variables, Actions:
   - secret `AWS_DEPLOY_ROLE_ARN` = the `DeployRoleArn` output of step 1;
   - variables `DEPLOY_ENABLED=true`, `AWS_REGION`, `STACK_NAME=orderflow`, `ALLOWED_CIDR`, `SENDER_EMAIL`, `DEMO_INBOX`.

From then on, a push to `main` that passes every check updates the stack and the app.

## Saving money

- **Between demos**, stop the server and the database (their data is kept):
  ```bash
  aws ec2 stop-instances --region ap-southeast-1 --instance-ids <InstanceId>
  aws rds stop-db-instance --region ap-southeast-1 --db-instance-identifier <database id, from the RDS console>
  ```
  Start them again with `start-instances` and `start-db-instance`. AWS starts a stopped database again by itself after 7 days. The Elastic IP keeps the same address. Storage and backups are still charged while stopped.
- **When the project is over**, delete the stack: `aws cloudformation delete-stack --region ap-southeast-1 --stack-name orderflow`. Two things are kept on purpose and must be deleted by hand: the S3 bucket (empty it first) and the database's final snapshot (RDS console, Snapshots).

## When something goes wrong

| You see | Why | Do this |
|---|---|---|
| The stack fails on `AppInstance` ("did not receive the required number of signals") | The first-boot setup failed | Open a Session Manager shell and read `/var/log/orderflow-setup.log`. The stack rolls back; fix the cause and deploy again. |
| `git clone` failed in the setup log | The repository is private, or the branch does not exist | Make it public, or point `RepoUrl`/`RepoBranch` at a public copy. |
| Outbox says "SES could not send it: MessageRejected" | An address is not verified, or the account is in the SES sandbox | Click the verification emails; keep `DemoInbox` as the test recipient. |
| The app does not open | Your IP changed, or the server is stopped | Check `curl https://checkip.amazonaws.com`, then deploy again with the new `AllowedCidr`. |
| Prisma says it cannot open a TLS connection | The RDS certificate bundle is missing | Check that `/etc/orderflow/rds-global-bundle.pem` exists; rerun the download line from `infra/ec2/setup.sh`. |
| Every page gives a 500 error; `journalctl -u orderflow` says "pool failed to retrieve a connection from pool" | The app has an old database password. Secrets Manager rotates the RDS password every 7 days | Servers set up from 9 Dec 2026 refresh it before every start and every 5 minutes. On an older server run `/usr/local/bin/orderflow-refresh-db --restart-if-changed` (or `bash /opt/orderflow/app/infra/ec2/refresh-db-credentials.sh` then `systemctl restart orderflow`). |
| `ExpiredToken` from the AWS CLI | Your sign-in expired | `aws sso login` or new keys, then repeat the command. |

## Security, in short

- No AWS keys anywhere in the project. The server uses its IAM role; GitHub uses a short-lived role; the database password, the approval-link secret and the jobs secret live in Secrets Manager and are written only to the server's `.env` (readable by the app's own user).
- The database is in private subnets with no internet route, accepts only the app server, and only over TLS.
- Both buckets block all public access and refuse unencrypted connections. The server may read the data-pack bucket but not change it; Spectra's files on the server are readable by the app's user only.
- The persona picker is **not** a login. Keep `AllowedCidr` to your own address. Amazon Cognito sign-in is the planned replacement ([AWS_MAPPING.md](AWS_MAPPING.md)).
