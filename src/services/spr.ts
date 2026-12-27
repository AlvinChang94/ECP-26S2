import { sprSchedule } from "@/domain/operations";
// story 3: Create an SPR from a part number, send it for approval by a signed link, remind, hand over to the stand-in, record the decision, one appeal.
// called by the SPR pages and actions, the public approval page, runDueJobs (reminders), the seed and the KPI replay.
// To do: the rules (states, schedule, who decides) are in src/domain/spr. This file stores things and sends messages.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SprRow } from "@/adapters/db";
import { enqueue } from "@/adapters/notifier";
import { type Actor, SYSTEM_ACTOR } from "@/domain/audit";
import { sha256OfText } from "@/domain/hash";
import { formatMoney, parseQuantity, toMoney } from "@/domain/money";
import type { NavItem, NavVendor, StaffDirectory, StaffMember } from "@/domain/navision";
import { type OutgoingMessage, buildSprApprovalRequest, buildSprDecision, buildSprEscalation, buildSprLapsed, buildSprReminder, type SprMessageData } from "@/domain/notifications";
import { toCustomerPo } from "@/domain/po/types";
import { createApprovalToken, verifyApprovalToken } from "@/domain/spr/approvalLink";
import { chooseAssignee, nextSprStatus, planReminders, type ReminderStep, type SprStatus, validateAppealReason, validateSprDraft } from "@/domain/spr/stateMachine";
import { APPROVER_LEAVE_SETTING, APPROVER_AWAY_SETTING, validateLeavePeriod } from "@/domain/spr/leave";
import { type DemandLine, type SprSuggestion, suggestSprs } from "@/domain/spr/suggestions";
import { addHours, businessDate, formatDate, formatDateTime, hoursBetween } from "@/domain/time";
import { recordAudit } from "./audit";
import { nextReference } from "./counters";
import type { Deps } from "./deps";
import { loadDocument, loadDocuments } from "./documents";
import { requireThat, UserError } from "./errors";
import { loadOrderSupply } from "./fulfilment";

type SprStore = Pick<Deps["db"], "spr" | "approvalToken" | "scheduledJob" | "auditEvent" | "appSetting" | "outboxMessage">;
type SprWork = Pick<Deps, "clock" | "config" | "navision"> & {
  db: SprStore;
  notify: (message: OutgoingMessage) => Promise<void>;
};
type SprJob = { entityId: string; payloadJson: string };

/** Outbox rows are durable before any call to SES. The worker retries pending delivery. */
async function writeSpr<T>(deps: Deps, work: (tx: SprWork) => Promise<T>): Promise<T> {
  const { result, notices } = await deps.db.$transaction(async db => {
    const notices: number[] = [];
    const result = await work({ db, clock: deps.clock, config: deps.config, navision: deps.navision,
      async notify(message) {
        const notice = await enqueue(db, deps.clock, message);
        if (!notice.duplicate) notices.push(notice.id);
      },
    });
    return { result, notices };
  });
  for (const id of notices) await deps.notifier.deliver(id);
  return result;
}

/** Serialize resends and reminders with decisions. Acquire the SPR row before
 * touching jobs or tokens, just as decideSpr does, including on MySQL. */
export async function whileWaiting<T>(deps: Deps, sprNo: string, work: (tx: SprWork) => Promise<T>) {
  return writeSpr(deps, async tx => {
    await tx.db.spr.updateMany({ where: { sprNo, status: "Submitted" }, data: { status: "Submitted" } });
    return work(tx);
  });
}

// pre-fill from Navision

export type PartLookup = { item: NavItem; vendor: NavVendor | null; stockQty: number | null };

/** what Navision knows about a part number, Null when part isnt there*/
export async function lookupPart(deps: Pick<Deps, "navision">, partNo: string): Promise<PartLookup | null> {
  const item = await deps.navision.getItem(partNo.trim());
  if (!item) return null;
  return { item, vendor: await deps.navision.getVendor(item.vendorId), stockQty: item.stockQty };
}

//evidence shown to janet

const EvidenceSchema = z.object({
  capturedAt: z.string(),
  stockQty: z.number().nullable(),
  lastPurchasePrice: z.string(),
  currency: z.string(),
  demandQty: z.number(),
  openOrders: z.array(z.object({ orderRef: z.string(), customerName: z.string(), quantity: z.number() })),
  sourceOrder: z
    .object({
      orderNo: z.string(),
      poNumber: z.string().nullable(),
      customerName: z.string().nullable(),
      lines: z.array(z.object({ partNo: z.string().nullable(), quantity: z.string().nullable(), unitPrice: z.string().nullable() })),
    })
    .nullable(),
});
export type SprEvidence = z.infer<typeof EvidenceSchema>;

export function parseEvidence(spr: Pick<SprRow, "evidenceJson">): SprEvidence | null {
  if (!spr.evidenceJson) return null;
  const parsed = EvidenceSchema.safeParse(JSON.parse(spr.evidenceJson));
  return parsed.success ? parsed.data : null;
}

/** Every open order line that still needs units: Navision's own open orders + orders captured in OrderFlow. */
async function gatherDemand(deps: Pick<Deps, "db" | "navision">): Promise<DemandLine[]> {
  const demand: DemandLine[] = [];
  const orders = await deps.db.order.findMany({ where: { status: "open" }, orderBy: { orderNo: "asc" },
    select: { orderNo: true, poNumber: true, customerName: true, currentPoVersionId: true, piDocumentId: true, piIssuedAt: true, exportedAt: true } });
  const capturedPoNumbers = new Set(orders.map((order) => order.poNumber).filter((poNumber): poNumber is string => poNumber !== null));

  for (const open of await deps.navision.listOpenOrders()) {
    // Do not count an order twice when it appears in a later reference snapshot.
    if (capturedPoNumbers.has(open.poNumber)) continue;
    for (const line of open.lines) {
      demand.push({ partNo: line.itemNo, quantity: line.quantity - line.shippedQty, orderRef: open.orderNo, customerName: open.customerName });
    }
  }

  if (orders.length) {
    const { versions, fulfilment } = await loadOrderSupply(deps, orders);
    const drafts = versions.filter(v => v.kind !== "cancellation" && v.status === "draft" && !fulfilment.has(v.orderNo));
    const documents = await loadDocuments(deps, drafts.map(v => v.documentId));
    const byVersion = new Map(drafts.map(v => [v.id, documents.get(v.documentId)]));
    const items = new Map<string, NavItem | null>();
    for (const order of orders) {
      const customerName = order.customerName ?? "customer not read";
      const approved = fulfilment.get(order.orderNo);
      if (approved) {
        for (const line of approved.lines) demand.push({ partNo: line.itemNo, quantity: line.remaining, orderRef: order.orderNo, customerName });
        continue;
      }
      const draft = order.currentPoVersionId && byVersion.get(order.currentPoVersionId);
      if (!draft) continue;
      for (const line of toCustomerPo(draft.values).lines) {
        const quantity = parseQuantity(line.quantity);
        if (line.removed || !line.partNo || quantity === null) continue;
        if (!items.has(line.partNo)) items.set(line.partNo, await deps.navision.getItem(line.partNo));
        const item = items.get(line.partNo);
        if (item) demand.push({ partNo: item.itemNo, quantity, orderRef: order.orderNo, customerName });
      }
    }
  }
  return demand.filter((line) => line.quantity > 0);
}

/** The list for "Suggested SPRs": parts where open orders need more than the stock on hand. */
export async function listSuggestedSprs(deps: Pick<Deps, "db" | "navision">): Promise<SprSuggestion[]> {
  const demand = await gatherDemand(deps);
  const stock: Record<string, number> = {};
  for (const partNo of new Set(demand.map((line) => line.partNo))) {
    const quantity = await deps.navision.getStock(partNo);
    if (quantity !== null) stock[partNo] = quantity;
  }
  const sprs = await deps.db.spr.findMany({ where: { status: { not: "Rejected" } },
    select: { sprNo: true, partNo: true, quantity: true, status: true } });
  return suggestSprs(demand, stock, sprs);
}

async function buildEvidence(deps: Pick<Deps, "db" | "navision" | "clock">, spr: SprRow): Promise<SprEvidence> {
  const part = await deps.navision.getItem(spr.partNo);
  const demand = (await gatherDemand(deps)).filter((line) => line.partNo === spr.partNo);
  let sourceOrder: SprEvidence["sourceOrder"] = null;
  if (spr.sourceOrderNo) {
    const order = await deps.db.order.findUnique({ where: { orderNo: spr.sourceOrderNo } });
    const version = order?.currentPoVersionId ? await deps.db.poVersion.findUnique({ where: { id: order.currentPoVersionId } }) : null;
    if (order && version) {
      const po = toCustomerPo((await loadDocument(deps, version.documentId)).values);
      sourceOrder = {
        orderNo: order.orderNo,
        poNumber: order.poNumber,
        customerName: order.customerName,
        lines: po.lines.filter((line) => !line.removed).map((line) => ({ partNo: line.partNo, quantity: line.quantity, unitPrice: line.unitPrice })),
      };
    }
  }
  return {
    capturedAt: deps.clock.now().toISOString(),
    stockQty: part ? part.stockQty : null,
    lastPurchasePrice: part?.purchasePrice ?? spr.unitPrice,
    currency: spr.currency,
    demandQty: demand.reduce((sum, line) => sum + line.quantity, 0),
    openOrders: demand.map((line) => ({ orderRef: line.orderRef, customerName: line.customerName, quantity: line.quantity })),
    sourceOrder,
  };
}

// ------------------------------------------------------------------------------------- create and submit

function requireProductManager(actor: Actor): void {
  if (actor.role !== "product_manager" && actor.role !== "system") {
    throw new UserError("Only a product manager can raise or submit an SPR.");
  }
}

export async function getSpr(deps: { db: Pick<SprStore, "spr"> }, sprNo: string): Promise<SprRow> {
  const spr = await deps.db.spr.findUnique({ where: { sprNo } });
  if (!spr) throw new UserError(`${sprNo} does not exist.`);
  return spr;
}

export async function listSprs(deps: Pick<Deps, "db">): Promise<SprRow[]> {
  return deps.db.spr.findMany({ orderBy: { createdAt: "desc" } });
}

export type CreateSprInput = { partNo: string; quantity: number | null; reason: string; sourceOrderNo?: string | null };

/**
 * Creates a Draft SPR. Vendor and price come from Navision by part number; quantity and reason are what the
 * product manager typed. Nothing else is guessed, and a part that is not in Navision is refused.
 */
export async function createSpr(deps: Pick<Deps, "db" | "clock" | "navision" | "config">, actor: Actor, input: CreateSprInput): Promise<string> {
  requireProductManager(actor);
  const problem = validateSprDraft(input);
  if (problem) throw new UserError(problem);
  const part = await lookupPart(deps, input.partNo);
  requireThat(part, `Part ${input.partNo.trim()} is not in Navision, so vendor and price cannot be filled in. Check the part number.`);
  const unitPrice = part.item.purchasePrice;
  requireThat(unitPrice, `Navision has no purchase price for ${part.item.itemNo}, so the SPR cannot be filled in. Add the price in Navision first.`);

  return deps.db.$transaction(async db => {
    const sprNo = await nextReference({ db }, "spr");
    await db.spr.create({
      data: {
        sprNo,
        status: "Draft",
        partNo: part.item.itemNo,
        description: part.item.description,
        vendorId: part.item.vendorId,
        vendorName: part.vendor?.name ?? part.item.vendorId,
        unitPrice,
        currency: part.item.currency,
        quantity: input.quantity as number,
        reason: input.reason.trim(),
        // Sell price and margin are optional extras; they are only kept when the feature flag is on.
        sellPrice: deps.config.showMargin ? part.item.price : null,
        sourceOrderNo: input.sourceOrderNo || null,
        requesterId: actor.id ?? null,
        requestedBy: actor.name,
        createdAt: deps.clock.now(),
      },
    });
    await recordAudit({ db, clock: deps.clock }, {
      actor,
      action: "spr_created",
      entityType: "spr",
      entityId: sprNo,
      orderNo: input.sourceOrderNo || null,
      summary: `${actor.name} raised ${sprNo}: ${input.quantity} x ${part.item.itemNo} from ${part.vendor?.name ?? part.item.vendorId} at ${part.item.currency} ${part.item.purchasePrice} (vendor and price filled from Navision).`,
    });
    return sprNo;
  });
}

/**
 * A product manager changes a Draft SPR before submitting it: part number, quantity and reason. A new part number is looked
 * up again, so vendor and price always come from Navision. Each changed value is an audit event with the old and new value.
 * Once submitted, an SPR can no longer be edited (the approver decides on what was sent).
 */
export async function updateSprDraft(deps: Pick<Deps, "db" | "clock" | "navision" | "config">, actor: Actor, sprNo: string, input: CreateSprInput): Promise<number> {
  requireProductManager(actor);
  const draft = await getSpr(deps, sprNo);
  if (actor.id) requireThat(draft.requesterId === actor.id, "Only the requester may change this SPR.");
  requireThat(draft.status === "Draft", `${sprNo} is ${draft.status}; only a Draft SPR can be edited.`);
  const problem = validateSprDraft(input);
  if (problem) throw new UserError(problem);
  const part = await lookupPart(deps, input.partNo);
  requireThat(part, `Part ${input.partNo.trim()} is not in Navision, so vendor and price cannot be filled in. Check the part number.`);
  const unitPrice = part.item.purchasePrice;
  requireThat(unitPrice, `Navision has no purchase price for ${part.item.itemNo}, so the SPR cannot be filled in. Add the price in Navision first.`);

  const after = {
    partNo: part.item.itemNo,
    description: part.item.description,
    vendorId: part.item.vendorId,
    vendorName: part.vendor?.name ?? part.item.vendorId,
    unitPrice,
    currency: part.item.currency,
    quantity: input.quantity as number,
    reason: input.reason.trim(),
    sellPrice: deps.config.showMargin ? part.item.price : null,
  };
  // Only what a person typed is listed in the audit log; vendor and price follow the part number.
  const typed: { field: "partNo" | "quantity" | "reason"; before: string; after: string }[] = [
    { field: "partNo", before: draft.partNo, after: after.partNo },
    { field: "quantity", before: String(draft.quantity), after: String(after.quantity) },
    { field: "reason", before: draft.reason, after: after.reason },
  ];
  const changes = typed.filter((change) => change.before !== change.after);
  if (changes.length === 0) return 0;

  return deps.db.$transaction(async db => {
    const changed = await db.spr.updateMany({
      where: { sprNo, status: "Draft", partNo: draft.partNo, quantity: draft.quantity, reason: draft.reason },
      data: after,
    });
    requireThat(changed.count === 1, "This draft changed. Refresh it before editing.");
    for (const change of changes) {
      await recordAudit({ db, clock: deps.clock }, {
        actor,
        action: "spr_draft_edited",
        entityType: "spr",
        entityId: sprNo,
        orderNo: draft.sourceOrderNo,
        field: change.field,
        oldValue: change.before,
        newValue: change.after,
        summary:
          `${actor.name} changed the ${change.field === "partNo" ? "part number" : change.field} of draft ${sprNo} from "${change.before}" to "${change.after}"` +
          (change.field === "partNo" ? `; vendor ${after.vendorName} and price ${after.currency} ${after.unitPrice} were filled from Navision.` : "."),
      });
    }
    return changes.length;
  });
}

function staffByName(directory: StaffDirectory, name: string | null): StaffMember | null {
  return directory.staff.find((member) => member.name === name) ?? null;
}

/** Creates a fresh single-use link for one recipient and stores only its hash. */
async function issueApprovalLink(deps: SprWork, sprNo: string, recipient: StaffMember): Promise<{ url: string; expiresAt: Date }> {
  const now = deps.clock.now();
  const expiresAt = addHours(now, deps.config.approvalLinkTtlHours);
  const token = createApprovalToken({ sprNo, recipient: recipient.name, expiresAt: expiresAt.toISOString(), nonce: randomUUID() }, deps.config.approvalLinkSecret);
  await deps.db.approvalToken.create({ data: { sprNo, recipientId: recipient.id, recipient: recipient.name, tokenHash: sha256OfText(token), issuedAt: now, expiresAt } });
  return { url: `${deps.config.appBaseUrl}/approve/${token}`, expiresAt };
}

async function messageData(deps: SprWork, spr: SprRow, recipient: StaffMember): Promise<SprMessageData> {
  const link = await issueApprovalLink(deps, spr.sprNo, recipient);
  const evidence = parseEvidence(spr);
  return {
    sprNo: spr.sprNo,
    partNo: spr.partNo,
    description: spr.description,
    vendorName: spr.vendorName,
    quantity: spr.quantity,
    unitPrice: spr.unitPrice,
    currency: spr.currency,
    totalAmount: formatMoney(toMoney(spr.unitPrice).times(spr.quantity)),
    reason: spr.reason,
    requestedBy: spr.requestedBy,
    stockQty: evidence?.stockQty ?? null,
    approvalUrl: link.url,
    linkExpiresAt: link.expiresAt,
    timeZone: deps.config.timeZone,
    appeal: spr.appealedAt && spr.appealReason ? { rejectedBy: spr.firstRejectedBy ?? "The approver", remarks: spr.firstRejectionRemarks, reason: spr.appealReason } : null,
  };
}

/** Both a new submission and the single permitted appeal start an approval round. */
async function startRound(deps: Deps, actor: Actor, sprNo: string, appeal?: string): Promise<void> {
  requireProductManager(actor);
  const original = await getSpr(deps, sprNo);
  if (actor.id) requireThat(original.requesterId === actor.id, "Only the requester may change this SPR.");
  const transition = nextSprStatus(original.status as SprStatus, appeal === undefined ? "submit" : "appeal",
    { alreadyAppealed: original.appealedAt !== null });
  if (!transition.ok) throw new UserError(transition.error);
  if (appeal !== undefined) {
    const problem = validateAppealReason(appeal, original.reason);
    if (problem) throw new UserError(problem);
  }

  // Read the reference data and demand outside the short write transaction.
  const [directory, away, evidence] = await Promise.all([staffDirectory(deps), isApproverAway(deps), buildEvidence(deps, original)]);
  const now = deps.clock.now();
  const assignment = chooseAssignee(directory, now, { approverAway: away, timeZone: deps.config.timeZone });
  const recipient = assignment.assignee;
  const destination = recipient.name + (assignment.toStandIn ? " (stand-in)" : "");
  const steps = sprSchedule(deps.config);
  await writeSpr(deps, async tx => {
    const claimed = await tx.db.spr.updateMany({
      where: { sprNo, status: original.status, appealedAt: null, requesterId: original.requesterId,
        partNo: original.partNo, quantity: original.quantity, reason: original.reason },
      data: {
        status: transition.status, submittedAt: now, assigneeId: recipient.id, assignedTo: recipient.name,
        routingNote: assignment.note, evidenceJson: JSON.stringify(evidence),
        ...(appeal === undefined ? {} : {
          firstRejectedBy: original.decidedBy, firstRejectedAt: original.decidedAt, firstRejectionRemarks: original.decisionRemarks,
          appealedAt: now, appealReason: appeal.trim(), decidedAt: null, decidedBy: null, decisionRemarks: null, escalatedAt: null,
        }),
      },
    });
    requireThat(claimed.count === 1, "This request changed. Refresh it before submitting.");
    const spr = await getSpr(tx, sprNo);
    requireThat(original.partNo === spr.partNo && original.reason === spr.reason, "This request changed. Refresh it before submitting.");
    await tx.db.scheduledJob.createMany({ data: planReminders(now, steps).map(step => ({
      type: JOB_TYPES[step.kind], dueAt: step.dueAt, status: "pending", entityType: "spr", entityId: sprNo,
      payloadJson: JSON.stringify({ afterHours: step.afterHours }), createdAt: now,
    })) });
    await tx.notify(buildSprApprovalRequest(recipient, await messageData(tx, spr, recipient), assignment.note));
    await recordAudit(tx, {
      actor, entityType: "spr", entityId: sprNo, orderNo: spr.sourceOrderNo,
      ...(appeal === undefined ? {
        action: "spr_submitted", reason: assignment.note,
        summary: `${actor.name} submitted ${sprNo}. An approval link went to ${destination} with the following schedule. ${steps.map(step => step.kind + " at " + step.afterHours + "h").join(", ")}.`,
      } : {
        action: "spr_appealed", oldValue: original.reason, newValue: spr.appealReason, reason: spr.appealReason,
        summary: `${actor.name} appealed ${sprNo} after ${original.decidedBy ?? "the approver"} rejected it. A new approval link went to ${destination}. Reminders start again. A second rejection closes the case.`,
      }),
    });
  });
}

export function submitSpr(deps: Deps, actor: Actor, sprNo: string) {
  return startRound(deps, actor, sprNo);
}

export function appealSpr(deps: Deps, actor: Actor, sprNo: string, appealReason: string) {
  return startRound(deps, actor, sprNo, appealReason);
}

/** Sends a new link to whoever must decide (for example when the earlier one expired). */
export async function resendApprovalLink(deps: Deps, actor: Actor, sprNo: string): Promise<void> {
  requireProductManager(actor);
  await whileWaiting(deps, sprNo, async tx => {
    const spr = await getSpr(tx, sprNo);
    if (actor.id) requireThat(spr.requesterId === actor.id, "Only the requester may change this SPR.");
    requireThat(spr.status === "Submitted", `${sprNo} is ${spr.status}; a link is only sent while an SPR waits for a decision.`);
    const directory = await staffDirectory(tx);
    const assignee = staffByName(directory, spr.assignedTo);
    requireThat(assignee, `${spr.assignedTo} is no longer in the staff file.`);
    const data = await messageData(tx, spr, assignee);
    await tx.notify(buildSprApprovalRequest(assignee, data, spr.routingNote));
    // The new link has its own expiry: if nobody uses it, the requester is told again then.
    await scheduleLapseCheck(tx, sprNo, data.linkExpiresAt);
    await recordAudit(tx, {
      actor,
      action: "spr_reminder_sent",
      entityType: "spr",
      entityId: sprNo,
      orderNo: spr.sourceOrderNo,
      summary: `${actor.name} sent a new approval link for ${sprNo} to ${assignee.name}.`,
    });
  });
}

// ------------------------------------------------------------------------------------- reminders (run by runDueJobs)

/** The ScheduledJob type for each step of the reminder ladder (src/domain/spr/stateMachine.ts). */
const JOB_TYPES: Record<ReminderStep["kind"], string> = { reminder: "spr_reminder", escalate: "spr_escalation", lapse_check: "spr_lapse_check" };


function hoursFromPayload(job: SprJob): number {
  const payload = z.object({ afterHours: z.number() }).safeParse(JSON.parse(job.payloadJson));
  return payload.success ? payload.data.afterHours : 0;
}

/** Reassignment invalidates every outstanding link to the former approver. */
async function handOver(deps: SprWork, sprNo: string, assignee: StaffMember, note: string | null, escalated = false) {
  const now = deps.clock.now();
  const spr = await deps.db.spr.update({ where: { sprNo }, data: {
    assigneeId: assignee.id, assignedTo: assignee.name, routingNote: note, ...(escalated ? { escalatedAt: now } : {}),
  } });
  await deps.db.approvalToken.updateMany({
    where: { sprNo, usedAt: null, revokedAt: null }, data: { revokedAt: now },
  });
  return spr;
}

/** At each scheduled reminder, notify whoever must decide. If the approver has gone on leave, the stand-in takes over now. */
export async function sprReminderJob(deps: SprWork, job: SprJob): Promise<string> {
  const spr = await getSpr(deps, job.entityId);
  if (spr.status !== "Submitted") return `${spr.sprNo}: no reminder, it is already ${spr.status}.`;
  const hours = hoursFromPayload(job);
  const directory = await staffDirectory(deps);
  let assignee = staffByName(directory, spr.assignedTo);
  let current = spr;

  const assignment = chooseAssignee(directory, deps.clock.now(), { approverAway: await isApproverAway(deps), timeZone: deps.config.timeZone });
  if (assignment.toStandIn && assignee?.id !== assignment.assignee.id) {
    assignee = assignment.assignee;
    current = await handOver(deps, spr.sprNo, assignee, assignment.note);
  }
  if (!assignee) return `${spr.sprNo}: no reminder, ${spr.assignedTo} is not in the staff file.`;

  await deps.notify(buildSprReminder(assignee, await messageData(deps, current, assignee), hours));
  await recordAudit(deps, {
    actor: SYSTEM_ACTOR,
    action: "spr_reminder_sent",
    entityType: "spr",
    entityId: spr.sprNo,
    orderNo: spr.sourceOrderNo,
    summary: `Reminder sent to ${assignee.name}: ${spr.sprNo} has waited ${hours} hours for a decision.`,
  });
  return `${spr.sprNo}: ${hours}-hour reminder sent to ${assignee.name}.`;
}

/** At the configured handover time, the SPR goes to the stand-in. */
export async function sprEscalationJob(deps: SprWork, job: SprJob): Promise<string> {
  const spr = await getSpr(deps, job.entityId);
  if (spr.status !== "Submitted") return `${spr.sprNo}: no hand-over, it is already ${spr.status}.`;
  const hours = hoursFromPayload(job);
  const directory = await staffDirectory(deps);
  const standIn = directory.staff.find((member) => member.id === directory.standInId);
  const approver = directory.staff.find((member) => member.id === directory.approverId);
  if (!standIn || !approver) return `${spr.sprNo}: no hand-over, the staff file names no stand-in.`;

  if (spr.assignedTo === standIn.name) {
    // It was already with the stand-in (planned leave): this is one more reminder.
    await deps.notify(buildSprReminder(standIn, await messageData(deps, spr, standIn), hours));
    return `${spr.sprNo}: ${hours}-hour reminder sent to ${standIn.name}.`;
  }
  const note = `No decision from ${approver.name} after ${hours} hours, so ${spr.sprNo} went to ${standIn.name} as the stand-in.`;
  const updated = await handOver(deps, spr.sprNo, standIn, note, true);
  await deps.notify(buildSprEscalation(standIn, await messageData(deps, updated, standIn), hours, approver.name));
  await recordAudit(deps, {
    actor: SYSTEM_ACTOR,
    action: "spr_escalated",
    entityType: "spr",
    entityId: spr.sprNo,
    orderNo: spr.sourceOrderNo,
    summary: note,
  });
  return `${spr.sprNo}: handed to the stand-in ${standIn.name} after ${hours} hours.`;
}

/**
 * When the last approval link runs out (including any link sent again): if nobody decided, the product manager
 * is told, because there is no one above the stand-in to escalate to. A link still open moves the check to that link's expiry.
 */
export async function sprLapseCheckJob(deps: SprWork, job: SprJob): Promise<string> {
  const spr = await getSpr(deps, job.entityId);
  if (spr.status !== "Submitted") return `${spr.sprNo}: no lapse notice, it is already ${spr.status}.`;
  const now = deps.clock.now();
  const link = await deps.db.approvalToken.findFirst({ where: { sprNo: spr.sprNo, usedAt: null, revokedAt: null },
    orderBy: { expiresAt: "desc" }, select: { expiresAt: true } });
  const latest = link?.expiresAt ?? null;
  if (latest && latest > now) {
    await scheduleLapseCheck(deps, spr.sprNo, latest);
    return `${spr.sprNo}: a link is still open until ${formatDateTime(latest, deps.config.timeZone)}; the check moves there.`;
  }
  const directory = await staffDirectory(deps);
  const requester = staffByName(directory, spr.requestedBy);
  if (!requester) return `${spr.sprNo}: every link expired, but ${spr.requestedBy} is not in the staff file to be told.`;
  await deps.notify(
    buildSprLapsed(requester, {
      sprNo: spr.sprNo,
      partNo: spr.partNo,
      quantity: spr.quantity,
      assignedTo: spr.assignedTo ?? "the approver",
      hoursWaiting: spr.submittedAt ? Math.floor(hoursBetween(spr.submittedAt, now)) : 0,
      lastLinkExpiredAt: latest ?? now,
      timeZone: deps.config.timeZone,
    }),
  );
  await recordAudit(deps, {
    actor: SYSTEM_ACTOR,
    action: "spr_lapsed",
    entityType: "spr",
    entityId: spr.sprNo,
    orderNo: spr.sourceOrderNo,
    summary: `Every approval link for ${spr.sprNo} expired with no decision from ${spr.assignedTo}. ${requester.name} was told and can send a new link.`,
  });
  return `${spr.sprNo}: every approval link expired; ${requester.name} was told.`;
}

/** One pending lapse check per SPR, due when its newest link expires (a minute after, so the link has really expired). */
async function scheduleLapseCheck(deps: SprWork, sprNo: string, linkExpiresAt: Date): Promise<void> {
  const dueAt = new Date(linkExpiresAt.getTime() + 60_000);
  const pending = await deps.db.scheduledJob.findFirst({ where: { entityType: "spr", entityId: sprNo, type: "spr_lapse_check", status: "pending" } });
  if (pending) {
    if (pending.dueAt < dueAt) await deps.db.scheduledJob.update({ where: { id: pending.id }, data: { dueAt } });
    return;
  }
  await deps.db.scheduledJob.create({
    data: { type: "spr_lapse_check", dueAt, status: "pending", entityType: "spr", entityId: sprNo, payloadJson: JSON.stringify({ afterHours: 0 }), createdAt: deps.clock.now() },
  });
}

// ------------------------------------------------------------------------------------- the approver's availability

// ------------------------------------------------------------------------------------- the approver's leave days

/** Leave days the approver picked in the app (stored as an app setting, like the away switch; a demo reset clears them). */

const LeaveListSchema = z.array(z.object({ from: z.string(), to: z.string() }));

export type AppLeave = { from: string; to: string };

/** The leave days the approver entered in the app, earliest first. */
export async function listApproverLeave(deps: { db: Pick<SprStore, "appSetting"> }): Promise<AppLeave[]> {
  const setting = await deps.db.appSetting.findUnique({ where: { key: APPROVER_LEAVE_SETTING } });
  if (!setting) return [];
  const parsed = LeaveListSchema.safeParse(JSON.parse(setting.value));
  return parsed.success ? [...parsed.data].sort((a, b) => a.from.localeCompare(b.from)) : [];
}

/**
 * The staff directory the SPR rules use: Navision's, with the leave days the approver entered in the app added to Navision's
 * planned leave. Both count the same way: an SPR submitted (or reminded) on a leave day goes to the stand-in.
 */
export async function staffDirectory(deps: Pick<SprWork, "db" | "navision">): Promise<StaffDirectory> {
  const directory = await deps.navision.getStaffDirectory();
  const appLeave = await listApproverLeave(deps);
  return { ...directory, plannedLeave: [...directory.plannedLeave, ...appLeave.map((leave) => ({ staffId: directory.approverId, ...leave }))] };
}

async function requireTheApprover(deps: Pick<Deps, "navision">, actor: Actor, what: string): Promise<StaffMember> {
  const directory = await deps.navision.getStaffDirectory();
  const approver = directory.staff.find((member) => member.id === directory.approverId);
  requireThat(approver && (actor.id ? actor.id === approver.id : actor.name === approver.name), `Only ${approver?.name ?? "the approver"} can ${what}.`);
  return approver;
}

async function saveApproverLeave(deps: Pick<Deps, "db">, leave: AppLeave[]): Promise<void> {
  if (leave.length === 0) {
    await deps.db.appSetting.deleteMany({ where: { key: APPROVER_LEAVE_SETTING } });
    return;
  }
  const value = JSON.stringify(leave);
  await deps.db.appSetting.upsert({ where: { key: APPROVER_LEAVE_SETTING }, create: { key: APPROVER_LEAVE_SETTING, value }, update: { value } });
}

/**
 * The approver picks the days she will be away (first and last day, both included). From the first day, new SPRs go to the
 * stand-in, and SPRs already waiting for her move at their next reminder: exactly as planned leave from Navision.
 */
export async function addApproverLeave(deps: Pick<Deps, "db" | "clock" | "navision" | "config">, actor: Actor, period: { from: string; to: string }): Promise<void> {
  await requireTheApprover(deps, actor, "plan her leave");
  const problem = validateLeavePeriod(period, businessDate(deps.clock.now(), deps.config.timeZone));
  if (problem) throw new UserError(problem);
  const leave = await listApproverLeave(deps);
  requireThat(!leave.some((other) => other.from === period.from && other.to === period.to), "That leave is already planned.");
  await saveApproverLeave(deps, [...leave, { from: period.from, to: period.to }]);
  const directory = await deps.navision.getStaffDirectory();
  const standIn = directory.staff.find((member) => member.id === directory.standInId);
  await recordAudit(deps, {
    actor,
    action: "approver_leave_changed",
    entityType: "system",
    entityId: APPROVER_LEAVE_SETTING,
    newValue: `${period.from} to ${period.to}`,
    summary: `${actor.name} planned leave from ${formatDate(period.from)} to ${formatDate(period.to)}: on those days new SPRs go to ${standIn?.name ?? "the stand-in"}.`,
  });
}

/** The approver takes back leave she entered in the app. Leave recorded in Navision is changed in Navision, not here. */
export async function removeApproverLeave(deps: Pick<Deps, "db" | "clock" | "navision">, actor: Actor, period: { from: string; to: string }): Promise<void> {
  await requireTheApprover(deps, actor, "change her leave");
  const leave = await listApproverLeave(deps);
  const rest = leave.filter((other) => !(other.from === period.from && other.to === period.to));
  requireThat(rest.length < leave.length, "That leave is not planned in the app.");
  await saveApproverLeave(deps, rest);
  await recordAudit(deps, {
    actor,
    action: "approver_leave_changed",
    entityType: "system",
    entityId: APPROVER_LEAVE_SETTING,
    oldValue: `${period.from} to ${period.to}`,
    summary: `${actor.name} removed her leave from ${formatDate(period.from)} to ${formatDate(period.to)}.`,
  });
}

/** Janet's "I am away" switch (stored as an app setting). While it is on, new SPRs go straight to the stand-in. */

export async function isApproverAway(deps: { db: Pick<SprStore, "appSetting"> }): Promise<boolean> {
  return (await deps.db.appSetting.findUnique({ where: { key: APPROVER_AWAY_SETTING } }))?.value === "true";
}

/**
 * The approver marks herself as away (or back). Only the approver herself can: it is her availability.
 * SPRs already waiting for her move to the stand-in at their next reminder, the same way planned leave works.
 */
export async function setApproverAway(deps: Pick<Deps, "db" | "clock" | "navision">, actor: Actor, away: boolean): Promise<void> {
  const directory = await staffDirectory(deps);
  const approver = directory.staff.find((member) => member.id === directory.approverId);
  const standIn = directory.staff.find((member) => member.id === directory.standInId);
  requireThat(approver && (actor.id ? actor.id === approver.id : actor.name === approver.name), `Only ${approver?.name ?? "the approver"} can say whether she is away.`);
  if ((await isApproverAway(deps)) === away) return;
  if (away) await deps.db.appSetting.upsert({ where: { key: APPROVER_AWAY_SETTING }, create: { key: APPROVER_AWAY_SETTING, value: "true" }, update: { value: "true" } });
  else await deps.db.appSetting.delete({ where: { key: APPROVER_AWAY_SETTING } });
  await recordAudit(deps, {
    actor,
    action: "approver_away_changed",
    entityType: "system",
    entityId: APPROVER_AWAY_SETTING,
    oldValue: away ? "available" : "away",
    newValue: away ? "away" : "available",
    summary: away
      ? `${actor.name} marked herself as away: new SPRs go to ${standIn?.name ?? "the stand-in"}, and waiting ones move at their next reminder.`
      : `${actor.name} is back: new SPRs come to her again.`,
  });
}

// ------------------------------------------------------------------------------------- the approval link

export type ApprovalView =
  | { state: "open"; spr: SprRow; evidence: SprEvidence | null; recipient: string; expiresAt: Date }
  | { state: "closed"; message: string; spr: SprRow | null };

const LINK_PROBLEMS = {
  malformed: "This approval link is not valid. Please use the link exactly as it was sent to you.",
  tampered: "This approval link is not valid. Please use the link exactly as it was sent to you.",
  expired: "This approval link has expired. Ask the product manager to send a new one.",
};

/** Checks a link without using it up. Returns what the approval page should show. */
export async function openApprovalLink(deps: Pick<Deps, "db" | "clock" | "config">, token: string, actor?: Actor): Promise<ApprovalView> {
  const check = verifyApprovalToken(token, deps.config.approvalLinkSecret, deps.clock.now());
  if (!check.ok) return { state: "closed", message: LINK_PROBLEMS[check.reason], spr: null };

  const row = await deps.db.approvalToken.findUnique({ where: { tokenHash: sha256OfText(token) } });
  const spr = await deps.db.spr.findUnique({ where: { sprNo: check.payload.sprNo } });
  if (deps.config.identity && (!actor?.id || actor.role !== "approver" || actor.id !== row?.recipientId ||
      actor.id !== spr?.assigneeId || actor.id === spr.requesterId || row.sprNo !== spr.sprNo)) {
    return { state: "closed", message: "Only the currently assigned approver may use this link.", spr: null };
  }
  if (!row || !spr) return { state: "closed", message: LINK_PROBLEMS.tampered, spr: null };
  if (spr.status !== "Submitted") {
    return {
      state: "closed",
      message: `${spr.sprNo} was already ${spr.status.toLowerCase()} by ${spr.decidedBy} on ${formatDateTime(spr.decidedAt, deps.config.timeZone)}. This link can no longer be used.`,
      spr,
    };
  }
  if (row.usedAt || row.revokedAt) return { state: "closed", message: "This approval link was already used and cannot be used again.", spr };
  return { state: "open", spr, evidence: parseEvidence(spr), recipient: row.recipient, expiresAt: row.expiresAt };
}

/**
 * Records the decision made through a link. The link must be genuine, unexpired and unused, and the SPR must still be waiting.
 * A decision uses up the link, revokes every other link for the SPR and cancels all pending reminders.
 */
export async function decideSpr(deps: Deps, token: string, input: { decision: "approve" | "reject"; remarks: string }, actor?: Actor): Promise<SprRow> {
  const view = await openApprovalLink(deps, token, actor);
  if (view.state !== "open") {
    await recordAudit(deps, {
      actor: SYSTEM_ACTOR,
      action: "spr_link_rejected",
      entityType: "spr",
      entityId: view.spr?.sprNo ?? "unknown",
      summary: `An approval link was refused: ${view.message}`,
    });
    throw new UserError(view.message);
  }
  const remarks = input.remarks.trim();
  requireThat(input.decision === "approve" || remarks.length >= 3, "Please give a reason when rejecting, so the product manager knows what to change.");
  const transition = nextSprStatus(view.spr.status as SprStatus, input.decision);
  if (!transition.ok) throw new UserError(transition.error);

  const now = deps.clock.now();
  const directory = await staffDirectory(deps);
  const { spr, notice } = await deps.db.$transaction(async (db) => {
    const claimed = await db.spr.updateMany({
      where: { sprNo: view.spr.sprNo, status: "Submitted", assigneeId: view.spr.assigneeId, submittedAt: view.spr.submittedAt },
      data: { status: transition.status, decidedAt: now, decidedBy: view.recipient, decisionRemarks: remarks || null },
    });
    requireThat(claimed.count === 1, "The request has changed or a decision has already been recorded.");
    const consumed = await db.approvalToken.updateMany({
      where: { tokenHash: sha256OfText(token), sprNo: view.spr.sprNo, usedAt: null, revokedAt: null, expiresAt: { gt: now },
        ...(deps.config.identity ? { recipientId: actor?.id } : {}) },
      data: { usedAt: now },
    });
    requireThat(consumed.count === 1, "This approval link has expired or is no longer valid.");
    const spr = await db.spr.findUniqueOrThrow({ where: { sprNo: view.spr.sprNo } });
    await db.approvalToken.updateMany({ where: { sprNo: spr.sprNo, usedAt: null, revokedAt: null }, data: { revokedAt: now } });
    // A decision stops every reminder that has not run yet.
    await db.scheduledJob.updateMany({ where: { entityType: "spr", entityId: spr.sprNo, status: { in: ["pending", "running"] } }, data: { status: "cancelled" } });

    await recordAudit({ db, clock: deps.clock }, {
      actor: actor ?? { name: view.recipient, role: "approver" },
      action: transition.status === "Approved" ? "spr_approved" : "spr_rejected",
      entityType: "spr",
      entityId: spr.sprNo,
      orderNo: spr.sourceOrderNo,
      reason: remarks || null,
      summary:
        `${view.recipient} ${transition.status.toLowerCase()} ${spr.appealedAt ? "the appeal of " : ""}${spr.sprNo} (${spr.quantity} x ${spr.partNo}) through the approval link. Pending reminders were cancelled.` +
        (transition.status === "Rejected" ? (spr.appealedAt ? " The case is closed." : " The product manager may appeal once.") : ""),
    });
    if (transition.status === "Approved" && deps.config.identity) {
      const poNumber = "VPO-" + spr.sprNo;
      await db.vendorOrder.create({ data: { sprNo: spr.sprNo, poNumber, status: "draft", quantity: spr.quantity, createdAt: now } });
      await recordAudit({ db, clock: deps.clock }, { actor: SYSTEM_ACTOR, action: "vendor_order_prepared",
        entityType: "spr", entityId: spr.sprNo, orderNo: spr.sourceOrderNo,
        summary: poNumber + " prepared for Purchase review. No order has been sent." });
    }
    const requester = staffByName(directory, spr.requestedBy);
    const notice = requester ? await enqueue(db, deps.clock,
        buildSprDecision(requester, {
          sprNo: spr.sprNo,
          partNo: spr.partNo,
          quantity: spr.quantity,
          decision: transition.status === "Approved" ? "Approved" : "Rejected",
          decidedBy: view.recipient,
          remarks: remarks || null,
          canAppeal: spr.appealedAt === null,
        }),
    ) : null;
    return { spr, notice };
  });
  if (notice && !notice.duplicate) await deps.notifier.deliver(notice.id);
  return spr;
}

/** When the newest approval link that can still be used expires, or null when none can (every link expired, used or revoked). */
export async function openLinkUntil(deps: Pick<Deps, "db" | "clock">, sprNo: string): Promise<Date | null> {
  const newest = await deps.db.approvalToken.findFirst({ where: { sprNo, usedAt: null, revokedAt: null }, orderBy: { expiresAt: "desc" } });
  return newest && newest.expiresAt > deps.clock.now() ? newest.expiresAt : null;
}

/** The reminder jobs of an SPR, for showing the schedule on its page. */
export async function listSprJobs(deps: Pick<Deps, "db">, sprNo: string) {
  return deps.db.scheduledJob.findMany({ where: { entityType: "spr", entityId: sprNo }, orderBy: { dueAt: "asc" } });
}

/**
 * Reads the newest approval link for an SPR out of the Outbox, the way the recipient would open their email.
 * Used by the seed, the KPI replay and tests to play the approver; the app itself never needs it.
 */
export async function latestApprovalTokenFromOutbox(deps: Pick<Deps, "db">, sprNo: string): Promise<string | null> {
  const messages = await deps.db.outboxMessage.findMany({ where: { entityType: "spr", entityId: sprNo }, orderBy: { id: "desc" } });
  for (const message of messages) {
    const match = /\/approve\/([A-Za-z0-9_\-.]+)/.exec(message.body);
    if (match) return match[1];
  }
  return null;
}
