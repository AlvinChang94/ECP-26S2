import type { Db, OrderRow } from "@/adapters/db";
import { enqueue } from "@/adapters/notifier";
import type { Actor } from "@/domain/audit";
import { displayMoney, moneyEquals, normalizeCurrency } from "@/domain/money";
import { buildWarehousePaymentHold } from "@/domain/notifications";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";

type Invoice = Pick<OrderRow, "piNumber" | "customerNo" | "customerName" | "totalAmount" | "currency">;

function invoiceFields(order: Invoice) {
  const { piNumber, customerNo, customerName, totalAmount, currency } = order;
  return { piNumber, customerNo, customerName, totalAmount, currency };
}

/** Use the same optimistic lock for a Sales export, an incoming PI and Finance confirmation. */
export function invoiceGuard(order: OrderRow) {
  const { orderNo, piDocumentId, piIssuedAt, paymentConfirmedAt, paymentReviewEventId } = order;
  return { orderNo, status: "open", ...invoiceFields(order), piDocumentId, piIssuedAt, paymentConfirmedAt, paymentReviewEventId };
}

export function sameInvoice(before: Invoice, after: Invoice, fallbackCurrency: string) {
  const customer = (name: string | null) => name?.trim().replace(/\s+/g, " ").toUpperCase();
  return before.piNumber === after.piNumber && before.customerNo === after.customerNo &&
    customer(before.customerName) === customer(after.customerName) &&
    (normalizeCurrency(before.currency) ?? fallbackCurrency) === (normalizeCurrency(after.currency) ?? fallbackCurrency) &&
    (before.totalAmount === after.totalAmount || moneyEquals(before.totalAmount, after.totalAmount));
}

function describe(invoice: Invoice, fallbackCurrency: string) {
  return `${invoice.piNumber} for ${invoice.customerName ?? "unknown customer"} (${invoice.currency ?? fallbackCurrency} ${displayMoney(invoice.totalAmount)})`;
}

/** Called in the same transaction, after claiming the order with invoiceGuard. */
export async function reviewRevisedPayment(
  db: Pick<Db, "order" | "paymentProof" | "auditEvent" | "outboxMessage">,
  deps: Pick<Deps, "clock" | "config">, actor: Actor, order: OrderRow, next: Invoice,
) {
  const { orderNo, paymentConfirmedAt, paymentConfirmedBy, paymentConfirmNote } = order;
  const { fallbackCurrency } = deps.config;
  if (!paymentConfirmedAt || sameInvoice(order, next, fallbackCurrency)) return;

  const paymentReviewEventId = await recordAudit({ db, clock: deps.clock }, {
    actor, action: "payment_review_required", entityType: "order", entityId: orderNo, orderNo,
    oldValue: JSON.stringify({ ...invoiceFields(order), piDocumentId: order.piDocumentId, paymentConfirmedAt, paymentConfirmedBy, paymentConfirmNote }),
    newValue: JSON.stringify(invoiceFields(next)),
    summary: `Finance confirmed ${describe(order, fallbackCurrency)}. Check that payment against the revised invoice ${describe(next, fallbackCurrency)}.`,
  });
  await db.order.update({ where: { orderNo }, data: {
    paymentConfirmedAt: null, paymentConfirmedBy: null, paymentConfirmNote: null, paymentReviewEventId,
  } });
  await db.paymentProof.updateMany({ where: { orderNo, lockedAt: null }, data: { lockedAt: paymentConfirmedAt } });

  // The worker delivers the hold after commit. Never send an older queued release afterwards.
  const previous = await db.outboxMessage.findFirst({ where: { orderNo, type: "warehouse_payment_confirmed" },
    select: { toName: true, toAddress: true }, orderBy: { id: "desc" } });
  if (previous) {
    await db.outboxMessage.updateMany({
      where: { orderNo, type: "warehouse_payment_confirmed", dispatchState: "pending" },
      data: { dispatchState: "superseded", deliveryError: "Invoice revised before dispatch." },
    });
    await enqueue(db, deps.clock, buildWarehousePaymentHold(previous, orderNo, paymentReviewEventId));
  }
}
