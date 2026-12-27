// Count Prisma model operations against synthetic data without contacting AWS.
import { importSnapshot, snapshotSchema, StoredGateway } from "@/adapters/navision/storedGateway";
import { OutboxNotifier } from "@/adapters/notifier";
import { businessDate } from "@/domain/time";
import { join } from "node:path";
import type { Db } from "@/adapters/db";
import { listSuggestedSprs } from "@/services/spr";
import { getPaymentBoard, getPaymentSummary, latePayerDraftSweep, vendorPaymentReminderSweep } from "@/services/payments";
import { getOrderDashboard, getOrderOverview, listOrderOverviews, shipDateAlertSweep } from "@/services/orderDashboard";
import { listShipments, listShipmentTimeline } from "@/services/shipments";
import { createWorkspace, DATA_DIR } from "../tests/helpers/workspace";
import { seedStoredScenario } from "./seed-scenario";

async function main() {
  const { deps, clock, cleanup } = createWorkspace({ navision: "demo" });
  try {
    await seedStoredScenario(deps, clock, join(DATA_DIR, "seed"));
    const counts = new Map<string, number>();
    const db = deps.db.$extends({ query: { $allModels: {
      $allOperations({ model, operation, args, query }) {
        const name = model + "." + operation;
        counts.set(name, 1 + (counts.get(name) ?? 0));
        return query(args);
      },
    } } }) as unknown as Db;
    const measured = { ...deps, db, notifier: new OutboxNotifier(db, clock), navision: new StoredGateway(db, deps.files) };
    await measured.navision.getStaffDirectory(); // Measure steady-state reads after the snapshot is validated.
    async function run(label: string, read: () => Promise<unknown>) {
      counts.clear();
      await read();
      console.log(label, [...counts.values()].reduce((a, b) => a + b, 0),
        [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, n]) => name + "=" + n).join(", "));
    }
    const views = await listShipments(measured);
    const shipment = views.reduce((best, current) => current.documents.length > best.documents.length ? current : best);
    console.log("Orders", await db.order.count(), "shipments", views.length);
    await run("Shipment board", () => listShipments(measured));
    await run("Shipment timeline", () => listShipmentTimeline(measured, shipment));
    await run("Order detail", () => getOrderOverview(measured, "ORD-1042"));
    await run("Native single match", () => listOrderOverviews(measured, "ORD-1042"));
    await run("Native no match", () => listOrderOverviews(measured, "no such customer"));
    await run("Order dashboard", () => getOrderDashboard(measured));
    await run("Payment board", () => getPaymentBoard(measured));
    await run("Mobile payment summary", () => getPaymentSummary(measured));
    await latePayerDraftSweep(measured);
    await run("Repeat customer reminders", () => latePayerDraftSweep(measured));
    await run("SPR demand", () => listSuggestedSprs(measured));
    // Second sweep over the same deadlines, with any notices already in the local Outbox.
    await shipDateAlertSweep(measured, clock.now());
    await run("Repeat shipping alerts", () => shipDateAlertSweep(measured, clock.now()));

    // Reuse a synthetic draft's extracted lines. Distinct IDs keep the PO
    // duplicate check active when only a subset is returned by native search.
    const draft = await db.poVersion.findFirstOrThrow({ where: { status: "draft", kind: "new" } });
    const doc = await db.document.findUniqueOrThrow({ where: { id: draft.documentId } });
    const original = await db.order.findUniqueOrThrow({ where: { orderNo: draft.orderNo } });
    for (let i = 1; i <= 20; i++) {
      const orderNo = "ORD-" + (9000 + i);
      const versionId = "version-" + i;
      const documentId = "document-" + i;
      await deps.db.document.create({ data: { ...doc, id: documentId, receiptKey: null, routedId: orderNo } });
      await deps.db.poVersion.create({ data: { ...draft, id: versionId, documentId, orderNo } });
      await deps.db.order.create({ data: { ...original, orderNo, currentPoVersionId: versionId } });
      if (i === 1 || i === 20) {
        await run("Drafts " + i, () => listOrderOverviews(measured, "ORD-90"));
        await run("SPR demand with " + i + " more drafts", () => listSuggestedSprs(measured));
      }
    }
    // Ensure this is a busy reminder window regardless of the seed's clock.
    const [purchase] = await measured.navision.listPurchaseOrders();
    const dueDate = businessDate(clock.now(), deps.config.timeZone);
    for (let i = 1; i <= 25; i++) {
      const poNumber = "VPO-SPR-READS-" + i;
      await deps.db.vendorOrder.create({ data: {
        sprNo: "SPR-READS-" + i, status: "released", poNumber, createdAt: clock.now(), quantity: purchase.lines[0].quantity,
        paymentDueDate: dueDate, purchaseJson: JSON.stringify({ ...purchase, poNumber, paid: false, paymentDueDate: dueDate }),
      } });
      if (i === 1 || i === 25) {
        await vendorPaymentReminderSweep(measured);
        await run("Repeat vendor reminders with " + i + " due", () => vendorPaymentReminderSweep(measured));
      }
    }
    // Warm catalogue lookups only. Exclude reading, validating and indexing the snapshot.
    const saved = await deps.db.referenceSnapshot.findFirstOrThrow();
    const pack = snapshotSchema.parse(JSON.parse(saved.payload));
    const sample = pack["items.json"].items[0];
    pack["items.json"].items = Array.from({ length: 10000 }, (_, i) => ({
      ...sample, itemNo: "PART-" + i, vendorItemNo: "SUP-" + i,
    }));
    const candidate = await importSnapshot(deps.db, pack, { activate: false });
    const catalogue = new StoredGateway(db, deps.files, candidate);
    await catalogue.getItem("PART-0");
    await catalogue.getItemByVendorItemNo("SUP-0");
    counts.clear();
    const durations: number[] = [];
    for (let run = 0; run < 6; run++) {
      const start = performance.now();
      for (let i = 0; i < 1000; i++) {
        const index = i * 7919 % 10000;
        const part = "PART-" + index;
        if ((await catalogue.getItem(part))?.itemNo !== part ||
            (await catalogue.getItemByVendorItemNo("SUP-" + index))?.itemNo !== part) throw new Error("Incorrect part lookup");
      }
      if (run) durations.push(performance.now() - start);
    }
    if (counts.size) throw new Error("Unexpected database access during catalogue lookup");
    console.log("Catalogue of 10000 items, 2000 exact lookups, median ms", durations.sort((a, b) => a - b)[2].toFixed(2));
  } finally {
    await cleanup();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
