// What: routes Spectra's own proforma invoice (a Navision sales order, "SO-...") to its order: it records the real PI number and the amount the customer must pay.
// Who calls it: the intake router when a person confirms a document as a proforma invoice.
// To extend: matching is by the customer's PO number or the SO number. A customer who ordered by email has no PO document, so the PI starts the order.
import type { DocumentRow, OrderRow } from "@/adapters/db";
import type { Actor } from "@/domain/audit";
import { DETACH_WORDS, type DetachCause } from "@/domain/documents";
import { displayMoney, formatMoney, normalizeCurrency, parseMoney } from "@/domain/money";
import { normalizeReference } from "@/domain/payment/matching";
import { sameCompany } from "@/domain/po/partMatch";
import { parseDateText, startOfBusinessDay } from "@/domain/time";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { loadDocumentRow } from "./documents";
import { requireThat } from "./errors";
import { invoiceGuard, reviewRevisedPayment, sameInvoice } from "./invoiceRevision";

const PI_WITHDRAWAL = {
  removed: "The proforma invoice it came from was removed.",
  retyped: "The proforma invoice it came from was given another document type.",
};

/** "EMAIL" and "BY EMAIL" in the customer PO box mean the customer sent no PO number. */
function customerPoNumber(value: string | null | undefined): string | null {
  if (!value) return null;
  return /^(by\s+)?e-?mail$/i.test(value.trim()) ? null : value.trim();
}

async function findOrder(deps: Pick<Deps, "db">, piNumber: string, poNumber: string | null, customerName: string | null): Promise<OrderRow | null> {
  const wanted = normalizeReference(piNumber);
  const open = await deps.db.order.findMany({ where: { status: "open" }, orderBy: { receivedAt: "asc" } });
  const byPi = open.filter(order => [order.orderNo, order.piNumber].some(number => number && normalizeReference(number) === wanted));
  const matchesCustomer = (order: OrderRow) => !customerName || !order.customerName || sameCompany(order.customerName, customerName);
  const matchesPo = (order: OrderRow) => !!poNumber && !!order.poNumber && normalizeReference(order.poNumber) === normalizeReference(poNumber);
  requireThat(byPi.length <= 1, "Multiple orders match this invoice number. Check the reference in Navision.");
  if (byPi.length) {
    requireThat(matchesCustomer(byPi[0]) && (!poNumber || !byPi[0].poNumber || matchesPo(byPi[0])),
      "The invoice number belongs to a different customer or PO. Check the reference in Navision.");
    return byPi[0];
  }
  const candidates = open.filter(order => matchesPo(order) && matchesCustomer(order));
  requireThat(candidates.length <= 1, "Multiple orders match this PO. Check the invoice reference in Navision.");
  return candidates[0] ?? null;
}

/**
 * Records a confirmed proforma invoice. Three cases:
 *  - the order was captured from the customer's PO (same PO number): the PI's number and total replace the provisional ones;
 *  - the PI was imported before: nothing new;
 *  - no order exists (the customer ordered by email): the order starts from the PI. No PO is exported.
 * Nothing is posted anywhere: the PI was printed by Navision.
 */
export async function attachProformaInvoice(deps: Pick<Deps, "db" | "clock" | "navision" | "config">, actor: Actor, document: DocumentRow): Promise<{ orderNo: string | null }> {
  const { values } = await loadDocumentRow(deps, document);
  const piNumber = values.piNumber?.trim() || null;
  if (!piNumber) return { orderNo: null }; // without a PI number there is nothing to link; the document stays filed
  const poNumber = customerPoNumber(values.poNumber);
  const customerName = values.customerName ?? null;
  const amount = parseMoney(values.totalAmount);
  const totalAmount = amount ? formatMoney(amount) : null;
  const piDate = parseDateText(values.piDate);
  const issuedAt = piDate ? startOfBusinessDay(piDate, deps.config.timeZone) : document.receivedAt;
  const now = deps.clock.now();

  const existing = await findOrder(deps, piNumber, poNumber, customerName);
  if (existing) {
    const invoice = {
      piNumber, totalAmount: totalAmount ?? existing.totalAmount, currency: normalizeCurrency(values.currency) ?? existing.currency,
      customerNo: existing.customerNo, customerName: existing.customerName ?? customerName,
    };
    const unchanged = sameInvoice(existing, invoice, deps.config.fallbackCurrency);
    if (unchanged && existing.piDocumentId && existing.currency === invoice.currency) return { orderNo: existing.orderNo };
    requireThat(totalAmount || !existing.totalAmount, "Check the amount on the replacement invoice before attaching it.");
    const claimed = await deps.db.order.updateMany({
      where: invoiceGuard(existing), data: { ...invoice, piDocumentId: document.id, piIssuedAt: unchanged ? existing.piIssuedAt : issuedAt,
        fulfilmentRevision: { increment: 1 } },
    });
    requireThat(claimed.count === 1, "The invoice changed. Refresh the order before recording the invoice.");
    await reviewRevisedPayment(deps.db, deps, actor, existing, invoice);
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
    currency: normalizeCurrency(values.currency) ?? customer?.currency ?? null,
    totalAmount,
    piNumber,
    piDocumentId: document.id,
    piIssuedAt: issuedAt,
  };
  // The order number is the PI number. An order withdrawn earlier from this same PI (its type was changed) is opened again.
  const prior = await deps.db.order.findUnique({ where: { orderNo: piNumber }, select: { status: true } });
  if (prior) {
    const reopened = await deps.db.order.updateMany({
      where: { orderNo: piNumber, status: "cancelled", currentPoVersionId: null, paymentConfirmedAt: null,
        paymentReviewEventId: null, cancelReason: { in: Object.values(PI_WITHDRAWAL) } },
      data: { ...fields, cancelledAt: null, cancelledBy: null, cancelReason: null },
    });
    requireThat(reopened.count === 1, "This invoice number belongs to an existing or cancelled order. Check it in Navision.");
  } else {
    await deps.db.order.create({ data: { orderNo: piNumber, ...fields, createdAt: now } });
  }
  await recordAudit(deps, {
    actor,
    action: "order_created",
    entityType: "order",
    entityId: piNumber,
    orderNo: piNumber,
    summary: `${actor.name} recorded ${piNumber} for ${customer?.name ?? customerName ?? "an unknown customer"} from Spectra's proforma invoice (the customer ordered without a PO document). OrderFlow creates no sales order export for this PI.`,
  });
  return { orderNo: piNumber };
}

/** Undoes attachProformaInvoice when a person changes the document's type: an order that started from this PI is cancelled if nothing happened to it yet. */
export async function detachProformaInvoice(deps: Pick<Deps, "db" | "clock">, actor: Actor, document: DocumentRow, cause: DetachCause = "retyped"): Promise<void> {
  if (!document.routedId) return;
  const order = await deps.db.order.findUnique({ where: { orderNo: document.routedId } });
  if (!order) return;
  requireThat(!order.paymentConfirmedAt && !order.paymentReviewEventId, "This invoice is part of a confirmed payment. Keep the original document for Finance.");
  if (order.status !== "open" || (order.piDocumentId && order.piDocumentId !== document.id)) return;
  requireThat(!order.currentPoVersionId, "This confirmed invoice is attached to a PO. Record a replacement invoice before removing it.");
  const withdrawn = await deps.db.order.updateMany({
    where: { ...invoiceGuard(order), currentPoVersionId: null },
    data: {
      status: "cancelled",
      cancelledAt: deps.clock.now(),
      cancelledBy: actor.name,
      cancelReason: PI_WITHDRAWAL[cause],
      piDocumentId: null,
    },
  });
  requireThat(withdrawn.count === 1, "The order changed. Refresh it before withdrawing the invoice.");
  await recordAudit(deps, {
    actor,
    action: "order_cancelled",
    entityType: "order",
    entityId: order.orderNo,
    orderNo: order.orderNo,
    summary: `${order.orderNo} was withdrawn because ${DETACH_WORDS[cause].because(actor.name, document.fileName)}.`,
  });
}
