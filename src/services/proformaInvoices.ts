// What: routes Spectra's own proforma invoice (a Navision sales order, "SO-...") to its order: it records the real PI number and the amount the customer must pay.
// Who calls it: the intake router when a person confirms a document as a proforma invoice.
// To extend: matching is by the customer's PO number or the SO number. A customer who ordered by email has no PO document, so the PI starts the order.
import type { DocumentRow, OrderRow } from "@/adapters/db";
import type { Actor } from "@/domain/audit";
import { DETACH_WORDS, type DetachCause } from "@/domain/documents";
import { displayMoney, formatMoney, parseMoney } from "@/domain/money";
import { normalizeReference } from "@/domain/payment/matching";
import { sameCompany } from "@/domain/po/partMatch";
import { parseDateText, startOfBusinessDay } from "@/domain/time";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { loadDocumentRow } from "./documents";

/** "EMAIL" and "BY EMAIL" in the customer PO box mean the customer sent no PO number. */
function customerPoNumber(value: string | null | undefined): string | null {
  if (!value) return null;
  return /^(by\s+)?e-?mail$/i.test(value.trim()) ? null : value.trim();
}

async function findOrder(deps: Pick<Deps, "db">, piNumber: string, poNumber: string | null, customerName: string | null): Promise<OrderRow | null> {
  const wanted = normalizeReference(piNumber);
  const open = await deps.db.order.findMany({ where: { status: "open" }, orderBy: { receivedAt: "asc" } });
  const byPi = open.find((order) => [order.orderNo, order.piNumber].some((number) => number !== null && normalizeReference(number) === wanted));
  if (byPi) return byPi;
  if (!poNumber) return null;
  return (
    open.find(
      (order) => order.poNumber !== null && normalizeReference(order.poNumber) === normalizeReference(poNumber) && (!customerName || !order.customerName || sameCompany(order.customerName, customerName)),
    ) ?? null
  );
}

/**
 * Records a confirmed proforma invoice. Three cases:
 *  - the order was captured from the customer's PO (same PO number): the PI's number and total replace the provisional ones;
 *  - the PI was imported before: nothing new;
 *  - no order exists (the customer ordered by email): the order starts from the PI. It is already in Navision, so nothing is exported.
 * Nothing is posted anywhere: the PI was printed by Navision.
 */
export async function attachProformaInvoice(deps: Pick<Deps, "db" | "clock" | "navision">, actor: Actor, document: DocumentRow): Promise<{ orderNo: string | null }> {
  const { values } = await loadDocumentRow(deps, document);
  const piNumber = values.piNumber?.trim() || null;
  if (!piNumber) return { orderNo: null }; // without a PI number there is nothing to link; the document stays filed
  const poNumber = customerPoNumber(values.poNumber);
  const customerName = values.customerName ?? null;
  const amount = parseMoney(values.totalAmount);
  const totalAmount = amount ? formatMoney(amount) : null;
  const piDate = parseDateText(values.piDate);
  const issuedAt = piDate ? startOfBusinessDay(piDate) : document.receivedAt;
  const now = deps.clock.now();

  const existing = await findOrder(deps, piNumber, poNumber, customerName);
  if (existing) {
    if (existing.piNumber === piNumber && existing.totalAmount === totalAmount) return { orderNo: existing.orderNo };
    await deps.db.order.update({
      where: { orderNo: existing.orderNo },
      data: { piNumber, piIssuedAt: issuedAt, totalAmount: totalAmount ?? existing.totalAmount, currency: values.currency ?? existing.currency },
    });
    await recordAudit(deps, {
      actor,
      action: "pi_recorded",
      entityType: "order",
      entityId: existing.orderNo,
      orderNo: existing.orderNo,
      field: "piNumber",
      oldValue: existing.piNumber,
      newValue: piNumber,
      summary:
        `${actor.name} recorded Spectra's proforma invoice ${piNumber} for ${existing.orderNo}` +
        (totalAmount && totalAmount !== existing.totalAmount ? `: the customer pays ${values.currency ?? ""} ${displayMoney(totalAmount)} (was ${displayMoney(existing.totalAmount)}).` : "."),
    });
    return { orderNo: existing.orderNo };
  }

  // Ordered by email: the PI is the first document of the order. Navision already has it, so it counts as exported.
  const customer = customerName ? await deps.navision.getCustomerByName(customerName) : null;
  const navisionOrder = (await deps.navision.listOpenOrders()).find((order) => normalizeReference(order.orderNo) === normalizeReference(piNumber));
  const fields = {
    poNumber,
    customerName: customer?.name ?? customerName,
    customerNo: customer?.customerNo ?? null,
    status: "open",
    receivedAt: document.receivedAt,
    exportedAt: issuedAt,
    promisedShipDate: navisionOrder?.promisedShipDate ?? null,
    paymentTerms: customer?.paymentTerms ?? "advance",
    currency: values.currency ?? customer?.currency ?? null,
    totalAmount,
    piNumber,
    piIssuedAt: issuedAt,
  };
  // The order number is the PI number. An order withdrawn earlier from this same PI (its type was changed) is opened again.
  await deps.db.order.upsert({
    where: { orderNo: piNumber },
    create: { orderNo: piNumber, ...fields, createdAt: now },
    update: { ...fields, cancelledAt: null, cancelledBy: null, cancelReason: null },
  });
  await recordAudit(deps, {
    actor,
    action: "order_created",
    entityType: "order",
    entityId: piNumber,
    orderNo: piNumber,
    summary: `${actor.name} recorded ${piNumber} for ${customer?.name ?? customerName ?? "an unknown customer"} from Spectra's proforma invoice (the customer ordered without a PO document). It is already in Navision; nothing is exported.`,
  });
  return { orderNo: piNumber };
}

/** Undoes attachProformaInvoice when a person changes the document's type: an order that started from this PI is cancelled if nothing happened to it yet. */
export async function detachProformaInvoice(deps: Pick<Deps, "db" | "clock">, actor: Actor, document: DocumentRow, cause: DetachCause = "retyped"): Promise<void> {
  if (!document.routedId) return;
  const order = await deps.db.order.findUnique({ where: { orderNo: document.routedId } });
  if (!order || order.currentPoVersionId || order.paymentConfirmedAt || order.status !== "open") return;
  await deps.db.order.update({
    where: { orderNo: order.orderNo },
    data: {
      status: "cancelled",
      cancelledAt: deps.clock.now(),
      cancelledBy: actor.name,
      cancelReason: cause === "removed" ? "The proforma invoice it came from was removed." : "The proforma invoice it came from was given another document type.",
    },
  });
  await recordAudit(deps, {
    actor,
    action: "order_cancelled",
    entityType: "order",
    entityId: order.orderNo,
    orderNo: order.orderNo,
    summary: `${order.orderNo} was withdrawn because ${DETACH_WORDS[cause].because(actor.name, document.fileName)}.`,
  });
}
