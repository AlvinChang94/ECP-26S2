// What: runDueJobs(now): does everything that is due at a given time (reminders, escalations, due-date alerts).
// Who calls it: the SQS worker on EventBridge ticks, manual checks and offline fixture tools.
// To extend: add a handler for a new ScheduledJob type to JOB_HANDLERS, or a new sweep to SWEEPS. In AWS, EventBridge Scheduler calls this.
import { SYSTEM_ACTOR } from "@/domain/audit";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { shipDateAlertSweep } from "./orderDashboard";
import { latePayerDraftSweep, vendorPaymentReminderSweep } from "./payments";
import { documentDueAlertSweep } from "./shipments";
import { sprEscalationJob, sprLapseCheckJob, sprReminderJob, whileWaiting } from "./spr";

type JobHandler = typeof sprReminderJob;

/** Looks for things that have become due (for example a document due date) and returns one line per action taken. */
export type Sweep = (deps: Deps, now: Date) => Promise<string[]>;

/** Each SPR job keeps the deadline planned at submission or appeal. */
const JOB_HANDLERS: Record<string, JobHandler> = {
  spr_reminder: sprReminderJob,
  spr_escalation: sprEscalationJob,
  spr_lapse_check: sprLapseCheckJob,
};

/** Checks that run on every call. Each must be safe to repeat: the Outbox dedupe key stops double sending. */
const SWEEPS: Sweep[] = [vendorPaymentReminderSweep, latePayerDraftSweep, documentDueAlertSweep, shipDateAlertSweep];

export type JobsSummary = { ranAt: Date; lines: string[] };

export async function runDueJobs(deps: Deps, now: Date = deps.clock.now()): Promise<JobsSummary> {
  const lines: string[] = [];

  const due = await deps.db.scheduledJob.findMany({
    where: { dueAt: { lte: now }, OR: [{ status: "pending" }, { status: "running", ranAt: { lt: new Date(now.getTime() - 300000) } }] },
    orderBy: [{ dueAt: "asc" }, { createdAt: "asc" }],
  });
  for (const job of due) {
    const handler = JOB_HANDLERS[job.type];
    if (!handler || job.entityType !== "spr") {
      lines.push(`Left job ${job.id} alone: no handler for type "${job.type}".`);
      continue;
    }
    // Claim and finish in one transaction with the token, routing and Outbox.
    // A crash leaves the original job due. Also reclaim abandoned legacy leases.
    const result = await whileWaiting(deps, job.entityId, async tx => {
      const claim = await tx.db.scheduledJob.updateMany({
        where: { id: job.id, status: job.status, ranAt: job.ranAt, dueAt: job.dueAt },
        data: { status: "done", ranAt: now },
      });
      if (claim.count) return handler(tx, job);
    });
    if (result) lines.push(result);
  }

  for (const sweep of SWEEPS) lines.push(...(await sweep(deps, now)));

  if (lines.length > 0) {
    await recordAudit(deps, {
      actor: SYSTEM_ACTOR,
      action: "jobs_run",
      entityType: "system",
      entityId: "jobs",
      summary: `Due jobs ran: ${lines.length} action${lines.length === 1 ? "" : "s"}.`,
      newValue: lines.join("\n"),
    });
  }
  return { ranAt: now, lines };
}
