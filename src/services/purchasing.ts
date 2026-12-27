import { z } from "zod";
import { PurchaseOrderSchema } from "@/adapters/navision/schemas";
import type { Actor } from "@/domain/audit";
import type { NavPurchaseOrder } from "@/domain/navision";
import { formatMoney, toMoney } from "@/domain/money";
import { businessDate, endOfBusinessDay, parseDateText } from "@/domain/time";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat, UserError } from "./errors";
import { retirePendingNotices } from "./outbox";
import { findOrCreateShipment, lockShipment } from "./shipments";

export class PurchaseChanged extends UserError {
  constructor() { super("The purchase changed. Refresh before deciding."); }
}

type Review = {
  sprNo: string;
  revision: number;
  action: string;
  quantity: number;
  documentsDue: string;
  paymentDue: string;
  reason: string;
};

export async function purchaseForReview(deps: Pick<Deps, "db" | "config">, sprNo: string) {
  const order = await deps.db.vendorOrder.findUnique({ where: { sprNo } });
  if (!order) return null;
  const received = order.status === "released" ? (await deps.db.goodsArrival.aggregate({
    where: { poNumber: order.poNumber }, _sum: { quantity: true },
  }))._sum.quantity ?? 0 : 0;
  // The stored boundary is the next midnight in the configured business zone.
  const documentsDue = order.documentsDueAt
    ? businessDate(new Date(order.documentsDueAt.getTime() - 1), deps.config.timeZone) : null;
  return { ...order, documentsDue, received, remaining: order.status === "cancelled" ? 0 : Math.max(0, order.quantity - received) };
}

// The release is internal. It feeds the receipt and Finance boards, with no ERP posting or email to a vendor.
export async function reviewPurchase(deps: Deps, actor: Actor, input: Review) {
  requireThat(deps.auth && actor.role === "purchase" && actor.id, "Only Purchase may release or amend vendor orders.");
  const { sprNo, action, revision } = input;
  const cancelling = action === "cancel";
  const closeRemainder = action === "cancel_remaining";
  requireThat(cancelling || closeRemainder || action === "release", "Choose release or cancel.");
  const [spr, draft] = await Promise.all([
    deps.db.spr.findUnique({ where: { sprNo } }), purchaseForReview(deps, sprNo),
  ]);
  requireThat(spr?.status === "Approved" && draft, "There is no active approved purchase to review.");
  if (revision !== draft.revision) throw new PurchaseChanged();
  requireThat(draft.status !== "cancelled", "This purchase has already been cancelled.");
  const { poNumber, received, remaining } = draft;
  if (closeRemainder) {
    requireThat(draft.status === "released" && received > 0 && remaining > 0, "Only a partially received purchase has a balance to cancel.");
  }
  // A cancellation cannot supply a new price, quantity or deadline. The receipt
  // write increments this same revision, so an arrival invalidates an old form.
  const quantity = closeRemainder ? received : cancelling ? 0 : input.quantity;
  requireThat(cancelling || (Number.isSafeInteger(quantity) && quantity > 0 && quantity <= spr.quantity), "Quantity must be within the approved SPR.");
  requireThat(received <= quantity, "The change would discard goods already received.");
  const reason = input.reason.trim();
  requireThat((!cancelling && draft.status === "draft" && quantity === spr.quantity) || reason.length >= 3, "Give a reason for the change.");
  const now = deps.clock.now();
  const status = cancelling ? "cancelled" : "released";
  const actorId = actor.id;
  return deps.db.$transaction(async db => {
    const source = spr.sourceOrderNo ? await db.order.findUnique({ where: { orderNo: spr.sourceOrderNo } }) : null;
    requireThat(cancelling || closeRemainder || !spr.sourceOrderNo || source?.status === "open", "The customer order is closed.");
    const previous = draft.purchaseJson ? PurchaseOrderSchema.parse(JSON.parse(draft.purchaseJson)) : null;
    const orderedOn = previous?.orderDate ?? businessDate(draft.createdAt, deps.config.timeZone);
    const paymentDueDate = closeRemainder ? draft.paymentDueDate : parseDateText(input.paymentDue);
    const docs = parseDateText(input.documentsDue);
    const documentsDueAt = closeRemainder ? draft.documentsDueAt : docs ? endOfBusinessDay(docs, deps.config.timeZone) : null;
    if (!cancelling) {
      requireThat(paymentDueDate && documentsDueAt, "Set both deadlines before releasing this purchase.");
      requireThat((closeRemainder || (docs && docs >= orderedOn)) && paymentDueDate >= orderedOn, "Deadlines must be on or after the order date.");
    }
    const purchase: NavPurchaseOrder = {
      poNumber, vendorId: spr.vendorId, vendorName: spr.vendorName, currency: spr.currency, orderDate: orderedOn,
      forCustomerPoNumber: source?.poNumber ?? previous?.forCustomerPoNumber ?? null,
      documentsDueAt: documentsDueAt?.toISOString() ?? null, paymentDueDate, paid: false,
      totalAmount: formatMoney(toMoney(spr.unitPrice).times(quantity)),
      lines: [{ itemNo: spr.partNo, quantity, unitPrice: spr.unitPrice }],
    };
    const purchaseJson = JSON.stringify(purchase);
    const claim = await db.vendorOrder.updateMany({ where: { sprNo, revision, status: draft.status }, data: {
      status, revision: { increment: 1 }, reviewedBy: actorId, reviewedAt: now,
      ...(cancelling ? {} : { purchaseJson, quantity, paymentDueDate, documentsDueAt }),
    } });
    if (claim.count !== 1) throw new PurchaseChanged();

    if (draft.status === "released" && (cancelling || paymentDueDate !== draft.paymentDueDate || quantity !== draft.quantity)) {
      await retirePendingNotices(db, { type: "vendor_payment_due", entityId: poNumber });
    }
    if (cancelling || (draft.status === "released" && documentsDueAt?.getTime() !== draft.documentsDueAt?.getTime())) {
      const tracked = await db.shipment.findUnique({ where: { direction_reference: { direction: "inbound", reference: poNumber } } });
      if (tracked) {
        const { shipmentNo } = tracked;
        if (cancelling) {
          const evidence = await db.shipmentDocument.count({ where: { shipmentNo } });
          requireThat(!evidence, "Resolve the linked documents before cancelling a tracked shipment.");
          await db.shipment.delete({ where: { shipmentNo } });
        }
        await retirePendingNotices(db, { entityType: "shipment", entityId: shipmentNo, ...(cancelling ? {} : { type: "document_due_alert" }) });
      }
    }
    await recordAudit({ db, clock: deps.clock }, { actor, action: "vendor_order_changed", entityType: "spr", entityId: sprNo, orderNo: spr.sourceOrderNo,
      oldValue: draft.purchaseJson, newValue: cancelling ? null : purchaseJson, reason: reason || null,
      summary: closeRemainder
        ? `${actor.name} cancelled the remaining ${remaining} units of ${poNumber}. ${received} received units remain payable at ${spr.currency} ${purchase.totalAmount} in total.`
        : `${actor.name} ${status} ${poNumber} for ${cancelling ? draft.quantity : quantity} units.` });
    if (!cancelling) {
      const { shipment, created } = await findOrCreateShipment({ db, clock: deps.clock, config: deps.config }, actor, {
        direction: "inbound", reference: poNumber, partyName: spr.vendorName, orderNo: spr.sourceOrderNo, dueAt: documentsDueAt,
      });
      return { shipmentNo: shipment.shipmentNo, created };
    }
  });
}

export async function recordArrival(deps: Deps, actor: Actor, input: { shipmentNo: string; itemNo: string; quantity: number; id: string }) {
  requireThat(deps.auth && actor.role === "purchase" && actor.id, "Only Purchase can record goods receipts.");
  const shipment = await deps.db.shipment.findUnique({ where: { shipmentNo: input.shipmentNo } });
  requireThat(shipment?.direction === "inbound", "Choose an inbound shipment.");
  const poNumber = shipment.reference;
  const order = await deps.navision.getPurchaseOrder(poNumber);
  requireThat(order && order.lines.some(line => line.itemNo === input.itemNo), "The part is not on this purchase order.");
  requireThat(Number.isSafeInteger(input.quantity) && input.quantity > 0 && input.quantity < 1_000_000_000, "Enter a positive quantity.");
  requireThat(z.uuid().safeParse(input.id).success, "A receipt ID is required.");
  const id = input.id.toLowerCase();
  const actorId = actor.id;
  const replay = async () => {
    const prior = await deps.db.goodsArrival.findUnique({ where: { id } });
    if (!prior) return false;
    requireThat(prior.poNumber === poNumber && prior.itemNo === input.itemNo && prior.quantity === input.quantity && prior.actorId === actorId, "Receipt ID already used.");
    return true;
  };
  if (await replay()) return;
  await deps.db.$transaction(async db => {
    if (poNumber.startsWith("VPO-SPR-")) {
      const lock = await db.vendorOrder.updateMany({ where: { poNumber, status: "released" }, data: { revision: { increment: 1 } } });
      requireThat(lock.count === 1, "The purchase is no longer open.");
    }
    await lockShipment(db, input.shipmentNo);
    const current = await db.shipment.findUnique({ where: { shipmentNo: input.shipmentNo } });
    requireThat(current?.direction === "inbound" && current.reference === poNumber, "The shipment changed. Check the purchase order again.");
    await db.goodsArrival.create({ data: { id, poNumber, itemNo: input.itemNo, quantity: input.quantity, receivedAt: deps.clock.now(), actorId } });
    await recordAudit({ db, clock: deps.clock }, { actor, action: "goods_arrived", entityType: "shipment", entityId: input.shipmentNo,
      orderNo: current.orderNo, summary: actor.name + " recorded " + input.quantity + " units of " + input.itemNo + " against " + poNumber + "." });
  }).catch(async error => {
    if (error?.code === "P2002" && await replay()) return;
    throw error;
  });
}
