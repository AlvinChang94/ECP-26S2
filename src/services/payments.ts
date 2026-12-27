// What: story 4. Proofs of payment matched to PIs, the payment board, Confirm paid (Finance only), reminders for late payers and vendor payments.
// Who calls it: the payments pages and actions, the intake router (a confirmed proof of payment), runDueJobs, the seed and the replay.
// To extend: matching rules are in src/domain/payment/matching.ts. Nothing in this file ever marks an order paid except confirmPaid().
import { z } from "zod";
import type { Db, DocumentRow, OrderRow, OutboxMessageRow, PaymentProofRow } from "@/adapters/db";
import { PurchaseOrderSchema } from "@/adapters/navision/schemas";
import { enqueue } from "@/adapters/notifier";
import { type Actor, SYSTEM_ACTOR } from "@/domain/audit";
import { DETACH_WORDS, type DetachCause, type ExtractedField } from "@/domain/documents";
import type { FieldEdit, FieldValues } from "@/domain/fields";
import { attachDecisions, type FlagWithDecision, unresolvedBlocking, validateDecisionInput } from "@/domain/flags";
import { sha256OfText } from "@/domain/hash";
import { displayMoney, formatMoney, parseMoney, sumMoney } from "@/domain/money";
import { buildCustomerPaymentReminder, buildVendorPaymentDue, buildWarehousePaymentConfirmed, vendorPaymentKey, vendorPaymentSubject } from "@/domain/notifications";
import { describeMatch, matchProof, normalizeReference, type MatchResult, type OpenInvoice, type PriorProof, type ProofData, toProofData } from "@/domain/payment/matching";
import { derivePaymentState, isLatePayer, type PaymentState, type VendorPaymentDue, vendorPaymentsDue, vendorReminderDue } from "@/domain/payment/status";
import { businessDate } from "@/domain/time";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { editDocumentFields } from "./documentEdit";
import { loadDocuments } from "./documents";
import { requireThat, UserError } from "./errors";
import { invoiceGuard } from "./invoiceRevision";
import { getOrder } from "./orders";
import { hasReminderFacts, reminderForReview, sendDeadlineNotice } from "./outbox";
import { decisionsFor } from "./poReview";


/** Finance means a person with the Finance role. The system actor is deliberately not accepted. */
function requireFinance(actor: Actor): void {
  if (actor.role !== "finance") {
    throw new UserError("Only Finance can do this.");
  }
}

// ------------------------------------------------------------------------------------- invoices and proofs

function invoiceOf(order: OrderRow, fallbackCurrency: string): OpenInvoice | null {
  if (!order.piNumber || !order.totalAmount) return null;
  return {
    orderNo: order.orderNo,
    piNumber: order.piNumber,
    poNumber: order.poNumber,
    customerName: order.customerName ?? "",
    currency: order.currency ?? fallbackCurrency,
    amount: order.totalAmount,
  };
}

export type EvaluatedProof = {
  proof: PaymentProofRow;
  document: DocumentRow;
  fields: ExtractedField[];
  values: FieldValues;
  edits: FieldEdit[];
  data: ProofData;
  match: MatchResult;
  flags: FlagWithDecision[];
  /** "Exact match", "Short by 80.00", ... */
  summary: string;
};

// One ordered set of proof documents, edits and decisions per request. A previous
// copy is indexed only after matching, so it can never be its own duplicate.
async function evaluateProofs(deps: Pick<Deps, "db" | "config">, include: (row: PaymentProofRow) => boolean, invoicesOnBoard?: OrderRow[]) {
  const proofs = await deps.db.paymentProof.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const last = proofs.findLastIndex(include);
  if (last < 0) return [];
  const relevant = proofs.slice(0, last + 1);
  const ids = relevant.map(proof => proof.documentId);
  const [documents, decisions, orders] = await Promise.all([
    loadDocuments(deps, ids), decisionsFor(deps, "document", relevant.filter(include).map(row => row.documentId)),
    invoicesOnBoard ?? deps.db.order.findMany({ where: { piNumber: { not: null } }, orderBy: { orderNo: "asc" } }),
  ]);
  const open: OpenInvoice[] = [];
  const invoices = new Map<string, OpenInvoice>();
  for (const order of orders) {
    const invoice = invoiceOf(order, deps.config.fallbackCurrency);
    if (!invoice) continue;
    invoices.set(order.orderNo, invoice);
    if (order.status === "open" && !order.paymentConfirmedAt) open.push(invoice);
  }
  const prior = new Map<string, PriorProof>();
  const result: EvaluatedProof[] = [];
  for (const proof of relevant) {
    const loaded = documents.get(proof.documentId);
    requireThat(loaded, "The proof document is unavailable.");
    const data = toProofData(loaded.values);
    const key = JSON.stringify([normalizeReference(data.reference ?? ""), parseMoney(data.amount)?.toString(), data.currency?.toUpperCase() ?? ""]);
    if (include(proof)) {
      const own = proof.orderNo ? invoices.get(proof.orderNo) ?? null : null;
      const candidates = own && !open.includes(own) ? [...open, own] : open;
      const earlier = prior.get(key);
      const match = matchProof(data, candidates, earlier ? [earlier] : [], proof.linkedBy ? own : null);
      const flags = attachDecisions(match.flags, decisions.get(proof.documentId) ?? []);
      result.push({ proof, document: loaded.document, fields: loaded.fields, values: loaded.values, edits: loaded.edits,
        data, match, flags, summary: describeMatch(match) });
    }
    if (!prior.has(key) && data.reference && parseMoney(data.amount) !== null) prior.set(key, data);
  }
  return result;
}

/** Stores what the current values match to. Called after a proof is registered, corrected or linked. */
async function refreshProofMatch(deps: Pick<Deps, "db" | "config">, proofId: string): Promise<EvaluatedProof> {
  const [evaluated] = await evaluateProofs(deps, row => row.id === proofId);
  requireThat(evaluated, "That proof of payment no longer exists.");
  const { proof } = evaluated;
  const orderNo = proof.linkedBy ? proof.orderNo : (evaluated.match.invoice?.orderNo ?? null);
  const updated = await deps.db.paymentProof.update({ where: { id: proofId }, data: { orderNo, matchResult: evaluated.match.result } });
  return { ...evaluated, proof: updated };
}

/** Routes a confirmed proof-of-payment document: match it to a PI by its reference. It is evidence only; nothing is marked paid. */
export async function registerProof(deps: Pick<Deps, "db" | "clock" | "config">, actor: Actor, document: DocumentRow): Promise<{ proofId: string; orderNo: string | null }> {
  const created = await deps.db.paymentProof.create({ data: { documentId: document.id, matchResult: "no_match", createdAt: deps.clock.now() } });
  const evaluated = await refreshProofMatch(deps, created.id);
  const invoice = evaluated.match.invoice;
  await recordAudit(deps, {
    actor,
    action: "proof_matched",
    entityType: "payment",
    entityId: created.id,
    orderNo: invoice?.orderNo ?? null,
    summary: invoice
      ? `Proof of payment ${document.fileName} was matched to ${invoice.piNumber} (${invoice.orderNo}): ${evaluated.summary}. Finance still has to confirm that the money arrived.`
      : `Proof of payment ${document.fileName} could not be matched to an order: ${evaluated.match.flags[0]?.reason ?? "no reference"}`,
  });
  return { proofId: created.id, orderNo: evaluated.proof.orderNo };
}

/** Undoes registerProof when a person changes the document's type. Not possible once the order was confirmed paid. */
export async function detachProof(deps: Pick<Deps, "db" | "config">, _actor: Actor, document: DocumentRow, cause: DetachCause = "retyped"): Promise<void> {
  const proof = await deps.db.paymentProof.findUnique({ where: { documentId: document.id } });
  if (!proof) return;
  const order = proof.orderNo ? await deps.db.order.findUnique({ where: { orderNo: proof.orderNo } }) : null;
  requireThat(!proof.lockedAt && !order?.paymentConfirmedAt, `This proof belongs to an order that Finance already confirmed as paid, so ${DETACH_WORDS[cause].cannot}.`);
  await deps.db.paymentProof.delete({ where: { id: proof.id } });
}

/** Finance links a proof to an order by hand, when its reference did not identify one. */
export async function linkProofToOrder(deps: Pick<Deps, "db" | "clock" | "config">, actor: Actor, input: { proofId: string; orderNo: string }): Promise<void> {
  requireFinance(actor);
  await deps.db.$transaction(async tx => {
    const db = tx as Db;
    const scoped = { ...deps, db };
    const order = await getOrder(scoped, input.orderNo);
    requireThat(order.status === "open" && order.piNumber, "Choose an open order with a proforma invoice.");
    requireThat(!order.paymentConfirmedAt, `${input.orderNo} is already confirmed as paid.`);
    const result = await db.paymentProof.updateMany({
      where: { id: input.proofId, orderNo: null }, data: { orderNo: order.orderNo, linkedBy: actor.name },
    });
    requireThat(result.count === 1, "This proof is already linked or was removed. Refresh the payment board.");
    const evaluated = await refreshProofMatch(scoped, input.proofId);
    await recordAudit(scoped, {
      actor,
      action: "proof_linked",
      entityType: "payment",
      entityId: input.proofId,
      orderNo: order.orderNo,
      summary: `${actor.name} linked proof ${evaluated.document.fileName} to ${order.piNumber} (${order.orderNo}) by hand: ${evaluated.summary}.`,
    });
  }, { isolationLevel: "Serializable" });
}

/** Finance corrects values the reader got wrong on a proof. Each change is an audit event; the match is worked out again. */
export async function editProofFields(
  deps: Pick<Deps, "db" | "clock" | "config">,
  actor: Actor,
  input: { proofId: string; changes: { field: string; value: string | null }[] },
): Promise<number> {
  requireFinance(actor);
  return deps.db.$transaction(async tx => {
    const scoped = { ...deps, db: tx as Db };
    const proof = await tx.paymentProof.findUnique({ where: { id: input.proofId } });
    requireThat(proof, "That proof of payment no longer exists.");
    requireThat(!proof.lockedAt, "This proof was used for an earlier confirmation. Its evidence cannot be changed.");
    if (proof.orderNo) {
      const order = await getOrder(scoped, proof.orderNo);
      requireThat(!order.paymentConfirmedAt, "This order is already paid. Its evidence cannot be changed.");
      requireThat(order.status === "open", "This order is cancelled. Its evidence cannot be changed.");
    }
    const changed = await editDocumentFields(scoped, actor, {
      documentId: proof.documentId, changes: input.changes, orderNo: proof.orderNo,
    });
    if (changed > 0) await refreshProofMatch(scoped, proof.id);
    return changed;
  }, { isolationLevel: "Serializable" });
}

// ------------------------------------------------------------------------------------- the payment board

export type PaymentRow = {
  order: OrderRow;
  state: PaymentState;
  late: boolean;
  proofs: EvaluatedProof[];
};

export type PaymentBoard = {
  rows: PaymentRow[];
  /** Proofs whose reference identified no order. */
  unmatched: EvaluatedProof[];
  tiles: { awaitingCount: number; awaitingTotals: { currency: string; amount: string }[]; proofReceivedCount: number; paidTodayCount: number; lateCount: number };
};

type BoardOrder = Pick<OrderRow, "orderNo" | "piNumber" | "piIssuedAt" | "paymentConfirmedAt" | "paymentReviewEventId" | "currency" | "totalAmount">;
type BoardDeps = Pick<Deps, "db" | "clock" | "config">;

function paymentState<T extends BoardOrder>(deps: BoardDeps, order: T, hasProof: boolean) {
  const state = derivePaymentState({ piIssuedAt: order.piIssuedAt, paymentConfirmedAt: order.paymentConfirmedAt, paymentReviewEventId: order.paymentReviewEventId, hasProof }, deps.clock.now());
  return { order, state, late: isLatePayer(state, deps.config.latePaymentAfterDays) };
}

function paymentRow(deps: BoardDeps, order: OrderRow, proofs: EvaluatedProof[]): PaymentRow {
  return { ...paymentState(deps, order, proofs.length > 0), proofs };
}

const BOARD_ORDER: Record<string, number> = { review_required: -1, proof_received: 0, awaiting: 1, paid: 2, not_invoiced: 3 };

/** Every exported, open order with its payment status and days waiting. Proofs waiting for Finance come first. */
export async function getPaymentBoard(deps: Pick<Deps, "db" | "clock" | "config">): Promise<PaymentBoard> {
  const orders = await deps.db.order.findMany({ where: { status: "open", piNumber: { not: null } }, orderBy: { orderNo: "asc" } });
  const groups = new Map<string | null, EvaluatedProof[]>(orders.map(order => [order.orderNo, []]));
  const unmatched: EvaluatedProof[] = [];
  groups.set(null, unmatched);
  for (const evaluated of await evaluateProofs(deps, proof => groups.has(proof.orderNo), orders)) {
    groups.get(evaluated.proof.orderNo)!.push(evaluated);
  }
  const rows = orders.map(order => paymentRow(deps, order, groups.get(order.orderNo)!));
  return { ...paymentTotals(deps, rows), unmatched };
}

// Status and payment deadlines only need to know whether a proof exists.
// Keep document text, edits and flags out of routine mobile reads and job sweeps.
async function paymentStates(deps: BoardDeps, unpaidOnly = false) {
  const orders = await deps.db.order.findMany({
    where: { status: "open", piNumber: { not: null }, ...(unpaidOnly ? { paymentConfirmedAt: null } : {}) },
    select: { orderNo: true, piNumber: true, piIssuedAt: true, paymentConfirmedAt: true, paymentReviewEventId: true, currency: true, totalAmount: true },
    orderBy: { orderNo: "asc" },
  });
  if (!orders.length) return [];
  const proofs = await deps.db.paymentProof.findMany({
    where: { orderNo: { in: orders.map(order => order.orderNo) } }, select: { orderNo: true },
  });
  const received = new Set(proofs.map(proof => proof.orderNo));
  return orders.map(order => paymentState(deps, order, received.has(order.orderNo)));
}

export async function getPaymentSummary(deps: BoardDeps) {
  return paymentTotals(deps, await paymentStates(deps));
}

function paymentTotals<T extends { order: BoardOrder; state: PaymentState; late: boolean }>(deps: BoardDeps, rows: T[]) {
  rows.sort((a, b) => BOARD_ORDER[a.state.status] - BOARD_ORDER[b.state.status] || (b.state.daysWaiting ?? 0) - (a.state.daysWaiting ?? 0));

  const awaiting = rows.filter((row) => row.state.status === "awaiting" || row.state.status === "proof_received");
  const totals = new Map<string, ReturnType<typeof sumMoney>>();
  for (const row of awaiting) {
    const amount = parseMoney(row.order.totalAmount);
    if (!amount) continue;
    const currency = row.order.currency ?? deps.config.fallbackCurrency;
    totals.set(currency, sumMoney([totals.get(currency) ?? sumMoney([]), amount]));
  }
  const today = businessDate(deps.clock.now(), deps.config.timeZone);
  return {
    rows,
    tiles: {
      awaitingCount: rows.filter((row) => row.state.status === "awaiting").length,
      awaitingTotals: [...totals.entries()].map(([currency, amount]) => ({ currency, amount: formatMoney(amount) })),
      proofReceivedCount: rows.filter((row) => row.state.status === "proof_received").length,
      paidTodayCount: rows.filter((row) => row.order.paymentConfirmedAt && businessDate(row.order.paymentConfirmedAt, deps.config.timeZone) === today).length,
      lateCount: rows.filter((row) => row.late).length,
    },
  };
}

export type PaymentDetail = PaymentRow & {
  reviewId: string;
  invoice: OpenInvoice | null;
  /** True when Finance must give a reason to confirm: no proof, or no proof that matches exactly without open findings. */
  needsReason: boolean;
  reminders: OutboxMessageRow[];
};

function hasCleanProof(orderNo: string, proofs: EvaluatedProof[]): boolean {
  return proofs.some((proof) => proof.match.invoice?.orderNo === orderNo && proof.match.result === "exact" && unresolvedBlocking(proof.flags).length === 0 &&
    !proof.document.readerNote?.includes("disagree"));
}

// Bind the web confirmation to the invoice and evidence Finance actually saw.
function paymentReviewId(order: OrderRow, proofs: EvaluatedProof[], currency: string) {
  return sha256OfText(JSON.stringify([
    invoiceOf(order, currency), order.piIssuedAt, order.customerNo, order.piDocumentId, order.paymentReviewEventId,
    proofs.map(({ proof, document, data, match, flags }) => [
      proof.id, proof.linkedBy, proof.lockedAt, document.sha256, document.readerNote, data, match.result,
      flags.map(flag => [flag.fingerprint, flag.decision]),
    ]),
  ]));
}

export async function getPaymentDetail(deps: Pick<Deps, "db" | "clock" | "config">, orderNo: string): Promise<PaymentDetail> {
  const order = await getOrder(deps, orderNo);
  const row = paymentRow(deps, order, await evaluateProofs(deps, proof => proof.orderNo === orderNo));
  const reminders = await deps.db.outboxMessage.findMany({ where: { orderNo, type: "customer_payment_reminder" }, orderBy: { id: "desc" } });
  return { ...row, invoice: invoiceOf(order, deps.config.fallbackCurrency), needsReason: !!order.paymentReviewEventId || !hasCleanProof(orderNo, row.proofs), reminders,
    reviewId: paymentReviewId(order, row.proofs, deps.config.fallbackCurrency) };
}

// ------------------------------------------------------------------------------------- Confirm paid

/**
 * Finance confirms that the money arrived. This is the ONLY place an order becomes Paid, and only Finance can call it.
 * Without a proof that matches exactly, a reason is required and stored. The warehouse is notified afterwards.
 * Invariant test: tests/invariants/paid-needs-finance.test.ts
 */
export async function confirmPaid(deps: Deps, actor: Actor, input: { orderNo: string; reason: string; reviewId?: string }): Promise<void> {
  requireFinance(actor);
  const order = await getOrder(deps, input.orderNo);
  requireThat(order.status === "open", `${order.orderNo} is cancelled, so no payment can be confirmed for it.`);
  requireThat(order.piNumber, `${order.orderNo} has not been exported yet, so there is no proforma invoice to pay.`);
  requireThat(!order.paymentConfirmedAt, `${order.orderNo} was already confirmed as paid by ${order.paymentConfirmedBy}.`);

  const reason = input.reason.trim();
  const now = deps.clock.now();
  const directory = await deps.navision.getStaffDirectory();
  const piNumber = order.piNumber;
  const notice = await deps.db.$transaction(async (db) => {
    const claimed = await db.order.updateMany({
      where: invoiceGuard(order),
      data: { paymentReviewEventId: null, paymentConfirmedAt: now, paymentConfirmedBy: actor.name, paymentConfirmNote: reason || null },
    });
    requireThat(claimed.count === 1, "Payment was already confirmed or the invoice changed. Refresh and check again.");
    // Claim the invoice first, then read the committed evidence on the same connection.
    // A failed check rolls back the claim before any warehouse message can be queued.
    const proofs = await evaluateProofs({ ...deps, db: db as Db }, proof => proof.orderNo === order.orderNo);
    if (input.reviewId !== undefined) {
      requireThat(input.reviewId === paymentReviewId(order, proofs, deps.config.fallbackCurrency),
        "The invoice or its evidence changed. Review the payment again before confirming.");
    }
    if (order.paymentReviewEventId || !hasCleanProof(order.orderNo, proofs)) {
      const problem = validateDecisionInput({ code: "PAYMENT_SHORT", canOverride: true }, { reason, byName: actor.name }, "override");
      if (problem) {
        if (order.paymentReviewEventId) throw new UserError(`Explain how the earlier payment covers the revised invoice. ${problem}`);
        throw new UserError(
          proofs.length === 0
            ? "There is no proof of payment for this order. To confirm anyway, say how you know the money arrived (for example the bank statement date)."
            : `The proof does not match the proforma invoice exactly. ${problem}`,
        );
      }
    }

    // Do not dispatch a queued reminder after the money has arrived.
    await db.outboxMessage.updateMany({
      where: { orderNo: order.orderNo, type: "customer_payment_reminder", dispatchState: "pending" },
      data: { dispatchState: "superseded", deliveryError: "Payment confirmed before dispatch." },
    });

    // A separate clean proof can justify confirmation. Never record a reasonless
    // override on an unrelated short payment or duplicate.
    for (const proof of proofs) {
      if (proof.proof.lockedAt) continue;
      for (const flag of unresolvedBlocking(proof.flags)) {
        if (!flag.canOverride) throw new UserError(`${flag.reason} Correct the proof's values first.`);
        if (!reason) continue;
        await db.flagDecision.create({
          data: { entityType: "document", entityId: proof.document.id, kind: "override", flagCode: flag.code, field: flag.field, fingerprint: flag.fingerprint, reason, byName: actor.name, byRole: actor.role, at: now },
        });
      }
    }
    if (order.paymentReviewEventId) {
      await db.outboxMessage.updateMany({
        where: { orderNo: order.orderNo, type: "warehouse_payment_hold", dispatchState: "pending" },
        data: { dispatchState: "superseded", deliveryError: "Finance reconciled the invoice before dispatch." },
      });
    }
    await recordAudit({ db, clock: deps.clock }, {
      actor,
      action: "payment_confirmed",
      entityType: "order",
      entityId: order.orderNo,
      orderNo: order.orderNo,
      reason: reason || null,
      summary:
        `${actor.name} confirmed that payment for ${order.piNumber} (${order.currency ?? deps.config.fallbackCurrency} ${displayMoney(order.totalAmount)}) arrived` +
        (proofs.length > 0 ? `. Evidence: ${proofs.map((proof) => `${proof.document.fileName} (${proof.summary})`).join(", ")}.` : " without a proof document."),
    });

    return enqueue(db, deps.clock,
      buildWarehousePaymentConfirmed(directory.warehouseContact, {
        orderNo: order.orderNo,
        customerName: order.customerName ?? "",
        piNumber,
        confirmedBy: actor.name,
        promisedShipDate: order.promisedShipDate,
        reviewEventId: order.paymentReviewEventId,
      }),
    );
  });
  if (!notice.duplicate) await deps.notifier.deliver(notice.id);
}

// ------------------------------------------------------------------------------------- reminders for late payers

function reminderKey(orderNo: string) { return `payment-nudge:${orderNo}`; }

/** Drafts a payment reminder from the template. It is only a draft: Finance reviews it and clicks Send. */
export async function draftPaymentReminder(deps: Deps, actor: Actor, orderNo: string, options: { automatic?: boolean } = {}): Promise<number | null> {
  if (!options.automatic) requireFinance(actor);
  const order = await getOrder(deps, orderNo);
  requireThat(order.status === "open", "A cancelled order cannot receive a payment reminder.");
  requireThat(order.piNumber && order.totalAmount, `${orderNo} has no proforma invoice yet.`);
  requireThat(!order.paymentReviewEventId, "Finance must reconcile the revised invoice before any reminder.");
  requireThat(!order.paymentConfirmedAt, `${orderNo} is already paid, so no reminder is needed.`);
  const state = derivePaymentState({ piIssuedAt: order.piIssuedAt, paymentConfirmedAt: null, hasProof: false }, deps.clock.now());
  const customer = order.customerName ? await deps.navision.getCustomerByName(order.customerName) : null;
  const directory = await deps.navision.getStaffDirectory();
  const sender = options.automatic ? (directory.staff.find((member) => member.role === "finance")?.name ?? "Finance") : actor.name;

  const message = buildCustomerPaymentReminder(
    { name: order.customerName ?? "Customer", email: customer?.email || "(no email address on the customer card)" },
    { orderNo, piNumber: order.piNumber, poNumber: order.poNumber, currency: order.currency ?? deps.config.fallbackCurrency, amount: order.totalAmount, daysWaiting: state.daysWaiting ?? 0, senderName: sender },
  );
  // The automatic draft is made once per order; drafts a person asks for are always made.
  const result = await deps.notifier.send(options.automatic ? { ...message, dedupeKey: reminderKey(orderNo) } : message);
  if (result.duplicate) return null;
  await recordAudit(deps, {
    actor,
    action: "payment_reminder_drafted",
    entityType: "outbox",
    entityId: String(result.id),
    orderNo,
    summary: `A payment reminder for ${order.piNumber} (${state.daysWaiting} days waiting) was drafted from the template. It waits for Finance to review and send.`,
  });
  return result.id;
}

const RewordSchema = z.object({ text: z.string() });

/** Keep financial facts fixed across providers. An answer can only update the draft Finance reviewed. */
export async function rewordReminderDraft(deps: Pick<Deps, "db" | "clock" | "llm" | "config">, actor: Actor, messageId: number): Promise<void> {
  requireFinance(actor);
  requireThat(deps.llm, "AI rewriting is disabled. Ask an administrator to enable reminder drafts.");
  const { fallbackCurrency } = deps.config;
  const { message, order } = await reminderForReview(deps.db, messageId, fallbackCurrency);

  const answer = await deps.llm.readStructured({
    task: "reminder",
    system:
      "You reword a payment reminder email so it reads politely and clearly. Keep every fact exactly as given: " +
      "names, invoice and PO numbers, the amount, the currency and the number of days. Do not add promises, deadlines, penalties or new facts.",
    user: `Reword this email. Return only the new text.\n\n${message.body}`,
    schema: RewordSchema,
  });
  const parsed = RewordSchema.safeParse(answer);
  const text = parsed.success ? parsed.data.text.trim() : "";
  const numbers = (body: string) => body.match(/\d+(?:[.,]\d+)*/g)?.sort().join("|");
  const days = message.body.match(/\b\d+ days?\b/i)?.[0];
  const factsKept = hasReminderFacts(text, order, fallbackCurrency) &&
    numbers(text) === numbers(message.body) && (!days || text.includes(days));
  const sensibleLength = text.length >= message.body.length * 0.5 && text.length <= message.body.length * 2;
  requireThat(text.length > 0 && factsKept && sensibleLength, "The reworded text was not used. Check the customer, invoice, PO, currency, amount and days waiting.");

  await deps.db.$transaction(async db => {
    await reminderForReview(db, messageId, fallbackCurrency, message.body);
    await db.outboxMessage.update({ where: { id: messageId }, data: { body: text } });
    await recordAudit({ db, clock: deps.clock }, {
      actor,
      action: "payment_reminder_drafted",
      entityType: "outbox",
      entityId: String(messageId),
      orderNo: message.orderNo,
      oldValue: message.body,
      newValue: text,
      summary: `${actor.name} had the reminder draft for ${order.piNumber} reworded by the LLM. It is still a draft for Finance to review.`,
    });
  }, { isolationLevel: "Serializable" });
}

/** Run by runDueJobs: drafts one reminder for each order that has become a late payer. A person still has to send it. */
export async function latePayerDraftSweep(deps: Deps): Promise<string[]> {
  const lines: string[] = [];
  const late = (await paymentStates(deps, true)).filter(row => row.late);
  if (!late.length) return lines;
  const drafts = await deps.db.outboxMessage.findMany({
    where: { dedupeKey: { in: late.map(row => reminderKey(row.order.orderNo)) } }, select: { dedupeKey: true },
  });
  const existing = new Set(drafts.map(draft => draft.dedupeKey));
  for (const row of late) {
    if (existing.has(reminderKey(row.order.orderNo))) continue;
    const id = await draftPaymentReminder(deps, SYSTEM_ACTOR, row.order.orderNo, { automatic: true });
    if (id !== null) lines.push(`${row.order.orderNo}: payment reminder drafted for Finance to review (${row.state.daysWaiting} days waiting).`);
  }
  return lines;
}

// ------------------------------------------------------------------------------------- vendor payment calendar

export type VendorPaymentRow = VendorPaymentDue & { remindersWritten: { daysBefore: number; at: Date }[] };

/** Keep a full week visible even when reminders are paused. */
export function vendorCalendarDays(config: Pick<Deps["config"], "vendorPaymentReminderDays">): number {
  return Math.max(7, ...config.vendorPaymentReminderDays);
}

async function vendorCalendar(deps: Pick<Deps, "navision" | "clock" | "config">) {
  return vendorPaymentsDue(await deps.navision.listPurchaseOrders(), deps.clock.now(), vendorCalendarDays(deps.config), deps.config.timeZone);
}

type VendorNotice = Pick<OutboxMessageRow, "dedupeKey" | "subject" | "entityId" | "createdAt">;

function matchingOffset(payment: VendorPaymentDue, notice: VendorNotice) {
  const offset = /:(\d+)d$/.exec(notice.dedupeKey ?? "");
  if (!offset) return null;
  const daysBefore = Number(offset[1]);
  // Older releases keyed by PO and offset only. Their subject contains the original terms.
  const legacy = notice.dedupeKey === `vendor-payment:${payment.poNumber}:${daysBefore}d` &&
    notice.subject === vendorPaymentSubject(payment);
  return legacy || notice.dedupeKey === vendorPaymentKey(payment, daysBefore) ? daysBefore : null;
}

// A stopped worker can wake up with a new ERP snapshot or a different business day.
// The relative countdown in yesterday's unsent message would also be misleading.
export async function staleVendorReminders(deps: Pick<Deps, "navision" | "clock" | "config">,
  notices: (VendorNotice & { id: number })[]) {
  const { timeZone, vendorPaymentReminderDays } = deps.config;
  const today = businessDate(deps.clock.now(), timeZone);
  const calendar = new Map((await vendorCalendar(deps)).map(payment => [payment.poNumber, payment]));
  return notices.filter(notice => {
    const payment = notice.entityId && calendar.get(notice.entityId);
    if (!payment || businessDate(notice.createdAt, timeZone) !== today) return true;
    const offset = vendorReminderDue(payment, vendorPaymentReminderDays);
    return offset === null || offset !== matchingOffset(payment, notice);
  }).map(notice => notice.id);
}

export async function listVendorPayments(deps: Pick<Deps, "db" | "navision" | "clock" | "config">): Promise<VendorPaymentRow[]> {
  const due = await vendorCalendar(deps);
  if (due.length === 0) return [];
  const rows = new Map<string, VendorPaymentRow>(due.map(payment => [payment.poNumber, { ...payment, remindersWritten: [] }]));
  const reminders = await deps.db.outboxMessage.findMany({
    where: { type: "vendor_payment_due", entityId: { in: [...rows.keys()] }, dispatchState: { not: "superseded" } },
    select: { entityId: true, createdAt: true, dedupeKey: true, subject: true }, orderBy: { id: "asc" },
  });
  for (const message of reminders) {
    const payment = message.entityId && rows.get(message.entityId);
    if (!payment) continue;
    const daysBefore = matchingOffset(payment, message);
    if (daysBefore !== null) payment.remindersWritten.push({ daysBefore, at: message.createdAt });
  }
  return [...rows.values()];
}

/** Check the current terms in one batch. Do no per-order reads for repeat ticks. */
export async function vendorPaymentReminderSweep(deps: Deps): Promise<string[]> {
  const lines: string[] = [];
  if (!deps.config.vendorPaymentReminderDays.length) return lines;
  const directory = await deps.navision.getStaffDirectory();
  const finance = directory.staff.find((member) => member.role === "finance");
  if (!finance) return lines;
  for (const payment of await listVendorPayments(deps)) {
    const reminderDaysBefore = vendorReminderDue(payment, deps.config.vendorPaymentReminderDays);
    if (reminderDaysBefore === null || payment.remindersWritten.some(row => row.daysBefore === reminderDaysBefore)) continue;
    const message = buildVendorPaymentDue(finance, { ...payment, reminderDaysBefore });
    const line = `${payment.poNumber}: vendor payment reminder written (${payment.vendorName}, due in ${payment.daysUntilDue} day${payment.daysUntilDue === 1 ? "" : "s"}).`;
    const queued = await sendDeadlineNotice(deps, message, {
      actor: SYSTEM_ACTOR, action: "vendor_payment_reminder", entityType: "payment", entityId: payment.poNumber, summary: line,
    }, async db => {
      // The ERP snapshot is immutable during this release. Local vendor orders can change at any time.
      if (!payment.poNumber.startsWith("VPO-SPR-")) return true;
      await db.vendorOrder.updateMany({ where: { poNumber: payment.poNumber, status: "released" }, data: { status: "released" } });
      const row = await db.vendorOrder.findUnique({ where: { poNumber: payment.poNumber }, select: { status: true, purchaseJson: true } });
      if (row?.status !== "released" || !row.purchaseJson) return false;
      const order = PurchaseOrderSchema.parse(JSON.parse(row.purchaseJson));
      const [live] = vendorPaymentsDue([order], deps.clock.now(), vendorCalendarDays(deps.config), deps.config.timeZone);
      return !!live && vendorReminderDue(live, deps.config.vendorPaymentReminderDays) === reminderDaysBefore &&
        vendorPaymentKey(live, reminderDaysBefore) === message.dedupeKey;
    });
    if (queued) lines.push(line);
  }
  return lines;
}
