// What: integration tests for story 4: the payment board, proof matching, Confirm paid, reminders to late payers, vendor payments.
// Who calls it: `npm test`.
// To extend: proofs are built on the fly for the order under test, so amounts and references always fit the scenario.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LlmReader } from "@/adapters/extractor/llm";
import { confirmDocumentType, ingestDocument, removeDocument } from "@/services/intake";
import { getOrderOverview } from "@/services/orderDashboard";
import { dispatchNotices } from "@/services/worker";
import { runDueJobs } from "@/services/jobs";
import { listOutbox, sendDraft } from "@/services/outbox";
import {
  confirmPaid,
  draftPaymentReminder,
  editProofFields,
  getPaymentBoard,
  getPaymentDetail,
  getPaymentSummary,
  linkProofToOrder,
  listVendorPayments,
  rewordReminderDraft,
} from "@/services/payments";
import { renderProofOfPayment } from "../../scripts/sample-data/pdfs";
import { exportedOrder } from "../helpers/flows";
import { createWorkspace, FARAH, SAM, readDataFile, type TestWorkspace } from "../helpers/workspace";

let workspace: TestWorkspace;
beforeEach(() => {
  workspace = createWorkspace();
});
afterEach(async () => {
  await workspace.cleanup();
});

/** The clean golden PO exported as ORD-1001: three lines, total USD 2,005.00, PI-1001, customer PO LT-PO-2240. */
const TOTAL = "2,005.00";

async function twoInvoices() {
  const { deps } = workspace;
  const first = await exportedOrder(deps);
  const invoice = await deps.db.order.findUniqueOrThrow({ where: { orderNo: first } });
  const second = "ORD-1002";
  await deps.db.order.create({ data: { ...invoice, orderNo: second, currentPoVersionId: null,
    poNumber: null, piNumber: "PI-1002", totalAmount: "3500.00" } });
  return { deps, first, second };
}

/** A proof of payment arrives and Finance confirms its type. Returns the proof id. */
async function proofArrives(options: { amount?: string; reference?: string; currency?: string; bankReference?: string } = {}): Promise<string> {
  const rendered = await renderProofOfPayment({
    layout: "A",
    payerName: "Lanka Tech Pte Ltd",
    amount: options.amount ?? TOTAL,
    currency: options.currency ?? "USD",
    paymentDate: "2026-11-16",
    reference: options.reference ?? "PI-1001",
    bankReference: options.bankReference ?? "TT-TEST-1",
  });
  const { documentId } = await ingestDocument(workspace.deps, FARAH, { bytes: rendered.bytes, fileName: `proof-${options.bankReference ?? "1"}.pdf`, channel: "whatsapp", sender: "Lanka Tech accounts" });
  const route = await confirmDocumentType(workspace.deps, FARAH, documentId, "proof_of_payment");
  return route.routedId as string;
}

describe("a replacement Navision invoice after Finance has confirmed payment", () => {
  async function replacePi(fields: Record<string, string>) {
    const { deps } = workspace;
    const { documentId } = await ingestDocument(deps, SAM, { bytes: readDataFile("golden/files/po-unknown-customer.pdf"),
      fileName: "replacement.pdf", channel: "upload", sender: null });
    return confirmDocumentType(deps, SAM, documentId, "proforma_invoice", { typedValues: {
      piNumber: "PI-1001", poNumber: "LT-PO-2240", customerName: "Lanka Tech Pte Ltd",
      currency: "USD", totalAmount: TOTAL, ...fields,
    } });
  }

  it.each<Record<string, string>>([{ currency: "SGD" }, { totalAmount: "2006.00" }, { piNumber: "SO-NEW" }])("requires reconciliation for %o", async fields => {
    const { deps, clock } = workspace;
    const orderNo = await exportedOrder(deps);
    const id = (await draftPaymentReminder(deps, FARAH, orderNo))!;
    const proofId = await proofArrives();
    const original = await getPaymentDetail(deps, orderNo);
    await confirmPaid(deps, FARAH, { orderNo, reason: "First bank entry", reviewId: original.reviewId });
    clock.advanceHours(24 * 10);
    expect((await replacePi(fields)).routedId).toBe(orderNo);
    const decision = await getPaymentDetail(deps, orderNo);
    expect(decision).toMatchObject({ state: { status: "review_required", daysWaiting: null }, needsReason: true,
      order: { ...fields, paymentConfirmedBy: null, paymentConfirmedAt: null, paymentConfirmNote: null } });
    const event = await deps.db.auditEvent.findUniqueOrThrow({ where: { id: decision.order.paymentReviewEventId! } });
    expect(JSON.parse(event.oldValue!)).toMatchObject({ paymentConfirmedBy: FARAH.name, paymentConfirmNote: "First bank entry",
      piNumber: "PI-1001", totalAmount: "2005.00", currency: "USD" });
    expect(JSON.parse(event.newValue!)).toMatchObject(fields);
    const summary = await getPaymentSummary(deps);
    expect(summary.tiles).toMatchObject({ awaitingTotals: [], lateCount: 0, paidTodayCount: 0 });
    expect(summary.rows[0].state).toEqual(decision.state);
    expect((await getPaymentBoard(deps)).rows[0].state).toEqual(decision.state);
    expect(await getOrderOverview(deps, orderNo)).toMatchObject({
      result: { status: "awaiting_payment", owner: FARAH.name }, customerUpdate: expect.stringContaining("earlier payment"),
    });
    expect(decision.proofs[0].proof.lockedAt).not.toBeNull();
    await expect(editProofFields(deps, FARAH, { proofId, changes: [{ field: "amount", value: "2006.00" }] })).rejects.toThrow(/earlier confirmation/);
    await expect(removeDocument(deps, FARAH, decision.proofs[0].document.id)).rejects.toThrow(/already confirmed/);
    await expect(draftPaymentReminder(deps, FARAH, orderNo)).rejects.toThrow(/reconcile/);
    await expect(sendDraft(deps, FARAH, id, { subject: "Reminder", body: "Reviewed" })).rejects.toThrow(/reconcile/);
    await expect(confirmPaid(deps, FARAH, { orderNo, reason: "Old form", reviewId: original.reviewId })).rejects.toThrow(/changed/);
    await expect(confirmPaid(deps, FARAH, { orderNo, reason: "", reviewId: decision.reviewId })).rejects.toThrow(/revised invoice/);
    const notices = () => deps.db.outboxMessage.findMany({ where: { orderNo, type: { startsWith: "warehouse_" } }, orderBy: { id: "asc" } });
    expect(await notices()).toMatchObject([{ dispatchState: "superseded" }, { type: "warehouse_payment_hold", dispatchState: "pending" }]);
    await confirmPaid(deps, FARAH, { orderNo, reason: "Reconciled against the bank statement", reviewId: decision.reviewId });
    expect((await getPaymentDetail(deps, orderNo)).state.status).toBe("paid");
    expect(await notices()).toMatchObject([{ dispatchState: "superseded" }, { dispatchState: "superseded" },
      { type: "warehouse_payment_confirmed", body: expect.stringContaining("remaining quantities") }]);
    expect(await deps.db.auditEvent.count({ where: { orderNo, action: "payment_confirmed" } })).toBe(2);
  });

  it("keeps review open when a second revision restores the original amount and proof match", async () => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    await proofArrives();
    await confirmPaid(deps, FARAH, { orderNo, reason: "" });
    await replacePi({ totalAmount: "2100.00" });
    const first = await getPaymentDetail(deps, orderNo);
    await replacePi({ totalAmount: "2005.00" });
    const latest = await getPaymentDetail(deps, orderNo);
    expect(latest.order.paymentReviewEventId).toBe(first.order.paymentReviewEventId);
    expect(latest.proofs[0].match.result).toBe("exact");
    expect(latest.needsReason).toBe(true);
    await expect(confirmPaid(deps, FARAH, { orderNo, reason: "Based on first change", reviewId: first.reviewId })).rejects.toThrow(/changed/);
    await expect(confirmPaid(deps, FARAH, { orderNo, reason: "", reviewId: latest.reviewId })).rejects.toThrow(/revised invoice/);
    expect(await deps.db.outboxMessage.count({ where: { orderNo, type: "warehouse_payment_hold" } })).toBe(1);
  });

  it("keeps the original decision for equivalent totals and refuses conflicting customers", async () => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    await confirmPaid(deps, FARAH, { orderNo, reason: "Bank statement" });
    await replacePi({ totalAmount: "2005", currency: "usd" });
    await expect(replacePi({ customerName: "Different customer", totalAmount: "11.00" })).rejects.toThrow(/different customer/);
    expect(await getPaymentDetail(deps, orderNo)).toMatchObject({ state: { status: "paid" },
      order: { paymentReviewEventId: null, totalAmount: "2005.00" } });
  });
});

describe("payment board", () => {
  it("keeps mobile status, waiting days and totals in sync without loading document contents", async () => {
    const { deps, first, second } = await twoInvoices();
    workspace.clock.advanceHours(8 * 24);
    await proofArrives();
    for (const paid of [false, true]) {
      if (paid) await confirmPaid(deps, FARAH, { orderNo: first, reason: "" });
      const full = await getPaymentBoard(deps);
      const summary = await getPaymentSummary(deps);
      expect(summary.tiles).toEqual(full.tiles);
      const compare = (row: (typeof summary.rows)[number]) => [row.order.orderNo, row.state, row.late];
      expect(summary.rows.map(compare)).toEqual(full.rows.map(compare));
      expect(summary.rows.find(row => row.order.orderNo === second)).toMatchObject({ state: { daysWaiting: 8 }, late: true });
      expect(JSON.stringify(summary)).not.toMatch(/fileKey|readerNote|proofs|TT-TEST/);
    }
  });

  it("uses the fallback only for a missing currency, without rewriting the invoice", async () => {
    const { deps } = workspace;
    deps.config.fallbackCurrency = "SGD";
    const orderNo = await exportedOrder(deps);
    expect((await getPaymentDetail(deps, orderNo)).invoice?.currency).toBe("USD");
    await deps.db.order.update({ where: { orderNo }, data: { currency: null } });
    expect((await getPaymentDetail(deps, orderNo)).invoice?.currency).toBe("SGD");
    expect((await deps.db.order.findUniqueOrThrow({ where: { orderNo } })).currency).toBeNull();
  });

  it("shows an exported order as Awaiting with days waiting taken from the clock", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    let board = await getPaymentBoard(workspace.deps);
    expect(board.rows.map((row) => [row.order.orderNo, row.state.status, row.state.daysWaiting])).toEqual([[orderNo, "awaiting", 0]]);
    expect(board.tiles).toMatchObject({ awaitingCount: 1, proofReceivedCount: 0, paidTodayCount: 0, lateCount: 0 });
    expect(board.tiles.awaitingTotals).toEqual([{ currency: "USD", amount: "2005.00" }]);

    workspace.clock.advanceHours(3 * 24 + 2);
    board = await getPaymentBoard(workspace.deps);
    expect(board.rows[0].state).toEqual({ status: "awaiting", daysWaiting: 3 });

    workspace.clock.advanceHours(5 * 24);
    board = await getPaymentBoard(workspace.deps);
    expect(board.rows[0].late).toBe(true);
    expect(board.tiles.lateCount).toBe(1);
  });

  it("does not list an order that has not been exported", async () => {
    expect((await getPaymentBoard(workspace.deps)).rows).toEqual([]);
  });
});

describe("proof of payment", () => {
  it("keeps the proof attached to its paid invoice even when an older form is submitted", async () => {
    const { deps, first, second } = await twoInvoices();
    const proofId = await proofArrives();
    await confirmPaid(deps, FARAH, { orderNo: first, reason: "" });
    await expect(editProofFields(deps, FARAH, { proofId, changes: [{ field: "reference", value: "PI-1002" }] })).rejects.toThrow(/paid/i);
    await expect(linkProofToOrder(deps, FARAH, { proofId, orderNo: second })).rejects.toThrow(/already|paid/i);
    const { documentId } = await deps.db.paymentProof.findUniqueOrThrow({ where: { id: proofId } });
    await expect(removeDocument(deps, FARAH, documentId)).rejects.toThrow(/already confirmed as paid/);
    await expect(confirmDocumentType(deps, FARAH, documentId, "proforma_invoice")).rejects.toThrow(/already confirmed as paid/);
    expect(await deps.db.document.findUnique({ where: { id: documentId } })).toMatchObject({ confirmedType: "proof_of_payment", routedId: proofId });
    const detail = await getPaymentDetail(deps, first);
    expect(detail.proofs[0]).toMatchObject({ proof: { id: proofId }, data: { reference: "PI-1001" }, edits: [] });
    expect((await getPaymentDetail(deps, second)).state.status).toBe("awaiting");
  });

  it("never treats the amount on a different invoice as clean evidence for a manual link", async () => {
    const { deps, first, second } = await twoInvoices();
    const proofId = await proofArrives({ reference: "UNREADABLE" });
    await linkProofToOrder(deps, FARAH, { proofId, orderNo: second });
    await editProofFields(deps, FARAH, { proofId, changes: [{ field: "reference", value: "PI-1001" }] });
    const detail = await getPaymentDetail(deps, second);
    expect(detail.needsReason).toBe(true);
    expect(detail.proofs[0].match).toMatchObject({ invoice: { orderNo: second }, result: "short" });
    expect(detail.proofs[0].flags.map(flag => flag.code)).toContain("PAYMENT_REFERENCE_NOT_FOUND");
    await expect(confirmPaid(deps, FARAH, { orderNo: second, reason: "" })).rejects.toThrow(/does not match/);
    expect((await getPaymentDetail(deps, first)).state.status).toBe("awaiting");
    expect(await listOutbox(deps, { type: "warehouse_payment_confirmed" })).toHaveLength(0);
  });

  it("rolls back the entire correction when one field is invalid", async () => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    const proofId = await proofArrives();
    await expect(editProofFields(deps, FARAH, { proofId, changes: [
      { field: "amount", value: "7.00" }, { field: "unknown", value: "bad" },
    ] })).rejects.toThrow(/not a field/);
    expect((await getPaymentDetail(deps, orderNo)).proofs[0]).toMatchObject({ data: { amount: TOTAL }, edits: [] });
  });

  it("is matched to the PI by its reference and makes the order Proof received, not Paid", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    await proofArrives();
    const detail = await getPaymentDetail(workspace.deps, orderNo);
    expect(detail.state.status).toBe("proof_received");
    expect(detail.proofs).toHaveLength(1);
    expect(detail.proofs[0]).toMatchObject({ summary: "Exact match", flags: [] });
    expect(detail.proofs[0].data).toMatchObject({ amount: TOTAL, currency: "USD", reference: "PI-1001" });
    expect(detail.needsReason).toBe(false);
    expect((await workspace.deps.db.order.findUnique({ where: { orderNo } }))?.paymentConfirmedAt).toBeNull();
  });

  it.each([
    ["short", "1,966.60", "Short by 38.40", "PAYMENT_SHORT"],
    ["over", "2,100.00", "Over by 95.00", "PAYMENT_OVER"],
  ])("a %s payment needs a reason before Finance can confirm", async (_name, amount, summary, code) => {
    const orderNo = await exportedOrder(workspace.deps);
    await proofArrives({ amount });
    const detail = await getPaymentDetail(workspace.deps, orderNo);
    expect(detail.proofs[0].summary).toBe(summary);
    expect(detail.proofs[0].flags.map((flag) => flag.code)).toEqual([code]);
    expect(detail.needsReason).toBe(true);

    await expect(confirmPaid(workspace.deps, FARAH, { orderNo, reason: "" })).rejects.toThrow(/does not match the proforma invoice exactly/);
    await confirmPaid(workspace.deps, FARAH, { orderNo, reason: "Difference agreed with the customer by phone" });
    const after = await getPaymentDetail(workspace.deps, orderNo);
    expect(after.state.status).toBe("paid");
    expect(after.order.paymentConfirmNote).toBe("Difference agreed with the customer by phone");
    // The finding on the proof now shows who accepted it and why.
    expect(after.proofs[0].flags[0].decision).toMatchObject({ kind: "override", byName: "Farah Lim", reason: "Difference agreed with the customer by phone" });
  });

  it("with a reference that names nothing stays unmatched until Finance links it by hand", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    const proofId = await proofArrives({ reference: "OUR-REF-7781" });
    let board = await getPaymentBoard(workspace.deps);
    expect(board.rows[0].state.status).toBe("awaiting");
    expect(board.unmatched.map((proof) => proof.match.flags[0].code)).toEqual(["PAYMENT_REFERENCE_NOT_FOUND"]);

    await expect(linkProofToOrder(workspace.deps, SAM, { proofId, orderNo })).rejects.toThrow(/Only Finance/);
    await linkProofToOrder(workspace.deps, FARAH, { proofId, orderNo });
    board = await getPaymentBoard(workspace.deps);
    expect(board.unmatched).toEqual([]);
    const detail = await getPaymentDetail(workspace.deps, orderNo);
    expect(detail.state.status).toBe("proof_received");
    expect(detail.proofs[0].proof.linkedBy).toBe("Farah Lim");
    // The amount fits, but the reference did not: confirming still needs a reason.
    expect(detail.proofs[0].match.result).toBe("exact");
    expect(detail.needsReason).toBe(true);
  });

  it("is flagged as a duplicate when the same reference and amount arrive a second time", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    await proofArrives({ bankReference: "TT-A" });
    await proofArrives({ bankReference: "TT-B" });
    const detail = await getPaymentDetail(workspace.deps, orderNo);
    expect(detail.proofs.map((proof) => proof.flags.map((flag) => flag.code))).toEqual([[], ["PAYMENT_DUPLICATE"]]);
    // The first proof is clean, so no reason is needed to confirm.
    expect(detail.needsReason).toBe(false);
    await confirmPaid(workspace.deps, FARAH, { orderNo, reason: "", reviewId: detail.reviewId });
    expect(await workspace.deps.db.flagDecision.count({ where: { flagCode: "PAYMENT_DUPLICATE" } })).toBe(0);
  });

  it("is matched again after Finance corrects a value, with the correction in the audit log", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    const proofId = await proofArrives({ amount: "2,050.00" });
    expect((await getPaymentDetail(workspace.deps, orderNo)).proofs[0].summary).toBe("Over by 45.00");

    await expect(editProofFields(workspace.deps, SAM, { proofId, changes: [{ field: "amount", value: TOTAL }] })).rejects.toThrow(/Only Finance/);
    expect(await editProofFields(workspace.deps, FARAH, { proofId, changes: [{ field: "amount", value: TOTAL }] })).toBe(1);
    const detail = await getPaymentDetail(workspace.deps, orderNo);
    expect(detail.proofs[0].summary).toBe("Exact match");
    expect(detail.proofs[0].edits[0]).toMatchObject({ field: "amount", oldValue: "2,050.00", newValue: TOTAL, actorName: "Farah Lim" });
  });
});

describe("Confirm paid", () => {
  it("requires a fresh review even when a stale form supplied an override reason", async () => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    const proofId = await proofArrives({ amount: "2,003.00" });
    const { reviewId } = await getPaymentDetail(deps, orderNo);
    await editProofFields(deps, FARAH, { proofId, changes: [{ field: "amount", value: "15.00" }] });
    const reason = "Bank statement checked against the original document";
    await expect(confirmPaid(deps, FARAH, { orderNo, reviewId, reason })).rejects.toThrow(/evidence changed/);
    expect(await listOutbox(deps, { type: "warehouse_payment_confirmed" })).toHaveLength(0);
    const refreshed = await getPaymentDetail(deps, orderNo);
    await confirmPaid(deps, FARAH, { orderNo, reviewId: refreshed.reviewId, reason });
    expect(await listOutbox(deps, { type: "warehouse_payment_confirmed" })).toHaveLength(1);
  });

  it("checks the committed evidence if another reviewer corrects it before confirmation", async () => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    const proofId = await proofArrives();
    const directory = await deps.navision.getStaffDirectory();
    deps.navision.getStaffDirectory = async () => {
      await editProofFields(deps, FARAH, { proofId, changes: [{ field: "amount", value: "5.00" }] });
      return directory;
    };
    await expect(confirmPaid(deps, FARAH, { orderNo, reason: "" })).rejects.toThrow(/does not match|changed/);
    expect((await getPaymentDetail(deps, orderNo)).state.status).toBe("proof_received");
    expect(await deps.db.auditEvent.count({ where: { action: "payment_confirmed" } })).toBe(0);
    expect(await listOutbox(deps, { type: "warehouse_payment_confirmed" })).toHaveLength(0);
  });
  it("records who confirmed and when, and notifies the warehouse", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    await proofArrives();
    workspace.clock.advanceHours(26);
    await confirmPaid(workspace.deps, FARAH, { orderNo, reason: "" });

    const order = await workspace.deps.db.order.findUnique({ where: { orderNo } });
    expect(order).toMatchObject({ paymentConfirmedBy: "Farah Lim" });
    expect(order?.paymentConfirmedAt?.toISOString()).toBe(workspace.clock.now().toISOString());

    const [message] = await listOutbox(workspace.deps, { type: "warehouse_payment_confirmed" });
    expect(message).toMatchObject({ toName: "Warehouse team", toAddress: "warehouse@spectra.example", orderNo, channel: "chat" });
    expect(message.body).toContain("can be packed");

    const board = await getPaymentBoard(workspace.deps);
    expect(board.rows[0].state).toEqual({ status: "paid", daysWaiting: 1 });
    expect(board.tiles.paidTodayCount).toBe(1);
  });

  it("without any proof needs Finance to say how they know", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    await expect(confirmPaid(workspace.deps, FARAH, { orderNo, reason: "" })).rejects.toThrow(/no proof of payment/);
    await confirmPaid(workspace.deps, FARAH, { orderNo, reason: "Seen on the bank statement of 16 Nov" });
    expect((await getPaymentDetail(workspace.deps, orderNo)).state.status).toBe("paid");
  });

  it("cannot be done twice", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    await proofArrives();
    await confirmPaid(workspace.deps, FARAH, { orderNo, reason: "" });
    await expect(confirmPaid(workspace.deps, FARAH, { orderNo, reason: "" })).rejects.toThrow(/already confirmed as paid/);
    expect(await listOutbox(workspace.deps, { type: "warehouse_payment_confirmed" })).toHaveLength(1);
  });
});

describe("payment reminders for late payers", () => {
  it.each(["paid", "cancelled", "amended"])("refuses a stale draft once the invoice is %s", async change => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    const id = (await draftPaymentReminder(deps, FARAH, orderNo))!;
    const contents = { subject: "Check", body: "Check the invoice" };
    await expect(sendDraft(deps, SAM, id, contents)).rejects.toThrow(/Only Finance/);
    if (change === "paid") await confirmPaid(deps, FARAH, { orderNo, reason: "Statement checked" });
    else await deps.db.order.update({ where: { orderNo }, data: change === "cancelled" ? { status: "cancelled" } : { totalAmount: "20050.00" } });
    await expect(sendDraft(deps, FARAH, id, contents)).rejects.toThrow(/paid|open|changed/);
    expect(await deps.db.outboxMessage.findUnique({ where: { id } })).toMatchObject({ status: "draft", dispatchState: "draft" });
    expect(await deps.db.auditEvent.count({ where: { action: "payment_reminder_sent" } })).toBe(0);
  });

  it("does not dispatch a draft if the approval audit cannot be saved", async () => {
    const { deps } = workspace;
    const orderNo = await exportedOrder(deps);
    const id = (await draftPaymentReminder(deps, FARAH, orderNo))!;
    await deps.db.$executeRawUnsafe("CREATE TRIGGER fail_dispatch BEFORE INSERT ON AuditEvent WHEN NEW.action='payment_reminder_sent' BEGIN SELECT RAISE(ABORT, 'offline'); END");
    let deliveries = 0;
    deps.notifier.deliver = async () => { deliveries++; };
    await expect(sendDraft(deps, FARAH, id, { subject: "Reviewed reminder", body: "Reviewed text" })).rejects.toThrow();
    expect(deliveries).toBe(0);
    expect(await deps.db.outboxMessage.findUnique({ where: { id } })).toMatchObject({ status: "draft", sentAt: null });
  });

  it("drafts from the template, lets Finance edit, and only counts as sent after Finance clicks Send", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    workspace.clock.advanceHours(9 * 24);
    const messageId = (await draftPaymentReminder(workspace.deps, FARAH, orderNo)) as number;
    let [draft] = await listOutbox(workspace.deps, { type: "customer_payment_reminder" });
    expect(draft).toMatchObject({ status: "draft", toName: "Lanka Tech Pte Ltd", toAddress: "orders@lankatech.example", sentAt: null });
    expect(draft.body).toContain("USD 2,005.00");
    expect(draft.body).toContain("PI-1001");
    expect(draft.body).toContain("9 days");

    await expect(sendDraft(workspace.deps, FARAH, messageId, { subject: "", body: "x" })).rejects.toThrow(/subject and a text/);
    await sendDraft(workspace.deps, FARAH, messageId, { subject: "Payment reminder for PI-1001", body: `${draft.body}\n\nP.S. Thank you.` });
    [draft] = await listOutbox(workspace.deps, { type: "customer_payment_reminder" });
    expect(draft).toMatchObject({ status: "sent", sentBy: "Farah Lim" });
    expect(draft.body).toContain("P.S. Thank you.");
    await expect(sendDraft(workspace.deps, FARAH, messageId, { subject: "again", body: "again" })).rejects.toThrow(/already sent/);
  });

  it("is drafted automatically once when an order becomes late, and never sent automatically", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    // The unpaid order also gets a ship-date alert as its promised date comes near (story 6, tested in orderDashboard.test.ts).
    const reminderLines = async (): Promise<string[]> => (await runDueJobs(workspace.deps)).lines.filter((line) => line.includes("payment reminder"));
    workspace.clock.advanceHours(6 * 24);
    expect(await reminderLines()).toEqual([]);
    workspace.clock.advanceHours(2 * 24);
    expect(await reminderLines()).toEqual([`${orderNo}: payment reminder drafted for Finance to review (8 days waiting).`]);
    workspace.clock.advanceHours(24);
    expect(await reminderLines()).toEqual([]);
    const drafts = await listOutbox(workspace.deps, { type: "customer_payment_reminder" });
    expect(drafts.map((draft) => draft.status)).toEqual(["draft"]);
  });

  it("can only be drafted by Finance, and not for a paid order", async () => {
    const orderNo = await exportedOrder(workspace.deps);
    await expect(draftPaymentReminder(workspace.deps, SAM, orderNo)).rejects.toThrow(/Only Finance/);
    await confirmPaid(workspace.deps, FARAH, { orderNo, reason: "Seen on the bank statement" });
    await expect(draftPaymentReminder(workspace.deps, FARAH, orderNo)).rejects.toThrow(/already paid/);
  });

  describe("rewording by an LLM (optional)", () => {
    function withLlm(answer: unknown) {
      const llm: LlmReader = { readStructured: async <T>() => answer as T | null };
      return { ...workspace.deps, llm };
    }

    it("is refused when no LLM is configured", async () => {
      const orderNo = await exportedOrder(workspace.deps);
      const messageId = (await draftPaymentReminder(workspace.deps, FARAH, orderNo)) as number;
      await expect(rewordReminderDraft(workspace.deps, FARAH, messageId)).rejects.toThrow(/AI rewriting is disabled/);
    });

    it("does not overwrite a draft edited during an AI request", async () => {
      const orderNo = await exportedOrder(workspace.deps);
      const id = (await draftPaymentReminder(workspace.deps, FARAH, orderNo)) as number;
      const { db } = workspace.deps;
      const { body } = await db.outboxMessage.findUniqueOrThrow({ where: { id } });
      const llm: LlmReader = { readStructured: async <T>() => {
        await db.outboxMessage.update({ where: { id }, data: { body: "Edited by Finance" } });
        return { text: body } as T;
      } };
      await expect(rewordReminderDraft({ ...workspace.deps, llm }, FARAH, id)).rejects.toThrow(/draft changed/);
      expect((await db.outboxMessage.findUniqueOrThrow({ where: { id } })).body).toBe("Edited by Finance");
    });

    it.each([
      ["USD", "SGD"], ["PI-1001", "PI-10010"], ["2,005.00", "12,005.00"], ["LT-PO-2240", "LT-PO-2241"], ["0 days", "5 days"],
    ])("rejects a rewrite which changes %s to %s", async (before, after) => {
      const { deps } = workspace;
      const orderNo = await exportedOrder(deps);
      const id = (await draftPaymentReminder(deps, FARAH, orderNo))!;
      const { body } = await deps.db.outboxMessage.findUniqueOrThrow({ where: { id } });
      await expect(rewordReminderDraft(withLlm({ text: body.replace(before, after) }), FARAH, id)).rejects.toThrow(/reworded text was not used/);
      expect((await deps.db.outboxMessage.findUniqueOrThrow({ where: { id } })).body).toBe(body);
    });

    it("does not save a rewrite after another reviewer confirms payment", async () => {
      const { deps } = workspace;
      const orderNo = await exportedOrder(deps);
      const id = (await draftPaymentReminder(deps, FARAH, orderNo))!;
      const { body } = await deps.db.outboxMessage.findUniqueOrThrow({ where: { id } });
      const llm: LlmReader = { readStructured: async <T>() => {
        await confirmPaid(deps, FARAH, { orderNo, reason: "Statement checked by Finance" });
        return { text: body.replace("Dear", "Hello") } as T;
      } };
      await expect(rewordReminderDraft({ ...deps, llm }, FARAH, id)).rejects.toThrow(/paid/);
      expect((await deps.db.outboxMessage.findUniqueOrThrow({ where: { id } })).body).toBe(body);
    });

    it("accepts new wording that keeps every fact, and it stays a draft", async () => {
      const orderNo = await exportedOrder(workspace.deps);
      const messageId = (await draftPaymentReminder(workspace.deps, FARAH, orderNo)) as number;
      const reworded =
        "Dear Lanka Tech Pte Ltd,\n\nWe hope you are well. Our records show that USD 2,005.00 for proforma invoice PI-1001 (your PO LT-PO-2240) has been open for 0 days. " +
        "We will pack and ship as soon as payment is confirmed. If you have paid already, kindly send us the proof of payment.\n\nWith thanks,\nFarah Lim\nSpectra Innovations";
      await rewordReminderDraft(withLlm({ text: reworded }), FARAH, messageId);
      const [draft] = await listOutbox(workspace.deps, { type: "customer_payment_reminder" });
      expect(draft.body).toBe(reworded);
      expect(draft.status).toBe("draft");
    });

    it.each([
      ["changes the amount", { text: "Dear Lanka Tech Pte Ltd, please pay USD 2,500.00 for PI-1001 today. It has been outstanding and we must insist. Regards, Farah Lim, Spectra Innovations. Thank you for your prompt attention to this." }],
      ["drops the PI number", { text: "Dear Lanka Tech Pte Ltd, please pay USD 2,005.00 for your invoice. It has been outstanding and we kindly ask you to settle it. Regards, Farah Lim, Spectra Innovations. Thank you very much." }],
      ["returns nothing", null],
      ["returns the wrong shape", { message: "hello" }],
    ])("keeps the template when the model %s", async (_name, answer) => {
      const orderNo = await exportedOrder(workspace.deps);
      const messageId = (await draftPaymentReminder(workspace.deps, FARAH, orderNo)) as number;
      const [before] = await listOutbox(workspace.deps, { type: "customer_payment_reminder" });
      await expect(rewordReminderDraft(withLlm(answer), FARAH, messageId)).rejects.toThrow(/reworded text was not used/);
      const [after] = await listOutbox(workspace.deps, { type: "customer_payment_reminder" });
      expect(after.body).toBe(before.body);
    });
  });
});

describe("vendor payment calendar", () => {
  /** Replaces the purchase orders in the workspace's Navision folder with one unpaid PO due on the given date. */
  function onePurchaseOrderDue(paymentDueDate: string, paid = false): void {
    const file = path.join(workspace.navisionDir, "purchaseOrders.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.purchaseOrders = [{ ...data.purchaseOrders[0], poNumber: "PO-5001", vendorName: "Alpha Supply", paymentDueDate, paid, totalAmount: "20200.00" }];
    writeFileSync(file, JSON.stringify(data));
  }

  it("lists payments due within seven days, from the purchase orders in Navision", async () => {
    onePurchaseOrderDue("2026-11-20"); // the test's "now" is Monday 16 Nov
    expect((await listVendorPayments(workspace.deps)).map((payment) => [payment.poNumber, payment.vendorName, payment.amount, payment.daysUntilDue])).toEqual([
      ["PO-5001", "Alpha Supply", "20200.00", 4],
    ]);
    onePurchaseOrderDue("2026-11-30");
    expect(await listVendorPayments(workspace.deps)).toEqual([]);
  });

  it("honours longer windows, due-date reminders and pausing the schedule", async () => {
    onePurchaseOrderDue("2026-11-28");
    const { deps } = workspace;
    deps.config.vendorPaymentReminderDays = [12, 0];
    expect((await listVendorPayments(deps))[0].daysUntilDue).toBe(12);
    expect((await runDueJobs(deps)).lines).toHaveLength(1);
    expect((await runDueJobs(deps)).lines).toEqual([]);
    workspace.clock.advanceHours(12 * 24);
    deps.config.vendorPaymentReminderDays = [];
    expect((await runDueJobs(deps)).lines).toEqual([]);
    deps.config.vendorPaymentReminderDays = [0];
    expect((await runDueJobs(deps)).lines).toHaveLength(1);
    expect((await listVendorPayments(deps))[0].remindersWritten.map(row => row.daysBefore)).toEqual([12, 0]);
  });

  it("checks pending vendor reminders against fresh ERP data and the current business day after a restart", async () => {
    const { deps, clock } = workspace;
    const delivered: number[] = [];
    const worker = { ...deps, config: { ...deps.config, notifier: { kind: "ses" as const, region: "ap-southeast-1" } },
      notifier: { send: deps.notifier.send.bind(deps.notifier), deliver: async (id: number) => { delivered.push(id); } } };
    const latest = async () => (await listOutbox(deps, { type: "vendor_payment_due" }))[0];
    onePurchaseOrderDue("2026-11-19");
    await runDueJobs(deps);
    onePurchaseOrderDue("2026-11-19", true);
    await dispatchNotices(worker);
    expect(delivered).toEqual([]);
    expect(await latest()).toMatchObject({ dispatchState: "superseded", dedupeKey: null });

    onePurchaseOrderDue("2026-11-19");
    await runDueJobs(deps);
    const old = await latest();
    expect(old.body).toContain("in 3 days");
    clock.advanceHours(24);
    await dispatchNotices(worker);
    expect(delivered).toEqual([]);
    await runDueJobs(deps);
    const updated = await latest();
    expect(updated.id).not.toBe(old.id);
    expect(updated.body).toContain("in 2 days");
    const key = "application.vendorPaymentReminderDays";
    await deps.db.appSetting.create({ data: { key, value: "[]" } });
    await dispatchNotices(worker);
    expect(delivered).toEqual([]);
    expect((await latest()).dispatchState).toBe("superseded");

    await deps.db.appSetting.delete({ where: { key } });
    await runDueJobs(deps);
    await dispatchNotices(worker);
    expect(delivered).toEqual([(await latest()).id]);
  });

  it("does not credit a prior reminder to a changed Navision deadline or amount", async () => {
    const { deps } = workspace;
    onePurchaseOrderDue("2026-11-19");
    await runDueJobs(deps);
    const [initial] = await listOutbox(deps, { type: "vendor_payment_due" });
    // An unchanged reminder from the previous release still counts.
    await deps.db.outboxMessage.update({ where: { id: initial.id },
      data: { dedupeKey: "vendor-payment:PO-5001:3d", dispatchState: "accepted", deliveredAt: workspace.clock.now() } });
    expect((await runDueJobs(deps)).lines).toEqual([]);
    onePurchaseOrderDue("2026-11-18");
    expect((await listVendorPayments(deps))[0].remindersWritten).toEqual([]);
    expect((await runDueJobs(deps)).lines).toHaveLength(1);
    const file = path.join(workspace.navisionDir, "purchaseOrders.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.purchaseOrders[0].totalAmount = "25000.00";
    writeFileSync(file, JSON.stringify(data));
    expect((await listVendorPayments(deps))[0].remindersWritten).toEqual([]);
    expect((await runDueJobs(deps)).lines).toHaveLength(1);
    expect((await runDueJobs(deps)).lines).toEqual([]);
    expect((await listVendorPayments(deps))[0].remindersWritten).toHaveLength(1);
    const reminders = await listOutbox(deps, { type: "vendor_payment_due" });
    expect(reminders).toHaveLength(3);
    expect(reminders[0].subject).toContain("25,000.00");
    expect(reminders[2].dispatchState).toBe("accepted");
  });

  it("writes a reminder three days before and one day before the due date, each only once", async () => {
    onePurchaseOrderDue("2026-11-20");
    expect((await runDueJobs(workspace.deps)).lines).toEqual([]); // four days out: nothing yet

    workspace.clock.advanceHours(24); // Tuesday: three days out
    expect((await runDueJobs(workspace.deps)).lines).toEqual(["PO-5001: vendor payment reminder written (Alpha Supply, due in 3 days)."]);
    expect((await runDueJobs(workspace.deps)).lines).toEqual([]);

    workspace.clock.advanceHours(24); // Wednesday: two days out, the three-day reminder already went
    expect((await runDueJobs(workspace.deps)).lines).toEqual([]);

    workspace.clock.advanceHours(24); // Thursday: one day out
    expect((await runDueJobs(workspace.deps)).lines).toEqual(["PO-5001: vendor payment reminder written (Alpha Supply, due in 1 day)."]);

    const reminders = await listOutbox(workspace.deps, { type: "vendor_payment_due" });
    expect(reminders).toHaveLength(2);
    expect(reminders[0]).toMatchObject({ toName: "Farah Lim" });
    expect(reminders[0].body).toContain("USD 20,200.00 to Alpha Supply for PO-5001 is due on 20 Nov 2026 (in 1 day)");
    expect((await listVendorPayments(workspace.deps))[0].remindersWritten.map((reminder) => reminder.daysBefore)).toEqual([3, 1]);
  });

  it("writes no reminder for a purchase order that is already paid", async () => {
    onePurchaseOrderDue("2026-11-17", true);
    expect((await runDueJobs(workspace.deps)).lines).toEqual([]);
    expect(await listVendorPayments(workspace.deps)).toEqual([]);
  });
});
