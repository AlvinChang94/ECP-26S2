// What: reads the Outbox (every notification the system produced) and sends drafts a person has reviewed.
// Who calls it: the Outbox page, and pages that show the messages of one order, SPR or shipment.
// To extend: messages are created through deps.notifier.send(); this file only lists them and handles drafts.
import { enqueue } from "@/adapters/notifier";
import type { Actor, AuditInput } from "@/domain/audit";
import type { Db, OrderRow } from "@/adapters/db";
import { displayMoney } from "@/domain/money";
import { NOTIFICATION_TYPES, type OutgoingMessage, type NotificationType } from "@/domain/notifications";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat } from "./errors";

/** Keep the history, including accepted SES deliveries. A superseded queue entry
 * must not suppress a future notice if the same deadline is reinstated. */
export async function retirePendingNotices(db: Pick<Db, "outboxMessage">,
  filter: { entityId: string; entityType?: string; type?: NotificationType } | { id: { in: number[] } },
  reason = "The purchase changed before dispatch.") {
  await db.outboxMessage.updateMany({
    where: { ...filter, dispatchState: "pending", deliveredAt: null },
    data: { dispatchState: "superseded", dedupeKey: null, deliveryError: reason },
  });
}

/** A deadline can change between the sweep and dispatch. Serialize its last check
 * with the purchase revision and commit the notice and audit before contacting SES. */
export async function sendDeadlineNotice(
  deps: Pick<Deps, "clock" | "db" | "notifier">,
  message: OutgoingMessage,
  event: AuditInput,
  current: (db: Pick<Db, "vendorOrder" | "shipment">) => Promise<boolean>,
) {
  const id = await deps.db.$transaction(async db => {
    if (!await current(db)) return;
    const notice = await enqueue(db, deps.clock, message);
    if (notice.duplicate) return;
    await recordAudit({ db, clock: deps.clock }, event);
    return notice.id;
  }).catch(async error => {
    // A concurrent tick may have committed the same unique key first.
    if (message.dedupeKey && (error?.code === "P2002" || error?.code === "P2034") &&
        await deps.db.outboxMessage.findUnique({ where: { dedupeKey: message.dedupeKey }, select: { id: true } })) return;
    throw error;
  });
  if (!id) return false;
  await deps.notifier.deliver(id);
  return true;
}

export type OutboxFilter = {
  type?: string;
  orderNo?: string;
  entityType?: string;
  entityId?: string;
  limit?: number;
  /** Display names and addresses can be reassigned. Personal views require the original staff ID. */
  recipient?: { id: string };
};

export async function listOutbox(deps: Pick<Deps, "db">, filter: OutboxFilter = {}) {
  return deps.db.outboxMessage.findMany({
    where: {
      ...(filter.type ? { type: filter.type } : {}),
      ...(filter.orderNo ? { orderNo: filter.orderNo } : {}),
      ...(filter.entityType ? { entityType: filter.entityType } : {}),
      ...(filter.entityId ? { entityId: filter.entityId } : {}),
      ...(filter.recipient ? { recipientStaffId: filter.recipient.id } : {}),
    },
    orderBy: { id: "desc" },
    take: filter.limit ?? 200,
  });
}

export function notificationLabel(type: string): string {
  return NOTIFICATION_TYPES[type as NotificationType] ?? type;
}

// Check complete values so e.g. PI-1001 cannot be substituted with PI-10010.
export function hasReminderFacts(text: string, order: OrderRow, fallbackCurrency: string) {
  const amount = `${order.currency ?? fallbackCurrency} ${displayMoney(order.totalAmount)}`;
  return [order.piNumber, order.poNumber, order.customerName, amount].every(fact => {
    if (!fact) return true;
    const literal = fact.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}]|[.,]\\d)`, "u").test(text);
  });
}

/** A draft can outlive its invoice. Recheck before an AI request, saving its answer or sending. */
export async function reminderForReview(db: Pick<Db, "order" | "outboxMessage">, messageId: number, fallbackCurrency: string, expectedBody?: string) {
  const message = await db.outboxMessage.findUnique({ where: { id: messageId } });
  requireThat(message?.type === "customer_payment_reminder" && message.orderNo, "Choose a customer payment reminder.");
  requireThat(message.status === "draft", "That message was already sent.");
  requireThat(expectedBody === undefined || message.body === expectedBody, "The draft changed while AI was working. Refresh before trying again.");
  const order = await db.order.findUnique({ where: { orderNo: message.orderNo } });
  requireThat(order?.status === "open" && order.piNumber && order.totalAmount, "The invoice is no longer open.");
  requireThat(!order.paymentReviewEventId, "Finance must reconcile the revised invoice before any reminder.");
  requireThat(!order.paymentConfirmedAt, "This invoice is already paid.");
  requireThat(hasReminderFacts(message.body, order, fallbackCurrency), "The invoice changed. Create a new reminder.");
  return { message, order };
}

/**
 * Sends a draft: a person has reviewed (and possibly edited) the text and clicked Send.
 * Locally "sent" means the status changes in the Outbox; with NOTIFIER=ses the email is then sent through Amazon SES.
 */
export async function sendDraft(
  deps: Pick<Deps, "db" | "clock" | "notifier" | "config">,
  actor: Actor,
  messageId: number,
  edited: { subject: string; body: string },
): Promise<void> {
  requireThat(actor.role === "finance", "Only Finance can send a payment reminder.");
  requireThat(edited.subject.trim().length > 0 && edited.body.trim().length > 0, "A message needs a subject and a text.");
  const now = deps.clock.now();
  await deps.db.$transaction(async db => {
    const { message } = await reminderForReview(db, messageId, deps.config.fallbackCurrency);
    const claimed = await db.outboxMessage.updateMany({
      where: { id: messageId, status: "draft" },
      data: { subject: edited.subject.trim(), body: edited.body.trim(), status: "sent", dispatchState: "pending", sentAt: now, sentBy: actor.name },
    });
    requireThat(claimed.count === 1, "That message was already sent.");
    await recordAudit({ db, clock: deps.clock }, {
      actor,
      action: "payment_reminder_sent",
      entityType: "outbox",
      entityId: String(messageId),
      orderNo: message.orderNo,
      summary: `${actor.name} reviewed and sent "${edited.subject.trim()}" to ${message.toName}.`,
    });
  }, { isolationLevel: "Serializable" });
  await deps.notifier.deliver(messageId);
}
