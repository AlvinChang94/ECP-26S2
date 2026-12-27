// What: partial fulfilment of an exported order: record a delivery and show delivered and remaining quantities.
// Who calls it: the order page and its actions, shipments (what an outgoing shipment should hold) and the order dashboard.
// To extend: if Navision later reports shipped quantities, read them here instead of (or as well as) the Delivery table.
import type { OrderRow } from "@/adapters/db";
import { parseSalesOrderExport } from "@/domain/po/exportFile";
import { z } from "zod";
import { sha256OfText } from "@/domain/hash";
import type { Actor } from "@/domain/audit";
import { lineIndexes, lineKey } from "@/domain/fields";
import { parseQuantity } from "@/domain/money";
import { type Fulfilment, type OrderedLine, summarizeFulfilment, validateDelivery } from "@/domain/po/fulfilment";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat, UserError } from "./errors";
import { getOrder } from "./orders";
import { loadDocumentRow, loadDocumentRows, type LoadedDocument } from "./documents";
import { exportedOrderFile } from "./poExport";

/**
 * What was ordered. Orders captured from a customer PO: the lines of the approved export file.
 * Orders that started from Spectra's proforma invoice (ordered by email): the PI's lines that are Navision items
 * (a "bank charges" line is not goods to deliver). Null while neither exists.
 */
async function orderedLines(deps: Pick<Deps, "db" | "navision">, orderNo: string): Promise<OrderedLine[] | null> {
  const file = await exportedOrderFile(deps, orderNo);
  if (file) return file.lines.map((line) => ({ itemNo: line.itemNo, description: line.description, quantity: line.quantity }));
  const order = await deps.db.order.findUnique({ where: { orderNo }, select: { piDocumentId: true } });
  const pi = await deps.db.document.findFirst({ where: { routedKind: "proforma", routedId: orderNo, typeStatus: "confirmed",
    ...(order?.piDocumentId ? { id: order.piDocumentId } : {}) }, orderBy: [{ confirmedAt: "desc" }, { id: "desc" }] });
  if (!pi) return null;
  return invoiceLines(deps, await loadDocumentRow(deps, pi));
}

async function invoiceLines(deps: Pick<Deps, "navision">, { values }: LoadedDocument) {
  const lines: OrderedLine[] = [];
  for (const index of lineIndexes(values)) {
    const partNo = values[lineKey(index, "partNo")];
    const quantity = parseQuantity(values[lineKey(index, "quantity")]);
    if (!partNo || quantity === null) continue;
    const item = await deps.navision.getItem(partNo);
    if (item) lines.push({ itemNo: item.itemNo, description: item.description, quantity });
  }
  return lines;
}

/** One set of order lines for dashboard status and SPR demand. An amendment draft
 * never replaces approved quantities until it is exported. */
export async function loadOrderSupply(deps: Pick<Deps, "db" | "navision">,
  orders: Pick<OrderRow, "orderNo" | "currentPoVersionId" | "piDocumentId" | "piIssuedAt" | "exportedAt">[],
  { includeDeliveries = true } = {}) {
  const orderNo = { in: orders.map(row => row.orderNo) };
  const currentIds = orders.flatMap(row => row.currentPoVersionId ? [row.currentPoVersionId] : []);
  const [versions, deliveries] = await Promise.all([
    deps.db.poVersion.findMany({
      where: { orderNo, OR: [{ id: { in: currentIds } }, { status: "exported" }] },
      select: { id: true, documentId: true, orderNo: true, kind: true, status: true, exportJson: true, previousId: true, customerCardJson: true },
      orderBy: { revision: "desc" },
    }),
    includeDeliveries ? deps.db.delivery.findMany({ where: { orderNo }, select: { orderNo: true, partNo: true, quantity: true } }) : [],
  ]);
  const delivered = new Map<string, typeof deliveries>();
  for (const row of deliveries) {
    const entries = delivered.get(row.orderNo) ?? [];
    entries.push(row);
    delivered.set(row.orderNo, entries);
  }
  const fulfilment = new Map<string, Fulfilment>();
  for (const version of versions) {
    if (version.status !== "exported" || !version.exportJson || fulfilment.has(version.orderNo)) continue;
    const file = parseSalesOrderExport(version.exportJson);
    if (file.status !== "cancelled") fulfilment.set(version.orderNo, summarizeFulfilment(file.lines, delivered.get(version.orderNo) ?? []));
  }
  const missing = orders.filter(order => (order.exportedAt || order.piIssuedAt) && !fulfilment.has(order.orderNo));
  if (missing.length) {
    const invoices = await deps.db.document.findMany({ where: { routedKind: "proforma", typeStatus: "confirmed",
      OR: [
        { id: { in: missing.flatMap(order => order.piDocumentId ? [order.piDocumentId] : []) } },
        { routedId: { in: missing.filter(order => !order.piDocumentId).map(order => order.orderNo) } },
      ] }, orderBy: [{ confirmedAt: "desc" }, { id: "desc" }] });
    for (const invoice of await loadDocumentRows(deps, invoices)) {
      const id = invoice.document.routedId;
      if (id && !fulfilment.has(id)) fulfilment.set(id, summarizeFulfilment(await invoiceLines(deps, invoice), delivered.get(id) ?? []));
    }
  }
  return { versions, fulfilment };
}

/** Ordered, delivered and remaining per part. Null while the order has neither an export nor a proforma invoice. */
export async function getFulfilment(deps: Pick<Deps, "db" | "navision">, orderNo: string): Promise<Fulfilment | null> {
  const lines = await orderedLines(deps, orderNo);
  if (!lines) return null;
  const deliveries = await deps.db.delivery.findMany({ where: { orderNo }, select: { partNo: true, quantity: true } });
  return summarizeFulfilment(lines, deliveries);
}

export function mayRecordDelivery(role: Actor["role"]) {
  return role === "sales" || role === "purchase" || role === "system";
}

/** One key per staff action, independent of the HTTP request or browser tab. */
export async function recordDelivery(
  deps: Pick<Deps, "db" | "clock" | "navision">,
  actor: Actor,
  input: { orderNo: string; partNo: string; quantity: number | null; note: string | null; requestId?: string },
): Promise<void> {
  requireThat(mayRecordDelivery(actor.role), "Only a sales or purchase team member can record a delivery.");
  const { orderNo, partNo, quantity, note, requestId } = input;
  requireThat(quantity !== null && Number.isSafeInteger(quantity), "Type the delivered quantity as a whole number.");
  requireThat(!note || note.length <= 191, "Shorten the delivery note to 191 characters.");
  if (requestId !== undefined) requireThat(z.uuid().safeParse(requestId).success, "A delivery ID is required.");
  const id = requestId && sha256OfText(JSON.stringify([actor.id ?? actor.name, actor.role, requestId.toLowerCase()]));
  const replay = async () => {
    if (!id) return false;
    const prior = await deps.db.delivery.findUnique({ where: { id } });
    if (!prior) return false;
    requireThat(prior.orderNo === orderNo && prior.partNo === partNo && prior.quantity === quantity && prior.note === note,
      "This delivery ID was already used for a different delivery.");
    return true;
  };
  if (await replay()) return;

  // Read outside the transaction so resolving PI items never holds a write lock.
  // A changed revision invalidates the whole calculation, including the approved quantities.
  for (let attempt = 0; attempt < 3; attempt++) {
    const order = await getOrder(deps, orderNo);
    requireThat(order.status === "open", `${orderNo} is cancelled, so no delivery can be recorded.`);
    const fulfilment = await getFulfilment(deps, orderNo);
    requireThat(fulfilment, `${orderNo} has not been exported yet, so nothing can be delivered.`);
    const problem = validateDelivery(fulfilment, partNo, quantity);
    if (problem) {
      if (await replay()) return;
      throw new UserError(problem);
    }
    const remaining = fulfilment.lines.find(line => line.itemNo === partNo)!.remaining - quantity;
    const recorded = await deps.db.$transaction(async db => {
      const claimed = await db.order.updateMany({
        where: { orderNo, status: "open", fulfilmentRevision: order.fulfilmentRevision },
        data: { fulfilmentRevision: { increment: 1 } },
      });
      if (!claimed.count) return false;
      await db.delivery.create({
        data: { id, orderNo, partNo, quantity, note, recordedBy: actor.name, recordedAt: deps.clock.now() },
      });
      await recordAudit({ db, clock: deps.clock }, {
        actor, action: "delivery_recorded", entityType: "order", entityId: orderNo, orderNo,
        field: partNo, newValue: String(quantity), reason: note,
        summary: `${actor.name} recorded delivery of ${quantity} x ${partNo}. Remaining: ${remaining}.`,
      });
      return true;
    }).catch(async error => {
      // A concurrent retry may have committed between the initial lookup and our write.
      if (id && error?.code === "P2002" && await replay()) return true;
      throw error;
    });
    if (recorded || await replay()) return;
  }
  throw new UserError("The delivery quantities changed. Refresh the order and try again.");
}
