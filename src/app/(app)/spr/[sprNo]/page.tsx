// What: the page of one SPR: its facts, who must decide, the reminder schedule, the evidence, messages and history.
// Who calls it: links from the SPR list, the Outbox and order pages.

import Link from "next/link";
import { notFound } from "next/navigation";
import { readMessages } from "@/app/_lib/forms";
import { canReadSpr } from "@/domain/access";
import { requireArea } from "@/app/_lib/session";
import { MessageBody } from "@/components/MessageBody";
import { Notices } from "@/components/Notices";
import { PageHeader } from "@/components/PageHeader";
import { SprEvidencePanel, SprFacts, SprStatusBadge } from "@/components/spr/SprFacts";
import { Timeline } from "@/components/Timeline";
import { canAppeal } from "@/domain/spr/stateMachine";
import { formatDateTime, hoursBetween } from "@/domain/time";
import { listEntityTimeline } from "@/services/audit";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { listOutbox, notificationLabel } from "@/services/outbox";
import { purchaseForReview } from "@/services/purchasing";
import { getSpr, listSprJobs, openLinkUntil, parseEvidence } from "@/services/spr";
import { reviewPurchaseAction, appealSprAction, resendLinkAction, submitSprAction, updateSprDraftAction } from "../actions";

const JOB_LABELS: Record<string, string> = {
  spr_reminder: "Reminder",
  spr_escalation: "Hand over to the stand-in",
  spr_lapse_check: "Tell the requester if every link has expired",
};
const JOB_STATUS: Record<string, { label: string; badge: string }> = {
  pending: { label: "Scheduled", badge: "badge-info" },
  done: { label: "Sent", badge: "badge-ok" },
  cancelled: { label: "Cancelled by the decision", badge: "badge-neutral" },
};

export default async function SprPage(props: PageProps<"/spr/[sprNo]">) {
  const { sprNo } = await props.params;
  const searchParams = await props.searchParams;
  const member = await requireArea("spr");
  const deps = await getDeps();

  let spr;
  try {
    spr = await getSpr(deps, sprNo);
    if (!canReadSpr(member, spr)) notFound();
  } catch (error) {
    if (error instanceof UserError) notFound();
    throw error;
  }
  const jobs = await listSprJobs(deps, sprNo);
  const linkOpenUntil = spr.status === "Submitted" ? await openLinkUntil(deps, sprNo) : null;
  const messages = await listOutbox(deps, { entityType: "spr", entityId: sprNo, recipient: member });
  const timeline = await listEntityTimeline(deps, "spr", sprNo);
  const now = deps.clock.now();
  const vendorOrder = spr.status === "Approved" && member.role === "purchase"
    ? await purchaseForReview(deps, sprNo) : null;
  const isProductManager = member.role === "product_manager";

  return (
    <>
      <PageHeader title={`${sprNo}: ${spr.quantity} x ${spr.partNo}`} subtitle={`Raised by ${spr.requestedBy}${spr.sourceOrderNo ? ` for customer order ${spr.sourceOrderNo}` : ""}`}>
        <SprStatusBadge status={spr.status} />
        <Link className="btn btn-secondary" href="/spr">
          Back to SPRs
        </Link>
      </PageHeader>
      <Notices messages={readMessages(searchParams)} />

      <div className="grid-2">
        <div>
          <div className="card card-tight">
            <div className="card-title">Request</div>
            <SprFacts timeZone={deps.config.timeZone} spr={spr} />
            {spr.status === "Draft" && isProductManager ? (
              // A draft can still change; once submitted, the approver decides on exactly what was sent.
              <details style={{ padding: "0 16px" }} data-testid="edit-draft">
                <summary>Edit the draft</summary>
                <form action={updateSprDraftAction} className="stack" style={{ marginTop: 8 }}>
                  <input type="hidden" name="sprNo" value={sprNo} />
                  <div className="field">
                    <label htmlFor="partNo">Part number (vendor and price are filled from Navision again)</label>
                    <input id="partNo" name="partNo" type="text" defaultValue={spr.partNo} required />
                  </div>
                  <div className="field">
                    <label htmlFor="quantity">Quantity</label>
                    <input id="quantity" name="quantity" type="number" min={1} defaultValue={spr.quantity} required style={{ width: 140 }} />
                  </div>
                  <div className="field">
                    <label htmlFor="reason">Reason</label>
                    <textarea id="reason" name="reason" defaultValue={spr.reason} required />
                  </div>
                  <div>
                    <button className="btn btn-secondary btn-small" type="submit">
                      Save the draft
                    </button>
                  </div>
                </form>
              </details>
            ) : null}
            {spr.status === "Draft" ? (
              <div style={{ padding: 16 }}>
                <form action={submitSprAction}>
                  <input type="hidden" name="sprNo" value={sprNo} />
                  <button className="btn" type="submit" disabled={!isProductManager}>
                    Submit for approval
                  </button>
                </form>
              </div>
            ) : null}
          </div>

          <div className="card">
            <h2>Decision</h2>
            {spr.status === "Draft" ? <p className="muted">Not submitted yet.</p> : null}
            {spr.status === "Submitted" && spr.submittedAt ? (
              <div className="stack">
                <p>
                  Waiting for <strong data-testid="spr-assignee">{spr.assignedTo}</strong> since {formatDateTime(spr.submittedAt, deps.config.timeZone)} (
                  {Math.floor(hoursBetween(spr.submittedAt, now))} hours).
                </p>
                {spr.routingNote ? <div className="notice notice-info">{spr.routingNote}</div> : null}
                {linkOpenUntil ? (
                  <p className="muted small">The newest approval link works until {formatDateTime(linkOpenUntil, deps.config.timeZone)}.</p>
                ) : (
                  <div className="notice notice-error" role="alert" data-testid="links-expired">
                    Every approval link has expired with no decision.
                  </div>
                )}
                <form action={resendLinkAction}>
                  <input type="hidden" name="sprNo" value={sprNo} />
                  <button className="btn btn-secondary btn-small" type="submit" disabled={!isProductManager}>
                    Send a new approval link
                  </button>
                </form>
              </div>
            ) : null}
            {spr.decidedAt ? (
              <div className="stack">
                <p>
                  <strong>{spr.status}</strong> by {spr.decidedBy} on {formatDateTime(spr.decidedAt, deps.config.timeZone)}
                  {spr.submittedAt ? `, ${Math.round(hoursBetween(spr.submittedAt, spr.decidedAt))} hours after submission` : ""}.
                </p>
                <p>Remarks: {spr.decisionRemarks ?? "(none)"}</p>
                {/* One appeal per SPR (DECISIONS 71): after the first rejection the product manager may send it back once, with another reason. */}
                {canAppeal(spr) ? (
                  <form action={appealSprAction} className="stack" data-testid="appeal-form">
                    <input type="hidden" name="sprNo" value={sprNo} />
                    <div className="field">
                      <label htmlFor="appealReason">Appeal with another reason (once only; a second rejection closes the case)</label>
                      <textarea id="appealReason" name="appealReason" required minLength={3} disabled={!isProductManager} />
                    </div>
                    <div>
                      <button className="btn btn-secondary btn-small" type="submit" disabled={!isProductManager}>
                        Appeal
                      </button>
                    </div>
                  </form>
                ) : null}
                {spr.status === "Rejected" && spr.appealedAt ? (
                  <div className="notice notice-info" data-testid="spr-case-closed">
                    The appeal was rejected too, so this case is closed. Raise a new SPR if the stock is still needed.
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {vendorOrder && (
            <section className="card">
              <h2>Vendor PO {vendorOrder.poNumber}</h2>
              <p>{spr.vendorName} · {spr.partNo} · {spr.currency} {spr.unitPrice} each</p>
              <p>Revision {vendorOrder.revision} · {vendorOrder.status}. Release updates receipts and Finance. Nothing is sent to the vendor.</p>
              {vendorOrder.status === "released" && (
                <p data-testid="purchase-receipts">{vendorOrder.received} of {vendorOrder.quantity} units received · {vendorOrder.remaining} remaining</p>
              )}
              {vendorOrder.status !== "cancelled" && <form action={reviewPurchaseAction} className="stack">
                <input type="hidden" name="sprNo" value={sprNo} />
                <input type="hidden" name="revision" value={vendorOrder.revision} />
                <label>Units (up to {spr.quantity} approved)
                  <input type="number" name="quantity" min={Math.max(1, vendorOrder.received)} max={spr.quantity} defaultValue={vendorOrder.quantity} required />
                </label>
                <label>Shipping documents due
                  <input type="date" name="documentsDue" defaultValue={vendorOrder.documentsDue ?? ""} required />
                </label>
                <label>Vendor payment due
                  <input type="date" name="paymentDue" defaultValue={vendorOrder.paymentDueDate ?? ""} required />
                </label>
                {vendorOrder.received > 0 && vendorOrder.remaining > 0 && (
                  <p className="muted">Cancelling the balance keeps the received units payable and both saved deadlines unchanged. Give a reason below.</p>
                )}
                <label>Reason for a change or cancellation<input type="text" name="reason" maxLength={500} /></label>
                <div className="row">
                  <button className="btn" name="action" value="release">{vendorOrder.status === "draft" ? "Release to receiving" : "Save amendment"}</button>
                  {vendorOrder.received === 0 ? (
                    <button className="btn btn-danger" name="action" value="cancel" formNoValidate>Cancel purchase</button>
                  ) : vendorOrder.remaining > 0 && (
                    <button className="btn btn-danger" name="action" value="cancel_remaining" formNoValidate>
                      Cancel remaining {vendorOrder.remaining} {vendorOrder.remaining === 1 ? "unit" : "units"}
                    </button>
                  )}
                </div>
              </form>}
            </section>
          )}
          {jobs.length > 0 ? (
            <div className="card card-tight">
              <div className="card-title">Reminder schedule</div>
              <table className="table" data-testid="spr-jobs">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>What</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <td className="nowrap">{formatDateTime(job.dueAt, deps.config.timeZone)}</td>
                      <td>{JOB_LABELS[job.type] ?? job.type}</td>
                      <td>
                        <span className={`badge ${JOB_STATUS[job.status]?.badge ?? "badge-neutral"}`}>{JOB_STATUS[job.status]?.label ?? job.status}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>

        <div>
          <div className="card">
            <h2>Evidence shown to the approver</h2>
            <SprEvidencePanel timeZone={deps.config.timeZone} spr={spr} evidence={parseEvidence(spr)} />
          </div>

          <div className="card">
            <h2>Messages ({messages.length})</h2>
            {messages.length === 0 ? <p className="muted">No messages yet.</p> : null}
            {messages.map((message) => (
              <details key={message.id} style={{ marginBottom: 8 }}>
                <summary>
                  <span className="badge badge-info">{notificationLabel(message.type)}</span> to {message.toName}, {formatDateTime(message.createdAt, deps.config.timeZone)}
                </summary>
                <div className="card" style={{ marginTop: 8 }}>
                  <strong>{message.subject}</strong>
                  {/* Least privilege: an approval request carries the approver's signed link, so only the recipient reads the text. */}
                  {message.toName === member.name || message.toAddress === member.email ? (
                    <MessageBody text={message.body} />
                  ) : (
                    <p className="muted">Only {message.toName} can read this message.</p>
                  )}
                </div>
              </details>
            ))}
          </div>

          <div className="card">
            <h2>History</h2>
            <Timeline timeZone={deps.config.timeZone} entries={timeline} />
          </div>
        </div>
      </div>
    </>
  );
}
