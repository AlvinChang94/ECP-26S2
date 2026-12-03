// What: partial fulfilment of an exported order: record a delivery and show delivered and remaining quantities.
// Who calls it: the order page and its actions, shipments (what an outgoing shipment should hold) and the order dashboard.
// To extend: if Navision later reports shipped quantities, read them here instead of (or as well as) the Delivery table.
import type { Actor } from "@/domain/audit";
import { lineIndexes, lineKey } from "@/domain/fields";
import { parseQuantity } from "@/domain/money";
import { type Fulfilment, type OrderedLine, summarizeFulfilment, validateDelivery } from "@/domain/po/fulfilment";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat, UserError } from "./errors";
import { getOrder } from "./orders";
import { loadDocumentRow } from "./documents";
import { exportedOrderFile } from "./poExport";

/**
 * What was ordered. Orders captured from a customer PO: the lines of the approved export file.
 * Orders that started from Spectra's proforma invoice (ordered by email): the PI's lines that are Navision items
 * (a "bank charges" line is not goods to deliver). Null while neither exists.
 */
async function orderedLines(deps: Pick<Deps, "db" | "navision">, orderNo: string): Promise<OrderedLine[] | null> {
  const file = await exportedOrderFile(deps, orderNo);
  if (file) return file.lines.map((line) => ({ itemNo: line.itemNo, description: line.description, quantity: line.quantity }));
  const pi = await deps.db.document.findFirst({ where: { routedKind: "proforma", routedId: orderNo, typeStatus: "confirmed" }, orderBy: { createdAt: "desc" } });
  if (!pi) return null;
  const { values } = await loadDocumentRow(deps, pi);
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

/** Ordered, delivered and remaining per part. Null while the order has neither an export nor a proforma invoice. */
export async function getFulfilment(deps: Pick<Deps, "db" | "navision">, orderNo: string): Promise<Fulfilment | null> {
  const lines = await orderedLines(deps, orderNo);
  if (!lines) return null;
  const deliveries = await deps.db.delivery.findMany({ where: { orderNo }, orderBy: { recordedAt: "asc" } });
  return summarizeFulfilment(
    lines,
    deliveries.map((delivery) => ({ partNo: delivery.partNo, quantity: delivery.quantity })),
  );
}

export async function listDeliveries(deps: Pick<Deps, "db">, orderNo: string) {
  return deps.db.delivery.findMany({ where: { orderNo }, orderBy: { recordedAt: "asc" } });
}

/** A person records that some units of a part were delivered. Never more than what remains. */
export async function recordDelivery(
  deps: Pick<Deps, "db" | "clock" | "navision">,
  actor: Actor,
  input: { orderNo: string; partNo: string; quantity: number | null; note: string | null },
): Promise<void> {
  requireThat(actor.role === "sales" || actor.role === "purchase" || actor.role === "system", "Only a sales or purchase team member can record a delivery.");
  const order = await getOrder(deps, input.orderNo);
  requireThat(order.status === "open", `${input.orderNo} is cancelled, so no delivery can be recorded.`);
  const fulfilment = await getFulfilment(deps, input.orderNo);
  requireThat(fulfilment, `${input.orderNo} has not been exported yet, so nothing can be delivered.`);
  requireThat(input.quantity !== null, "Type the delivered quantity as a whole number.");
  const problem = validateDelivery(fulfilment, input.partNo, input.quantity);
  if (problem) throw new UserError(problem);

  await deps.db.delivery.create({
    data: { orderNo: input.orderNo, partNo: input.partNo, quantity: input.quantity, note: input.note, recordedBy: actor.name, recordedAt: deps.clock.now() },
  });
  const line = fulfilment.lines.find((candidate) => candidate.itemNo === input.partNo);
  const remaining = (line?.remaining ?? 0) - input.quantity;
  await recordAudit(deps, {
    actor,
    action: "delivery_recorded",
    entityType: "order",
    entityId: input.orderNo,
    orderNo: input.orderNo,
    field: input.partNo,
    newValue: String(input.quantity),
    reason: input.note,
    summary: `${actor.name} recorded delivery of ${input.quantity} x ${input.partNo}. Remaining: ${remaining}.`,
  });
}
