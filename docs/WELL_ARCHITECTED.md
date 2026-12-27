# Week 16 AWS Well-Architected review

Singapore · Preproduction · AWS Well-Architected Framework · Milestone 1 · Week 16 evidence baseline

Assessed **25 of 57** questions across six pillars. AWS reported **15 high** and **9 medium** risks. AWS flagged no risk for 1 of the answers. The other 32 questions remain unanswered.

This is a partial self-assessment of the [rehearsed environment](WEEK16.md). An unanswered question is still open. The owners and deadlines below are proposed follow-up work. The [review tool](https://aws.amazon.com/well-architected-tool/faqs/) identifies risks. This review is not a certification.

Use the [runbook](AWS_DEPLOY.md) to reproduce the private snapshot. Keep later reviews separate from this baseline.

## Operational excellence

4 of 11 reviewed.

| AWS risk | Evidence | Follow-up |
| --- | --- | --- |
| High | [`observability`](../docs/AWS_POC_PLAN.md) · The assessment defines latency, correction and cost measures. Controller logs show both transitions. | **Operations · W17** Add correlated request, worker and dependency metrics with redaction. |
| High | [`ready-to-support`](../docs/AWS_DEPLOY.md) · The operator runbook covers start, health and stop. Plans refuse destructive infrastructure changes. | **Operations · W17** Have a second operator follow the runbook and investigate a failed job. |
| Medium | [`dev-integ`](../.github/workflows/ci.yml) · Git, type checking, lint, automated tests, CloudFormation and SSM support local testing and an isolated AWS rehearsal. | **Release · W17** Prove a protected deployment from a reviewed revision and document patch ownership. |
| Medium | [`mit-deploy-risks`](../infra/publish.py) · The release procedure retains the prior build and checks service readiness. A second installation passed on EC2. | **Release · W17** Rehearse a failed installation and a schema-compatible rollback. |

## Security

6 of 11 reviewed.

| AWS risk | Evidence | Follow-up |
| --- | --- | --- |
| High | [`application-security`](../infra/publish.py) · The release tool installs a pinned archive. Automated access tests ran locally. | **Release · W18** Require security tests in the protected deployment workflow and review its permissions. |
| High | [`identities`](../infra/identity.yaml) · Invite-only Cognito requires authenticator MFA. Group and subject checks distinguish seven staff across six roles. | **Security · W17** Review stale credentials and demonstrate staff offboarding. |
| High | [`permissions`](../src/services/identity.ts) · Server policies bind actions to staff role, subject and assigned record. Cross-role document denials passed. | **Security · W17** Separate release and runtime privileges and reassess the CI role. |
| High | [`protect-data-rest`](../infra/orderflow.yaml) · Encrypted EBS and RDS protect local and relational data. Versioned private S3 buckets block public access. | **Security · W17** Test access to archived versions under the narrower runtime role. |
| High | [`protect-data-transit`](../infra/orderflow.yaml) · The private tunnel protects the browser session to the host. MySQL requires TLS and S3 policies reject insecure transport. | **Security · W18** Verify a trusted HTTPS origin and mobile redirects before external access. |
| Medium | [`network-protection`](../infra/orderflow.yaml) · Security groups restrict database ingress to the app. The assessment uses Session Manager for private access. | **Security · W17** Review outbound access and verify traffic diagnostics. |

## Reliability

5 of 13 reviewed.

| AWS risk | Evidence | Follow-up |
| --- | --- | --- |
| High | [`backing-up-data`](../infra/orderflow.yaml) · Private encrypted RDS has one day of automatic backups. Both S3 buckets have versioning. | **Data · W17** Restore an isolated snapshot, check referenced PDF versions and time the recovery. |
| High | [`manage-service-limits`](../src/services/processing.ts) · A zero daily Bedrock token quota prevented live inference. Local extraction and human review remain available. | **Platform · W17** Add an automated quota preflight and record headroom before enabling AI. |
| High | [`mitigate-interaction-failure`](../src/services/worker.ts) · PDF review survives model throttling. Reader leases limit repeated attempts and uncertain sends require review. | **Backend · W17** Rehearse queue outages and measure the time to clear a backlog. |
| High | [`withstand-component-failures`](../infra/db-sync.yaml) · EC2 host recovery and database power synchronization cover specific failures. One host and Single-AZ MySQL remain single points of failure. | **Platform · W18** Define an outage target and test failure detection and recovery across the full path. |
| None | [`prevent-interaction-failure`](../src/services/worker.ts) · Committed work, SQS signals and idempotency keys decouple processing. Replaying an arrival left the received quantity unchanged. | **Backend · W17** Exercise duplicate and delayed signals during worker interruption. |

## Performance efficiency

2 of 5 reviewed.

| AWS risk | Evidence | Follow-up |
| --- | --- | --- |
| High | [`data-management`](../src/adapters/navision/storedGateway.ts) · RDS stores transactional state and S3 stores PDFs. Batched reads and a cached reference snapshot reduce repeated queries. | **Backend · W18** Measure query counts and tail latency on larger synthetic data. |
| Medium | [`performing-architecture`](../docs/AWS_POC_PLAN.md) · The plan weighs managed services, cost and availability against short Singapore assessments using AWS guidance. | **Platform · W18** Benchmark the constrained host with an agreed workload. |

## Cost optimization

4 of 11 reviewed.

| AWS risk | Evidence | Follow-up |
| --- | --- | --- |
| High | [`govern-usage`](../docs/AWS_POC_PLAN.md) · The monthly target is $25 in credits. Free Plan checks, a $30 budget and a timed stop protect rehearsals. | **Platform · W17** Compare actual and forecast spend with the target after each rehearsal. |
| High | [`manage-demand-resources`](../src/services/worker.ts) · SQS buffers document signals and one worker consumes a bounded batch. | **Backend · W18** Measure queue age during bursts and after overnight stops. |
| High | [`monitor-usage`](../infra/orderflow.yaml) · AWS Budgets has thresholds for 80% actual and 100% forecast use. | **Platform · W18** Confirm notification delivery and allocate usage to subsystems. |
| Medium | [`type-size-number-resources`](../docs/AWS_POC_PLAN.md) · The operating-hours model compares scheduled and continuous operation. Web and worker share one EC2 host. | **Platform · W18** Measure memory pressure with concurrent PDF reviews before changing capacity. |

## Sustainability

4 of 6 reviewed.

| AWS risk | Evidence | Follow-up |
| --- | --- | --- |
| Medium | [`sus_data`](../infra/orderflow.yaml) · S3 serves shared evidence. Lifecycle rules expire older unpinned versions in specific prefixes and preserve assessment references. | **Data · W19** Inventory unreferenced versions and agree a deletion period before removal. |
| Medium | [`sus_hardware`](../infra/work.yaml) · Managed RDS, S3, SQS and Cognito handle storage, buffering and identity. | **Platform · W19** Compare utilization with operating hours and document further reductions. |
| Medium | [`sus_software`](../src/services/processing.ts) · Asynchronous reading bounds OCR work. Batched data access avoids repeated reads per order. | **Backend · W18** Compare CPU time and query counts per document across releases. |
| Medium | [`sus_user`](../infra/db-sync.yaml) · SQS buffers processing while timed sessions and reconciliation stop idle compute. | **Operations · W18** Record idle hours, including automatic RDS restarts. |
