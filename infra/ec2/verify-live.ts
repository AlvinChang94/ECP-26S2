// Evaluated in each installed release as ofapp. Keep private data inside the host.
import assert from "node:assert/strict";
import { sha256OfBytes, sha256OfText } from "@/domain/hash";
import { customerCardFileName, parseSalesOrderExport, salesOrderFileName } from "@/domain/po/exportFile";
import { CustomerCardFileSchema } from "@/adapters/navision/schemas";
import { getDeps, type Deps } from "@/services/deps";
import { getOrderDashboard } from "@/services/orderDashboard";
import { getPaymentSummary } from "@/services/payments";
import { listShipments } from "@/services/shipments";

const limit = 100;

export async function inspectEvidence({ db, files, navision, config }: Deps) {
  // This validates the entire immutable reference snapshot, including its digest.
  assert(config.snapshotId && (await navision.getStaffDirectory()).staff.length);
  const documents = await db.document.findMany({ orderBy: { id: "asc" }, take: limit + 1,
    select: { id: true, sha256: true, fileKey: true, sourceVersion: true, processing: true } });
  const ledger = await db.approvedExport.findMany({ orderBy: { path: "asc" }, take: limit + 1 });
  assert(documents.length && ledger.length && documents.length + ledger.length <= limit);
  const revisions = await db.poVersion.findMany({ where: { OR: [{ exportPath: { not: null } }, { exportHash: { not: null } },
    { exportJson: { not: null } }, { exportedAt: { not: null } }] }, take: limit + 1,
    select: { documentId: true, exportedBy: true, exportPath: true, exportHash: true, exportJson: true, orderNo: true, revision: true } });
  const events = await db.auditEvent.findMany({ where: { entityType: "order", action: { in: ["export_approved", "order_cancelled"] },
    newValue: { not: null } }, orderBy: { id: "asc" }, take: limit + 1,
    select: { id: true, actorName: true, actorId: true, entityId: true, orderNo: true, action: true, newValue: true } });
  const orders = await db.order.findMany({ orderBy: { orderNo: "asc" }, take: limit + 1,
    select: { orderNo: true, currentPoVersionId: true, fulfilmentRevision: true, status: true, exportedAt: true, paymentConfirmedAt: true } });
  assert(revisions.length <= limit && events.length <= limit && orders.length <= limit);

  const snapshotIds = new Set(ledger.map(row => row.snapshotId));
  snapshotIds.delete(config.snapshotId);
  if (snapshotIds.size) {
    const prior = await db.referenceSnapshot.findMany({ where: { id: { in: [...snapshotIds] } }, select: { id: true, payload: true } });
    assert(prior.length === snapshotIds.size && prior.every(s => sha256OfText(s.payload) === s.id));
  }
  const byPath = new Map(ledger.map(row => [row.path, row]));
  const approvals = new Map<string, typeof events>();
  const orderNumbers = new Set(orders.map(row => row.orderNo));
  for (const event of events) {
    assert(event.entityId === event.orderNo && orderNumbers.has(event.orderNo));
    for (const path of event.newValue!.split("\n")) {
      assert(byPath.has(path));
      const related = approvals.get(path) ?? [];
      related.push(event);
      approvals.set(path, related);
    }
  }
  const byRevision = new Map(revisions.map(row => [row.exportPath, row]));
  assert(byRevision.size === revisions.length);
  for (const revision of revisions) {
    const row = revision.exportPath && byPath.get(revision.exportPath);
    assert(row && row.customerCard === null && revision.exportJson && row.digest === revision.exportHash && row.approvedBy === revision.exportedBy);
  }

  let bytes = 0;
  async function read(key: string, version: string | null, digest: string) {
    assert(version && version !== "null" && /^[a-f0-9]{64}$/.test(digest));
    const body = await files.get(key, version);
    bytes += body.byteLength;
    assert(body.byteLength && bytes <= 64 * 1024 * 1024 && sha256OfBytes(body) === digest);
    return body;
  }
  const sources = new Map(documents.map(doc => [doc.id, doc.sha256]));
  for (const doc of documents) {
    assert(doc.fileKey === "documents/" + doc.sha256 + ".pdf");
    await read(doc.fileKey, doc.sourceVersion, doc.sha256);
  }
  for (const row of ledger) {
    assert(row.fileKey === "exports/" + row.digest + ".json");
    const text = Buffer.from(await read(row.fileKey, row.sourceVersion, row.digest)).toString("utf8");
    const related = approvals.get(row.path);
    assert(related && related.some(e => e.actorName === row.approvedBy));
    if (row.customerCard !== null) {
      const card = CustomerCardFileSchema.parse(JSON.parse(text));
      assert(row.customerCard === text && row.path === "export/customerCards/" + customerCardFileName(card.name));
      assert(related.every(e => e.orderNo === card.requestedForOrder && e.action === "export_approved"));
    } else {
      const file = parseSalesOrderExport(text);
      const cancelled = file.status === "cancelled";
      assert(row.path === "export/salesOrders/" + salesOrderFileName(file.orderNo, file.revision));
      assert(related.every(e => e.orderNo === file.orderNo && e.action === (cancelled ? "order_cancelled" : "export_approved")));
      const revision = byRevision.get(row.path);
      // A manual cancellation can have an approval without an incoming PO revision.
      if (!cancelled || revision) {
        if (!cancelled) assert(revision && sources.get(revision.documentId) === file.source.sha256);
        assert(revision && file.revision === revision.revision && file.orderNo === revision.orderNo && text === revision.exportJson);
      }
    }
  }
  const bindings = await db.staffBinding.count({ where: { active: true } });
  const sessions = await db.staffSession.count({ where: { expiresAt: { gt: new Date() } } });
  const dispatches = await db.outboxMessage.count({ where: { dispatchState: { in: ["pending", "sending"] } } });
  const jobs = await db.scheduledJob.count({ where: { OR: [{ status: "running" },
    { status: "pending", dueAt: { lte: new Date(Date.now() + 10 * 60_000) } }] } });
  const pending = documents.filter(doc => doc.processing !== "ready").length + dispatches + jobs;
  return { documents: documents.length, exports: ledger.length, orders: orders.length, bytes, bindings, sessions, pending,
    fingerprint: sha256OfText(JSON.stringify([config.snapshotId, orders, documents, ledger, events, bindings])) };
}

// Same service functions as web and native requests. No HTTP, authentication
// or startup time. Bound the work and report only counts and numeric timings.
export async function measureReads(deps: Deps) {
  async function sample(read: () => Promise<number>) {
    const rows = await read();
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const seen = await read();
      times.push(performance.now() - start);
      assert.equal(seen, rows);
    }
    times.sort((a, b) => a - b);
    const percentile = (rank: number) => Math.round(times[Math.ceil(rank * times.length) - 1] * 100) / 100;
    return { rows, samples: times.length, p50: percentile(0.5), p95: percentile(0.95) };
  }
  return {
    dashboard: await sample(async () => (await getOrderDashboard(deps)).totalOrders),
    shipments: await sample(async () => (await listShipments(deps)).length),
    payments: await sample(async () => (await getPaymentSummary(deps)).rows.length),
  };
}

export async function main(measure = false) {
  const deps = await getDeps();
  try {
    const { config } = deps;
    assert(deps.auth && config.dataPack === "synthetic" && config.storage.backend === "s3"
      && config.databaseUrl.startsWith("mysql:") && config.databaseSsl);
    const evidence = await inspectEvidence(deps);
    if (measure) {
      assert(!evidence.sessions && !evidence.pending, "Measure in an idle assessment.");
      console.log(JSON.stringify({ ...evidence, timings: await measureReads(deps) }));
    } else console.log(JSON.stringify(evidence));
  } finally {
    await deps.db.$disconnect();
  }
}
