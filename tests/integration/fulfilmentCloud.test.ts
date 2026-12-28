import { execFileSync } from "node:child_process";
import { PDFDocument } from "pdf-lib";
import { readReceipt } from "@/services/processing";
import { businessDate, shiftDate } from "@/domain/time";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCognito, identityConfig } from "@/adapters/cognito";
import { documentDueAlertSweep, findOrCreateShipment, getShipment, listShipments, resolveShipmentTarget,
  recordResolution, reopenFinding, shipmentReviewVersion, ShipmentReviewConflict } from "@/services/shipments";
import { purchaseForReview, reviewPurchase, recordArrival } from "@/services/purchasing";
import { StoredGateway, importSnapshot, snapshotSchema } from "@/adapters/navision/storedGateway";
import { buildDeps, type Deps } from "@/services/deps";
import { listApprovedExports, readApprovedExport } from "@/services/approvedExports";
import { addStaff, changeRole, changeStaff, createRole, resetStaffPassword, savePermissions, setApprovers } from "@/services/staffAdmin";
import { withApplicationSettings } from "@/services/applicationSettings";
import { runDueJobs } from "@/services/jobs";
import { confirmPaid, draftPaymentReminder, editProofFields, getPaymentDetail, getPaymentSummary, linkProofToOrder, listVendorPayments, vendorPaymentReminderSweep } from "@/services/payments";
import { sendDraft } from "@/services/outbox";
import { renderProofOfPayment } from "../../scripts/sample-data/pdfs";
import { appealSpr, createSpr, decideSpr, getSpr, latestApprovalTokenFromOutbox, listSprJobs, submitSpr } from "@/services/spr";
import { getFulfilment, recordDelivery } from "@/services/fulfilment";
import { confirmDocumentType, ingestDocument, parseDocumentType } from "@/services/intake";
import { editField } from "@/services/poEdit";
import { approveAndExport, approveCancellation, buildCancellationPreview, buildExportPreview } from "@/services/poExport";
import { captureCustomerPo, exportedOrder, setShipDate } from "../helpers/flows";
import { createWorkspace, FARAH, PETER, PRIYA, SAM, readDataFile, type TestWorkspace } from "../helpers/workspace";

// CI runs these same checks on a dedicated MySQL service. Never take the app's DATABASE_URL.
const mysql = process.env.ORDERFLOW_TEST_DATABASE_URL;
function migrate() {
  if (!mysql) return;
  const url = new URL(mysql);
  if (url.protocol !== "mysql:" || url.hostname !== "127.0.0.1" || !url.port || url.username !== "orderflow_test" ||
      !/^\/orderflow_ci(_[a-z0-9]+)?$/.test(url.pathname) || url.search || url.hash) {
    throw new Error("Only an isolated loopback orderflow_ci test database is allowed.");
  }
  execFileSync("node_modules/.bin/prisma", ["migrate", "deploy", "--config", "prisma.mysql.config.ts"], {
    env: { ...process.env, DATABASE_URL: mysql }, stdio: "pipe",
  });
}

describe(mysql ? "MySQL fulfilment" : "SQLite fulfilment", () => {
  let workspace: TestWorkspace;
  let deps: Deps;
  const sales = { ...SAM, id: "sam" };
  const auth = createCognito(identityConfig({ AUTH_MODE: "cognito", COGNITO_CLIENT_ID: "web", COGNITO_POOL_ID: "ap-southeast-1_abc",
    COGNITO_DOMAIN: "https://test.auth.ap-southeast-1.amazoncognito.com" }, "http://localhost:3230")!);
  beforeAll(async () => {
    migrate();
    workspace = createWorkspace();
    deps = mysql ? buildDeps({ ...workspace.deps.config, databaseUrl: mysql }, workspace.clock) : workspace.deps;
    if (await deps.db.order.count()) throw new Error("Use a fresh, disposable test database.");
    const snapshot = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    await importSnapshot(deps.db, snapshot);
    deps.navision = new StoredGateway(deps.db, deps.files);
  });
  afterAll(async () => {
    if (mysql) await deps?.db.$disconnect();
    await workspace?.cleanup();
  });

  it("protects active assignments and applies directory changes without modifying the reference snapshot", async () => {
    const actor = { id: "alex", name: "Alex", role: "admin" } as const;
    const role = await createRole(deps, actor, { name: "Regional purchasing", workflow: "purchase" });
    const profile = { name: "Regional buyer", email: "region@example.org", role: role.id };
    const provider = { ...auth, resetPassword: vi.fn(async () => "reset" as const), enroll: vi.fn(async (username: string) => ({ issuer: auth.config.issuer, subject: "region", username })) };
    const secured = { ...deps, auth: provider };
    const admin = { issuer: auth.config.issuer, subject: "admin", username: "alex", staffId: "alex",
      name: "Alex", email: "alex@example.org", role: "admin", validFrom: new Date(0) };
    await deps.db.staffBinding.create({ data: admin });
    const id = await addStaff(secured, actor, { ...profile, username: "region", mode: "link" });
    const member = async () => (await deps.navision.getStaffDirectory()).staff.find(m => m.id === id);
    expect(await member()).toMatchObject({ name: profile.name, role: "purchase", roleId: role.id });
    await expect(changeRole(secured, actor, role, "delete")).rejects.toThrow(/Reassign/);
    await expect(setApprovers(secured, actor, id, id)).rejects.toThrow(/different active/);
    await deps.db.shipment.create({ data: { shipmentNo: "TEST-ASSIGNED", direction: "inbound", reference: "REGION",
      partyName: "Vendor", assigneeName: profile.name, createdAt: new Date() } });
    await expect(changeStaff(secured, actor, { id, revision: 1 }, "disable")).rejects.toThrow(/shipments/);
    const access = (await withApplicationSettings(deps)).config.roleAccess;
    await expect(savePermissions(secured, actor, { ...access, [role.id]: ["orders"] })).rejects.toThrow(/shipments/);
    await changeStaff(secured, actor, { id, revision: 1 }, { ...profile, name: "Updated buyer" });
    const shipment = await deps.db.shipment.delete({ where: { shipmentNo: "TEST-ASSIGNED" } });
    expect(shipment.assigneeName).toBe("Updated buyer");
    const attempt = () => resetStaffPassword(secured, actor, { id, revision: 2 });
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(provider.resetPassword).toHaveBeenCalledTimes(1);
    await changeStaff(secured, actor, { id, revision: 3 }, "disable");
    expect(await member()).toBeUndefined();
    await expect(changeRole(secured, actor, role, "delete")).rejects.toThrow(/Reassign/);
    await changeStaff(secured, actor, { id, revision: 4 }, "remove");
    await changeRole(secured, actor, role, "delete");
    // Availability belongs to a person, even when the primary and alternate swap.
    const before = await deps.navision.getStaffDirectory();
    const pair = [before.approverId, before.standInId];
    for (const staffId of pair) {
      const user = before.staff.find(m => m.id === staffId)!;
      await deps.db.staffBinding.create({ data: { ...admin, staffId, username: staffId, subject: staffId, role: "approver",
        name: user.name, email: user.email } });
    }
    const key = "spr.approverAway";
    await deps.db.appSetting.create({ data: { key, value: "true" } });
    await setApprovers(secured, actor, before.standInId, before.approverId);
    expect((await deps.navision.getStaffDirectory()).approverId).toBe(before.standInId);
    expect(await deps.db.appSetting.findUnique({ where: { key } })).toBeNull();
    await expect(changeStaff(secured, actor, { id: before.standInId, revision: 1 }, "disable")).rejects.toThrow(/SPR routing/);
    await setApprovers(secured, actor, before.approverId, before.standInId);
    expect(await deps.db.appSetting.findUnique({ where: { key } })).toMatchObject({ value: "true" });
    await deps.db.appSetting.deleteMany({ where: { key: { in: [key, "directory.approverId", "directory.standInId"] } } });
    await deps.db.staffBinding.deleteMany({ where: { staffId: { in: [...pair, "alex"] } } });
    await expect(createRole(secured, actor, { name: "Stale admin", workflow: "admin" })).rejects.toThrow(/access has changed/);
  });

  it("serializes two confirmations of the same document without creating a duplicate order", async () => {
    const { documentId } = await ingestDocument(deps, sales, { bytes: readDataFile("golden/files/po-clean-b.pdf"),
      fileName: "duplicate-retry.pdf", channel: "upload", sender: null });
    const submit = () => confirmDocumentType(deps, sales, documentId, "customer_po", { firstConfirmationOnly: true });
    const [first, retry] = await Promise.all([submit(), submit()]);
    expect(first.routedId).toMatch(/^ORD-/);
    expect(retry.routedId).toBe(first.routedId);
    expect(await deps.db.poVersion.count({ where: { documentId } })).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { entityId: documentId, action: "type_confirmed" } })).toBe(1);
    expect(await deps.db.order.count()).toBe(1);
  });

  it("serializes Finance reviews and never releases a stale or second warehouse notice", async () => {
    const orderNo = "SO-FINANCE-1025";
    const now = deps.clock.now();
    const finance = { ...FARAH, id: "farah" };
    await deps.db.order.create({ data: {
      orderNo, status: "open", receivedAt: now, createdAt: now, customerName: "Lanka Tech Pte Ltd",
      piNumber: orderNo, piIssuedAt: now, exportedAt: now, paymentTerms: "advance", currency: "USD", totalAmount: "85.00",
    } });
    const draftId = (await draftPaymentReminder(deps, finance, orderNo))!;
    const { bytes } = await renderProofOfPayment({ layout: "A", payerName: "Lanka Tech Pte Ltd",
      amount: "8.50", currency: "USD", paymentDate: "2026-11-16", reference: "WIRE-UNKNOWN", bankReference: "TT-1042" });
    const { documentId } = await ingestDocument(deps, finance, { bytes, fileName: "transfer.pdf", channel: "upload", sender: null });
    const proofId = (await confirmDocumentType(deps, finance, documentId, "proof_of_payment")).routedId!;
    await linkProofToOrder(deps, finance, { proofId, orderNo });
    const previous = await getPaymentDetail(deps, orderNo);
    await editProofFields(deps, finance, { proofId, changes: [{ field: "reference", value: orderNo }, { field: "amount", value: "85.00" }] });
    await expect(confirmPaid(deps, finance, { orderNo, reason: "Earlier statement", reviewId: previous.reviewId })).rejects.toThrow(/evidence changed/);
    const detail = await getPaymentDetail(deps, orderNo);
    expect(detail.needsReason).toBe(false);
    const confirm = () => confirmPaid(deps, finance, { orderNo, reason: "", reviewId: detail.reviewId });
    const attempts = await Promise.allSettled([confirm(), confirm()]);
    expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
    await expect(editProofFields(deps, finance, { proofId, changes: [{ field: "amount", value: "8.50" }] })).rejects.toThrow(/paid/);
    await expect(sendDraft(deps, finance, draftId, { subject: "Review", body: "Review" })).rejects.toThrow(/paid/);
    expect((await getPaymentSummary(deps)).rows.find(row => row.order.orderNo === orderNo)?.state.status).toBe("paid");
    expect(await deps.db.outboxMessage.count({ where: { orderNo, type: "warehouse_payment_confirmed" } })).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { orderNo, action: "payment_confirmed" } })).toBe(1);
  });

  it("merges a partial ERP receipt with one concurrent arrival on both the board and detail page", async () => {
    const buyer = { ...PETER, id: "peter" };
    const target = await resolveShipmentTarget(deps, "PO-9101");
    const { shipment } = await findOrCreateShipment(deps, buyer, target!);
    expect((await getShipment(deps, shipment.shipmentNo)).goodsReceipt?.lines[0].receivedQty).toBe(95);
    const request = { id: randomUUID(), shipmentNo: shipment.shipmentNo, quantity: 5, itemNo: "PC-4402" };
    const receive = () => recordArrival({ ...deps, auth }, buyer, request);
    await Promise.all([receive(), receive()]);
    const detail = await getShipment(deps, shipment.shipmentNo);
    const board = await listShipments(deps);
    expect(detail.goodsReceipt?.lines).toEqual([{ itemNo: "PC-4402", importedQty: 95, recordedQty: 5, receivedQty: 100 }]);
    expect(board.find(row => row.shipment.shipmentNo === shipment.shipmentNo)).toEqual(detail);
    // Different ERP snapshots can have multiple receipts per PO. A later import
    // must retain the latest timestamp even if the local arrival happened earlier.
    const split = Object.fromEntries(Object.keys(snapshotSchema.shape).map(file =>
      [file, JSON.parse(readFileSync(path.join(deps.config.navisionDir, file), "utf-8"))]));
    const entries = split["goodsReceipts.json"].goodsReceipts;
    const first = entries.find((row: { poNumber: string }) => row.poNumber === "PO-9101");
    first.lines[0].receivedQty = 40;
    const later = new Date(deps.clock.now().getTime() + 60000).toISOString();
    entries.push({ ...first, grNo: "GR-9101-B", receivedAt: later, lines: [{ itemNo: "PC-4402", receivedQty: 55 }] });
    const version = await importSnapshot(deps.db, split, { activate: false });
    const upgraded = { ...deps, navision: new StoredGateway(deps.db, deps.files, version) };
    const refreshed = await getShipment(upgraded, shipment.shipmentNo);
    expect(refreshed.goodsReceipt).toMatchObject({ receiptNumbers: ["GR-9101", "GR-9101-B"],
      receivedAt: later, lines: detail.goodsReceipt!.lines });
    expect((await listShipments(upgraded)).find(row => row.shipment.shipmentNo === shipment.shipmentNo)).toEqual(refreshed);
    expect((await getShipment(deps, shipment.shipmentNo)).goodsReceipt?.receiptNumbers).toEqual(["GR-9101"]);
    expect(await deps.db.goodsArrival.count()).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { action: "goods_arrived" } })).toBe(1);
    await expect(recordArrival({ ...deps, auth }, buyer, { ...request, quantity: 10 })).rejects.toThrow(/already used/);
  });

  it("counts parallel retries once and prevents two successful deliveries of the final units", async () => {
    const orderNo = await exportedOrder(deps);
    const partial = { orderNo, partNo: "CD-77", quantity: 30, note: null, requestId: randomUUID() };
    await expect(recordDelivery(deps, FARAH, partial)).rejects.toThrow(/sales or purchase/);
    const record = (input: Parameters<typeof recordDelivery>[2] = partial) => recordDelivery(deps, sales, input);
    await Promise.all([record(), record()]);
    await record({ ...partial, requestId: partial.requestId.toUpperCase() });
    await expect(record({ ...partial, quantity: 2 })).rejects.toThrow(/already used/);
    const finish = () => record({ ...partial, quantity: 20, requestId: randomUUID() });
    const results = await Promise.allSettled([finish(), finish()]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find(result => result.status === "rejected");
    expect(failure?.reason.message).toMatch(/Only 0/);
    expect(await deps.db.delivery.count({ where: { orderNo } })).toBe(2);
    expect(await deps.db.auditEvent.count({ where: { orderNo, action: "delivery_recorded", actorId: "sam" } })).toBe(2);
    expect((await getFulfilment(deps, orderNo))?.totalDelivered).toBe(50);
    migrate();
    expect((await getFulfilment(deps, orderNo))?.totalDelivered).toBe(50);
  });

  it("rejects amendments below shipped quantities, including a delivery while S3 is being written", async () => {
    const orderNo = await exportedOrder(deps, "seed/po-ord-1032-dubai-dist.pdf");
    const deliver = (quantity: number) => recordDelivery(deps, sales, {
      orderNo, partNo: "WC-1080", quantity, note: null, requestId: randomUUID(),
    });
    await deliver(10);
    await captureCustomerPo(deps, "inbox/po-dubai-dist-dd-7802-amendment-1.pdf");
    await setShipDate(deps, orderNo, "2026-11-28");
    const edit = (value: string) => editField(deps, sales, { orderNo, field: "lines[0].quantity", value });
    await edit("9");
    expect((await buildExportPreview(deps, orderNo)).problems.join(" ")).toContain("Already delivered 10");
    await edit("12");
    const preview = await buildExportPreview(deps, orderNo);
    expect(preview.problems).toEqual([]);
    const put = deps.files.put.bind(deps.files);
    vi.spyOn(deps.files, "put").mockImplementationOnce(async (...args) => {
      const version = await put(...args);
      await deliver(5);
      return version;
    });
    const approve = () => approveAndExport(deps, sales, { orderNo, previewHash: preview.previewHash });
    await expect(approve()).rejects.toThrow(/order changed/);
    await expect(approve()).rejects.toThrow(/Already delivered 15/);
    const where = { path: { contains: orderNo } };
    expect(await deps.db.approvedExport.count({ where })).toBe(1);
    expect(await listApprovedExports(deps, sales, orderNo)).toHaveLength(1);
    expect(await readApprovedExport(deps, sales, orderNo, path.basename(preview.files[0].path))).toBeNull();
    expect(await deps.db.poVersion.count({ where: { orderNo, status: "draft" } })).toBe(1);
    await edit("55");
    const stale = await buildExportPreview(deps, orderNo);
    expect(stale.paymentReviewRequired).toBe(false);
    await confirmPaid(deps, FARAH, { orderNo, reason: "Original bank statement" });
    await expect(approveAndExport(deps, sales, { orderNo, previewHash: stale.previewHash })).rejects.toThrow(/changed/);
    const updated = await buildExportPreview(deps, orderNo);
    expect(updated.paymentReviewRequired).toBe(true);
    // Force failure after the object was staged and the transaction began.
    // The old decision, receipt, notices and approved file must still agree.
    const stage = deps.navision.exportSalesOrder.bind(deps.navision);
    vi.spyOn(deps.navision, "exportSalesOrder").mockImplementationOnce(async (file, approval) => {
      const result = await stage(file, approval);
      approval.stage!(async () => { throw new Error("Simulated export ledger failure"); });
      return result;
    });
    await expect(approveAndExport(deps, sales, { orderNo, previewHash: updated.previewHash })).rejects.toThrow(/ledger failure/);
    expect(await deps.db.approvedExport.count({ where })).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { orderNo, action: "payment_review_required" } })).toBe(0);
    expect(await deps.db.outboxMessage.count({ where: { orderNo, type: "warehouse_payment_hold" } })).toBe(0);
    expect((await getPaymentDetail(deps, orderNo)).state.status).toBe("paid");
    await approveAndExport(deps, sales, { orderNo, previewHash: updated.previewHash });
    expect(await deps.db.approvedExport.count({ where })).toBe(2);
    expect((await getPaymentDetail(deps, orderNo)).state.status).toBe("review_required");
    const line = (await getFulfilment(deps, orderNo))?.lines.find(l => l.itemNo === "WC-1080");
    expect(line).toMatchObject({ ordered: 55, delivered: 15, remaining: 40 });
    const cancel = await buildCancellationPreview(deps, orderNo);
    await approveCancellation(deps, sales, { orderNo, previewHash: cancel.previewHash, reason: "Cancel remaining balance" });
    await expect(deliver(1)).rejects.toThrow(/cancelled/);
    expect((await getFulfilment(deps, orderNo))?.totalDelivered).toBe(15);
    expect(await deps.db.approvedExport.count({ where })).toBe(3);
    const approved = await listApprovedExports(deps, sales, orderNo);
    expect(approved.map(item => item.kind)).toEqual(["cancellation", "sales_order", "sales_order"]);
    for (const file of [...updated.files, ...cancel.files]) {
      const download = await readApprovedExport(deps, sales, orderNo, path.basename(file.path));
      expect(Buffer.from(download!.bytes).toString("utf8")).toBe(file.text);
    }
  });
  async function releasedPurchase() {
    const buyer = { ...PETER, id: "peter" };
    const identity = identityConfig({ AUTH_MODE: "cognito", COGNITO_CLIENT_ID: "web", COGNITO_POOL_ID: "ap-southeast-1_abc",
      COGNITO_DOMAIN: "https://test.auth.ap-southeast-1.amazoncognito.com" }, "http://localhost:3230")!;
    const scoped = { ...deps, auth: createCognito(identity), config: { ...deps.config, identity, documentAlertWindowHours: 48 } };
    await deps.db.staffBinding.upsert({ where: { staffId: buyer.id }, update: {}, create: {
      issuer: identity.issuer, subject: buyer.id, username: buyer.id, staffId: buyer.id, role: buyer.role,
      name: buyer.name, email: "peter@example.org", validFrom: new Date(0),
    } });
    const requester = { ...PRIYA, id: "priya" };
    const sprNo = await createSpr(scoped, requester, { partNo: "AB1234X", quantity: 5, reason: "Stock for next week" });
    await submitSpr(scoped, requester, sprNo);
    await decideSpr(scoped, (await latestApprovalTokenFromOutbox(scoped, sprNo))!, { decision: "approve", remarks: "" },
      { id: "janet", name: "Janet", role: "approver" });
    const today = businessDate(scoped.clock.now(), scoped.config.timeZone);
    const draft = await purchaseForReview(scoped, sprNo);
    const release = { sprNo, action: "release", revision: draft!.revision, quantity: 5, documentsDue: today,
      paymentDue: shiftDate(today, 3), reason: "" };
    const { shipmentNo } = (await reviewPurchase(scoped, buyer, release))!;
    const poNumber = draft!.poNumber;
    const reminders = () => scoped.db.outboxMessage.findMany({ where: { entityId: { in: [poNumber, shipmentNo] },
      type: { in: ["vendor_payment_due", "document_due_alert"] } }, orderBy: { id: "asc" } });
    const calendar = async () => (await listVendorPayments(scoped)).find(p => p.poNumber === poNumber);
    const current = async () => (await purchaseForReview(scoped, sprNo))!;
    return { scoped, buyer, release, poNumber, shipmentNo, reminders, calendar, current };
  }

  it("replaces obsolete payment and document notices and keeps accepted delivery records on cancellation", async () => {
    const { scoped, buyer, release, shipmentNo, reminders, calendar, current } = await releasedPurchase();
    const sweep = async () => {
      await vendorPaymentReminderSweep(scoped);
      await documentDueAlertSweep(scoped, scoped.clock.now());
    };
    await Promise.all([sweep(), sweep()]);
    const initial = await reminders();
    expect(initial.map(message => message.type)).toEqual(["vendor_payment_due", "document_due_alert"]);
    const review = { ...release, revision: (await current()).revision, paymentDue: shiftDate(release.paymentDue, -1),
      documentsDue: shiftDate(release.documentsDue, 1), reason: "Vendor changed both deadlines" };
    await reviewPurchase(scoped, buyer, review);
    expect((await reminders()).map(row => row.dispatchState)).toEqual(["superseded", "superseded"]);
    expect((await calendar())?.remindersWritten).toEqual([]);
    await sweep();
    await sweep();
    const revised = await reminders();
    expect(revised.slice(2).map(row => row.type)).toEqual(["vendor_payment_due", "document_due_alert"]);
    expect((await calendar())?.remindersWritten).toHaveLength(1);
    await scoped.db.outboxMessage.update({ where: { id: revised[2].id },
      data: { dispatchState: "accepted", deliveredAt: scoped.clock.now(), sesId: "synthetic" } });
    await reviewPurchase(scoped, buyer, { ...review, revision: (await current()).revision, action: "cancel" });
    await sweep();
    expect(await calendar()).toBeUndefined();
    expect(await scoped.db.shipment.findUnique({ where: { shipmentNo } })).toBeNull();
    expect((await reminders()).map(row => row.dispatchState)).toEqual(["superseded", "superseded", "accepted", "superseded"]);
    expect((await reminders())[2].sesId).toBe("synthetic");
  });

  it("cancels only the outstanding balance after partial receipt, including stale forms and retries", async () => {
    const { scoped, buyer, release, shipmentNo, poNumber, reminders, calendar, current } = await releasedPurchase();
    await vendorPaymentReminderSweep(scoped);
    const arrival = { id: randomUUID(), shipmentNo, itemNo: "AB1234X", quantity: 2 };
    await recordArrival(scoped, buyer, arrival);
    const partial = await current();
    expect(partial).toMatchObject({ received: 2, remaining: 3 });
    await vendorPaymentReminderSweep(scoped);
    expect(await reminders()).toHaveLength(1);
    const close = { ...release, action: "cancel_remaining", revision: partial.revision, quantity: 99,
      documentsDue: "2030-10-01", paymentDue: "2030-10-02", reason: "Supplier cannot ship the balance" };
    await expect(reviewPurchase(scoped, buyer, { ...close, reason: "" })).rejects.toThrow(/reason/);
    await expect(reviewPurchase(scoped, buyer, { ...close, action: "cancel" })).rejects.toThrow(/received/);
    await recordArrival(scoped, buyer, { ...arrival, id: randomUUID(), quantity: 1 });
    await expect(reviewPurchase(scoped, buyer, close)).rejects.toThrow(/changed/);
    await reviewPurchase(scoped, buyer, { ...close, revision: (await current()).revision });
    await recordArrival(scoped, buyer, arrival);
    expect(await current()).toMatchObject({ quantity: 3, received: 3, remaining: 0, paymentDueDate: release.paymentDue,
      documentsDueAt: partial.documentsDueAt });
    expect(await scoped.navision.getPurchaseOrder(poNumber)).toMatchObject({ totalAmount: "30.30", lines: [{ quantity: 3 }] });
    expect((await getShipment(scoped, shipmentNo)).rows[0]).toMatchObject({ ordered: 3, received: 3 });
    expect(await calendar()).toMatchObject({ amount: "30.30", remindersWritten: [] });
    await vendorPaymentReminderSweep(scoped);
    await vendorPaymentReminderSweep(scoped);
    expect(await reminders()).toMatchObject([{ dispatchState: "superseded" }, { body: expect.stringContaining("30.30") }]);
    const audit = await scoped.db.auditEvent.findFirstOrThrow({ where: { entityId: release.sprNo, action: "vendor_order_changed" }, orderBy: { id: "desc" } });
    expect(audit.reason).toBe(close.reason);
    expect(JSON.parse(audit.oldValue!).lines[0].quantity).toBe(5);
    expect(JSON.parse(audit.newValue!).lines[0].quantity).toBe(3);
    await expect(reviewPurchase(scoped, buyer, { ...close, revision: (await current()).revision })).rejects.toThrow(/partially received/);
  });

  it("commits only one approval round, appeal and reminder with competing requests", async () => {
    const requester = { ...PRIYA, id: "priya" };
    const sprNo = await createSpr(deps, requester, { partNo: "AB1234X", quantity: 7, reason: "Two customer orders" });
    async function compete(write: () => Promise<void>) {
      const attempts = await Promise.allSettled([write(), write()]);
      expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    }
    await compete(() => submitSpr(deps, requester, sprNo));
    const activeJobs = async () => (await listSprJobs(deps, sprNo)).filter(job => job.status === "pending");
    expect(await activeJobs()).toHaveLength(5);
    const token = (await latestApprovalTokenFromOutbox(deps, sprNo))!;
    await decideSpr(deps, token, { decision: "reject", remarks: "Explain delivery deadline" });
    await compete(() => appealSpr(deps, requester, sprNo, "Shipment due on Friday"));
    expect(await activeJobs()).toHaveLength(5);
    expect(await deps.db.approvalToken.count({ where: { sprNo } })).toBe(2);
    expect(await deps.db.auditEvent.count({ where: { entityId: sprNo, action: "spr_appealed" } })).toBe(1);
    workspace.clock.advanceHours(24);
    await Promise.all([runDueJobs(deps), runDueJobs(deps)]);
    expect(await activeJobs()).toHaveLength(4);
    expect(await deps.db.approvalToken.count({ where: { sprNo } })).toBe(3);
    expect(await deps.db.outboxMessage.count({ where: { entityId: sprNo, type: "spr_reminder" } })).toBe(1);
    await decideSpr(deps, (await latestApprovalTokenFromOutbox(deps, sprNo))!, { decision: "approve", remarks: "" });
    expect((await getSpr(deps, sprNo)).status).toBe("Approved");
    expect(await activeJobs()).toEqual([]);
  });

  it("keeps exactly one set of typed values and one proof when two mobile confirmations race", async () => {
    const scoped = { ...deps, auth };
    const finance = { ...FARAH, id: "farah" };
    const pdf = await PDFDocument.create();
    for (let page = 0; page < 6; page++) pdf.addPage();
    const { documentId } = await ingestDocument(scoped, finance, {
      bytes: await pdf.save(), fileName: "manual.pdf", sender: null, channel: "upload",
    });
    await readReceipt(scoped, documentId);
    const colleague = { ...finance, name: "Finance colleague", id: "other-finance" };
    const submit = (amount: string, actor: typeof finance) => confirmDocumentType(scoped, actor, documentId, "proof_of_payment", {
      firstConfirmationOnly: true, typedValues: { amount, currency: "USD" },
    });
    const results = await Promise.allSettled([submit("52.00", finance), submit("75.00", colleague)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const first = results[0].status === "fulfilled";
    const [winner, other] = first ? [finance, colleague] : [colleague, finance];
    const [saved, rejected] = first ? ["52.00", "75.00"] : ["75.00", "52.00"];
    await expect(submit(saved, winner)).resolves.toMatchObject({ kind: "payment" });
    await expect(submit(saved, other)).rejects.toThrow(/different entries/);
    await expect(submit(rejected, winner)).rejects.toThrow(/different entries/);
    const edits = await deps.db.auditEvent.findMany({ where: { entityId: documentId, action: "field_edit" } });
    expect(edits).toHaveLength(2);
    expect(edits.every(entry => entry.actorId === winner.id)).toBe(true);
    expect(edits.find(entry => entry.field === "amount")?.newValue).toBe(saved);
    expect(await deps.db.paymentProof.count({ where: { documentId } })).toBe(1);
  });

  it("accepts one shipment decision and rejects stale retries even after reopening", async () => {
    let shipmentNo = "";
    for (const suffix of ["invoice", "packing-list", "awb", "permit"]) {
      const fileName = "ship-over-receipt-" + suffix + ".pdf";
      const { documentId } = await ingestDocument(deps, PETER, { fileName,
        bytes: readDataFile("golden/files/" + fileName), channel: "upload", sender: null });
      const document = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
      const route = await confirmDocumentType(deps, PETER, documentId, parseDocumentType(document.detectedType));
      shipmentNo = route.routedId!;
    }
    const view = await getShipment(deps, shipmentNo);
    const { fingerprint } = view.flags.find(flag => flag.code === "QTY_VARIANCE")!;
    const reviewVersion = await shipmentReviewVersion(deps, view);
    const submit = (name: string) => recordResolution(deps, { ...PETER, name }, {
      shipmentNo, reviewVersion, fingerprint, reason: "Overage checked by " + name,
    });
    const attempts = await Promise.allSettled([submit("Peter"), submit("Pat")]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find(a => a.status === "rejected")?.reason).toBeInstanceOf(ShipmentReviewConflict);
    const where = { entityId: shipmentNo, entityType: "shipment" };
    expect(await deps.db.flagDecision.count({ where })).toBe(1);
    expect(await deps.db.auditEvent.count({ where: { ...where, action: "flag_resolution" } })).toBe(1);
    const revised = await getShipment(deps, shipmentNo);
    await reopenFinding(deps, PETER, { shipmentNo, fingerprint, reviewVersion: await shipmentReviewVersion(deps, revised) });
    await expect(submit("Peter")).rejects.toThrow(ShipmentReviewConflict);
    expect(await deps.db.flagDecision.count({ where })).toBe(0);
  });
});
