import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SystemClock } from "../../src/adapters/clock";
import { loadConfig } from "../../src/adapters/config";
import type { Actor } from "../../src/domain/audit";
import { sha256OfBytes } from "../../src/domain/hash";
import { buildDeps, type Deps, SPECTRA_ORIGINALS_SETTING } from "../../src/services/deps";
import { workflowTransaction } from "../../src/services/transaction";
import { editDocumentFields } from "../../src/services/documentEdit";
import { recordDelivery } from "../../src/services/fulfilment";
import { confirmDocumentType, ingestDocument } from "../../src/services/intake";
import { linkDocumentToShipment, resolveShipmentTarget } from "../../src/services/shipments";

const actor: Actor = { name: "Source document review", role: "sales" };
const fileName = z.string().regex(/^[^/\\]+\.pdf$/i);
const manifestSchema = z.object({
  documents: z.array(z.object({
    file: fileName,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    type: z.enum(["proforma_invoice", "vendor_invoice", "packing_list", "awb_bl", "import_permit"]),
    order: z.string().min(1).optional(),
    shipment: z.string().min(1).optional(),
    readings: z.record(z.string(), z.string()).optional(),
  })).min(1),
  collections: z.array(z.object({
    document: fileName,
    order: z.string().min(1),
    part: z.string().min(1),
    quantity: z.number().int().positive(),
    date: z.iso.date(),
  })).default([]),
});

async function checkWorkspace(db: Deps["db"]) {
  if (await db.appSetting.findUnique({ where: { key: SPECTRA_ORIGINALS_SETTING } })) return;
  const counts = await Promise.all([db.appSetting.count(), db.order.count(), db.document.count(), db.shipment.count(), db.auditEvent.count()]);
  if (counts.some(Boolean)) throw new Error("The originals import needs its own empty database. The selected database already contains another workspace.");
  await db.appSetting.create({ data: { key: SPECTRA_ORIGINALS_SETTING, value: "loading" } });
}

async function importOriginals(deps: Deps, manifest: z.infer<typeof manifestSchema>) {
  const documents = new Map<string, string>();
  for (const entry of manifest.documents) {
    const bytes = new Uint8Array(readFileSync(path.join(deps.config.inboxDir, entry.file)));
    if (sha256OfBytes(bytes) !== entry.sha256) throw new Error(`The source PDF does not match the reviewed copy: ${entry.file}`);
    const existing = await deps.db.document.findFirst({ where: { sha256: entry.sha256 } });
    if (existing?.confirmedType && existing.confirmedType !== entry.type) throw new Error(`A reviewer changed the document type for ${entry.file}.`);
    const documentId = existing?.id ?? (await ingestDocument(deps, actor, { bytes, fileName: entry.file, channel: "upload", sender: null })).documentId;
    const route = await confirmDocumentType(deps, actor, documentId, entry.type);
    if (!route.routedId && entry.readings) {
      const changes = Object.entries(entry.readings).map(([field, value]) => ({ field, value }));
      await workflowTransaction(deps, scoped => editDocumentFields(scoped, actor, {
        documentId, changes, orderNo: entry.shipment, reason: "Read from the original PDF.",
      }));
    }
    if (entry.order && route.routedId !== entry.order) throw new Error(`The original PDF did not open the expected order: ${entry.file}`);
    if (entry.shipment) {
      const target = await resolveShipmentTarget(deps, entry.shipment);
      if (!target) throw new Error(`The reviewed shipment reference is unavailable for ${entry.file}.`);
      if (route.routedId) {
        const shipment = await deps.db.shipment.findUniqueOrThrow({ where: { shipmentNo: route.routedId } });
        if (shipment.reference !== target.reference) throw new Error(`The PDF routed to a different shipment: ${entry.file}`);
      } else {
        await linkDocumentToShipment(deps, actor, { documentId, reference: target.reference });
      }
    }
    documents.set(entry.file, documentId);
  }

  for (const collection of manifest.collections) {
    const documentId = documents.get(collection.document);
    const link = documentId && await deps.db.shipmentDocument.findUnique({ where: { documentId } });
    const shipment = link && await deps.db.shipment.findUnique({ where: { shipmentNo: link.shipmentNo } });
    if (!shipment || shipment.orderNo !== collection.order) throw new Error(`The collection document is not on its order's shipment: ${collection.document}`);
    const note = `Collection on ${collection.date}, confirmed by the signed original ${collection.document}.`;
    const existing = await deps.db.delivery.findFirst({ where: { orderNo: collection.order, partNo: collection.part, quantity: collection.quantity, note } });
    if (!existing) await recordDelivery(deps, actor, { orderNo: collection.order, partNo: collection.part, quantity: collection.quantity, note });
  }
}

async function main() {
  if (existsSync(".env.presentation")) process.loadEnvFile(".env.presentation");
  const config = loadConfig({ ...process.env, DATA_PACK: "spectra-originals", NOTIFIER: "outbox" });
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(path.join(path.dirname(config.navisionDir), "originals.json"), "utf8")));
  const mysql = config.databaseUrl.startsWith("mysql://");
  if (!mysql) mkdirSync(path.dirname(config.databaseUrl.slice("file:".length)), { recursive: true, mode: 0o700 });
  execSync(mysql ? "npx prisma migrate deploy --config prisma.mysql.config.ts" : "npx prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, RUST_LOG: "info", DATABASE_URL: config.databaseUrl },
  });

  const deps = buildDeps(config, new SystemClock());
  try {
    await checkWorkspace(deps.db);
    await importOriginals(deps, manifest);
    await deps.db.appSetting.update({ where: { key: SPECTRA_ORIGINALS_SETTING }, data: { value: "ready" } });
    const [orders, shipments, documents] = await Promise.all([deps.db.order.count(), deps.db.shipment.count(), deps.db.document.count()]);
    console.log(`Original-document workspace ready: ${orders} orders, ${shipments} shipments, ${documents} source PDFs.`);
  } finally {
    await deps.db.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
