// What: the list of notification types and the plain-text templates that build each message.
// Who calls it: services build a message here and hand it to the Notifier adapter (the POC writes it to the Outbox table).
// To extend: add a type to NOTIFICATION_TYPES, write a build...() function below, and call it from a service. See the guide recipe.
import { sha256OfText } from "./hash";
import type { VendorPaymentDue } from "./payment/status";
import { SELLER_NAME } from "./organization";
import { displayMoney } from "./money";
import { formatDate, formatDateTime } from "./time";

export const NOTIFICATION_TYPES = {
  spr_approval_request: "SPR approval request",
  spr_reminder: "SPR reminder",
  spr_escalation: "SPR sent to stand-in",
  spr_decision: "SPR decision",
  spr_lapsed: "SPR: every approval link expired",
  warehouse_payment_hold: "Warehouse payment hold",
  warehouse_payment_confirmed: "Warehouse: payment confirmed",
  customer_payment_reminder: "Customer payment reminder",
  vendor_payment_due: "Vendor payment due",
  document_due_alert: "Document due-date alert",
  document_request: "Document request",
  task_assigned: "Task assigned",
  ship_date_alert: "Ship-date alert",
} as const;

export type NotificationType = keyof typeof NOTIFICATION_TYPES;

/** "email" stands in for Amazon SES, "chat" for an SNS topic (for example a team channel). */
export type NotificationChannel = "email" | "chat";

export type OutgoingMessage = {
  type: NotificationType;
  channel: NotificationChannel;
  recipientStaffId?: string;
  toName: string;
  toAddress: string;
  subject: string;
  body: string;
  /** "draft" means a person must review it and click Send. Default is "sent". */
  status?: "sent" | "draft";
  entityType?: string;
  entityId?: string;
  orderNo?: string | null;
  /** Set for reminders: the same key is never written twice, however often the job runs. */
  dedupeKey?: string;
};

type Recipient = { id?: string; name: string; email: string };

function toStaff(recipient: Recipient) {
  return { ...to(recipient), recipientStaffId: recipient.id };
}

function to(recipient: Recipient): Pick<OutgoingMessage, "toName" | "toAddress"> {
  return { toName: recipient.name, toAddress: recipient.email };
}

// ------------------------------------------------------------------ story 3: SPR

export type SprMessageData = {
  sprNo: string;
  partNo: string;
  description: string;
  vendorName: string;
  quantity: number;
  unitPrice: string;
  currency: string;
  totalAmount: string;
  reason: string;
  requestedBy: string;
  stockQty: number | null;
  approvalUrl: string;
  linkExpiresAt: Date;
  timeZone?: string;
  /** Set while an appeal waits: the first rejection and the product manager's new reason. Null on a first submission. */
  appeal: { rejectedBy: string; remarks: string | null; reason: string } | null;
};

/** Reminder keys carry the round, so the reminders of an appeal are not mistaken for those of the first submission. */
function round(data: SprMessageData): string {
  return data.appeal ? ":appeal" : "";
}

function appealLines(data: SprMessageData): string[] {
  if (!data.appeal) return [];
  return [
    `This is an appeal. ${data.appeal.rejectedBy} rejected it first, with the remarks: ${data.appeal.remarks ?? "(none)"}`,
    `Reason for the appeal: ${data.appeal.reason}`,
    "If it is rejected again, the case is closed.",
    "",
  ];
}

function sprFacts(data: SprMessageData): string {
  return [
    ...appealLines(data),
    `SPR: ${data.sprNo}`,
    `Part: ${data.partNo} (${data.description})`,
    `Vendor: ${data.vendorName}`,
    `Quantity: ${data.quantity} at ${data.currency} ${displayMoney(data.unitPrice)} each = ${data.currency} ${displayMoney(data.totalAmount)}`,
    `Stock on hand: ${data.stockQty === null ? "unknown" : data.stockQty}`,
    `Reason: ${data.reason}`,
    `Requested by: ${data.requestedBy}`,
    "",
    `Review the evidence and approve or reject here (no login needed):`,
    data.approvalUrl,
    `This link works once and expires on ${formatDateTime(data.linkExpiresAt, data.timeZone)}.`,
  ].join("\n");
}

export function buildSprApprovalRequest(recipient: Recipient, data: SprMessageData, routingNote: string | null): OutgoingMessage {
  const intro = routingNote ? `${routingNote}\n\n` : "";
  return {
    type: "spr_approval_request",
    channel: "email",
    ...toStaff(recipient),
    subject: data.appeal ? `${data.sprNo} appeal: decision needed again for ${data.quantity} x ${data.partNo}` : `${data.sprNo}: approval needed for ${data.quantity} x ${data.partNo}`,
    body: `Hello ${recipient.name},\n\n${intro}${data.appeal ? "An appealed SPR is waiting for your decision." : "An SPR is waiting for your decision."}\n\n${sprFacts(data)}`,
    entityType: "spr",
    entityId: data.sprNo,
  };
}

export function buildSprReminder(recipient: Recipient, data: SprMessageData, hoursWaiting: number): OutgoingMessage {
  return {
    type: "spr_reminder",
    channel: "email",
    ...toStaff(recipient),
    subject: `Reminder: ${data.sprNo} has waited ${hoursWaiting} hours for a decision`,
    body: `Hello ${recipient.name},\n\n${data.sprNo} was submitted ${hoursWaiting} hours ago and still needs a decision.\n\n${sprFacts(data)}`,
    entityType: "spr",
    entityId: data.sprNo,
    dedupeKey: `spr-reminder:${data.sprNo}${round(data)}:${hoursWaiting}h`,
  };
}

/**
 * To the product manager: nobody decided and every approval link has expired. The system cannot escalate further
 * (there is no one above the stand-in), so a person chooses the next step.
 */
export function buildSprLapsed(requester: Recipient, data: { sprNo: string; partNo: string; quantity: number; assignedTo: string; hoursWaiting: number; lastLinkExpiredAt: Date; timeZone?: string }): OutgoingMessage {
  return {
    type: "spr_lapsed",
    channel: "email",
    ...toStaff(requester),
    subject: `${data.sprNo}: no decision after ${data.hoursWaiting} hours, and every approval link has expired`,
    body:
      `Hello ${requester.name},

${data.sprNo} (${data.quantity} x ${data.partNo}) is still waiting for ${data.assignedTo}. ` +
      `Every approval link has expired (the last one on ${formatDateTime(data.lastLinkExpiredAt, data.timeZone)}), and reminders have stopped.

` +
      `What you can do: open ${data.sprNo} and click "Send a new approval link", or contact ${data.assignedTo} directly. ` +
      `The SPR stays open until someone decides it; nothing is approved or rejected by itself.`,
    entityType: "spr",
    entityId: data.sprNo,
    dedupeKey: `spr-lapsed:${data.sprNo}:${data.lastLinkExpiredAt.toISOString()}`,
  };
}

export function buildSprEscalation(standIn: Recipient, data: SprMessageData, hoursWaiting: number, approverName: string): OutgoingMessage {
  return {
    type: "spr_escalation",
    channel: "email",
    ...toStaff(standIn),
    subject: `${data.sprNo} needs your decision as stand-in for ${approverName}`,
    body:
      `Hello ${standIn.name},\n\n${data.sprNo} has waited ${hoursWaiting} hours without a decision from ${approverName}, ` +
      `so it now comes to you as the stand-in.\n\n${sprFacts(data)}`,
    entityType: "spr",
    entityId: data.sprNo,
    dedupeKey: `spr-escalation:${data.sprNo}${round(data)}:${hoursWaiting}h`,
  };
}

export function buildSprDecision(
  requester: Recipient,
  data: {
    sprNo: string;
    partNo: string;
    quantity: number;
    decision: "Approved" | "Rejected";
    decidedBy: string;
    remarks: string | null;
    /** True for the first rejection: the product manager may appeal once. False after an appeal: the case is closed. */
    canAppeal: boolean;
  },
): OutgoingMessage {
  return {
    type: "spr_decision",
    channel: "email",
    ...toStaff(requester),
    subject: `${data.sprNo} was ${data.decision.toLowerCase()} by ${data.decidedBy}`,
    body:
      `Hello ${requester.name},\n\n${data.sprNo} (${data.quantity} x ${data.partNo}) was ${data.decision.toLowerCase()} by ${data.decidedBy}.\n` +
      `Remarks: ${data.remarks && data.remarks.trim() ? data.remarks : "(none)"}\n\n` +
      (data.decision === "Approved"
        ? "Next step: the purchase team prepares the vendor PO. Nothing has been sent to the vendor or to Navision automatically."
        : data.canAppeal
          ? `No purchase will be made for this SPR as it stands. If you have another reason, you can appeal once: open ${data.sprNo} and click "Appeal". A second rejection closes the case.`
          : "This was the decision on your appeal, so the case is closed. No purchase will be made for this SPR. Raise a new SPR if the stock is still needed."),
    entityType: "spr",
    entityId: data.sprNo,
  };
}

// ------------------------------------------------------------------ story 4: payments

export function buildWarehousePaymentHold(
  recipient: Pick<OutgoingMessage, "toName" | "toAddress">, orderNo: string, reviewEventId: number,
): OutgoingMessage {
  return {
    type: "warehouse_payment_hold", channel: "chat", ...recipient,
    subject: `${orderNo} has a revised invoice. Pause packing.`,
    body: `The earlier payment confirmation for ${orderNo} covered a different invoice. Hold any remaining units until Finance checks the revision.`,
    entityType: "order", entityId: orderNo, orderNo, dedupeKey: `warehouse-hold:${reviewEventId}`,
  };
}

export function buildWarehousePaymentConfirmed(
  warehouse: Recipient,
  data: { orderNo: string; customerName: string; piNumber: string; confirmedBy: string; promisedShipDate: string | null; reviewEventId?: number | null },
): OutgoingMessage {
  return {
    type: "warehouse_payment_confirmed",
    channel: "chat",
    ...to(warehouse),
    subject: data.reviewEventId ? `${data.orderNo} revised payment confirmed` : `${data.orderNo}: payment confirmed, ready to pack`,
    body:
      `Payment for ${data.orderNo} (${data.customerName}, ${data.piNumber}) was confirmed by ${data.confirmedBy} in Finance.\n` +
      (data.reviewEventId ? "This replaces the earlier notice. Check the remaining quantities before packing." : "The order can be packed.") +
      (data.promisedShipDate ? ` Promised ship date: ${formatDate(data.promisedShipDate)}.` : ""),
    entityType: "order",
    entityId: data.orderNo,
    orderNo: data.orderNo,
    dedupeKey: data.reviewEventId ? `warehouse-reconciled:${data.reviewEventId}` : `warehouse-paid:${data.orderNo}`,
  };
}

/**
 * The reminder text for a late payer. This template is the source of the wording; an LLM may only reword it,
 * and Finance always reviews the draft before clicking Send.
 */
export function buildCustomerPaymentReminder(
  customer: Recipient,
  data: { orderNo: string; piNumber: string; poNumber: string | null; currency: string; amount: string; daysWaiting: number; senderName: string },
): OutgoingMessage {
  return {
    type: "customer_payment_reminder",
    channel: "email",
    ...to(customer),
    subject: `Payment reminder for ${data.piNumber}`,
    body:
      `Dear ${customer.name},\n\n` +
      `This is a friendly reminder that payment of ${data.currency} ${displayMoney(data.amount)} for proforma invoice ${data.piNumber}` +
      (data.poNumber ? ` (your PO ${data.poNumber})` : "") +
      ` is still outstanding after ${data.daysWaiting} days.\n\n` +
      `Your order will be packed and shipped as soon as payment is confirmed. ` +
      `If you have already paid, please send us the proof of payment so we can match it.\n\n` +
      `Thank you,\n${data.senderName}\n${SELLER_NAME}`,
    status: "draft",
    entityType: "order",
    entityId: data.orderNo,
    orderNo: data.orderNo,
  };
}

// A receipt changes the PO revision, but only a change to payment facts needs a new reminder.
export function vendorPaymentKey(payment: VendorPaymentDue, daysBefore: number) {
  const { poNumber, dueDate, vendorName, currency, amount } = payment;
  const terms = sha256OfText(JSON.stringify([poNumber, dueDate, vendorName, currency, amount]));
  return `vendor-payment:${terms}:${daysBefore}d`;
}

export function vendorPaymentSubject(data: VendorPaymentDue) {
  return `Vendor payment due ${formatDate(data.dueDate)}: ${data.vendorName} ${data.currency} ${displayMoney(data.amount)}`;
}

export function buildVendorPaymentDue(
  finance: Recipient,
  data: VendorPaymentDue & { reminderDaysBefore: number },
): OutgoingMessage {
  return {
    type: "vendor_payment_due",
    channel: "email",
    ...toStaff(finance),
    subject: vendorPaymentSubject(data),
    body:
      `Payment of ${data.currency} ${displayMoney(data.amount)} to ${data.vendorName} for ${data.poNumber} is due on ${formatDate(data.dueDate)} ` +
      `(${data.daysUntilDue === 0 ? "today" : `in ${data.daysUntilDue} day${data.daysUntilDue === 1 ? "" : "s"}`}).`,
    entityType: "payment",
    entityId: data.poNumber,
    dedupeKey: vendorPaymentKey(data, data.reminderDaysBefore),
  };
}

// ------------------------------------------------------------------ story 5: shipments

/** "AWB or BL", "AWB or BL and Import permit", "Invoice, Packing list and Import permit". */
function listInWords(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** The Outbox key of a due-date alert. The due date is part of it: if the due date moves, the alert for the new date is written again. */
export function documentDueAlertKey(shipmentNo: string, dueAt: Date, overdue: boolean): string {
  return `doc-due:${shipmentNo}:${dueAt.toISOString()}:${overdue ? "overdue" : "soon"}`;
}

/** The Outbox key of a ship-date alert: one per order and promised date. */
export function shipDateAlertKey(orderNo: string, promisedShipDate: string): string {
  return `ship-date:${orderNo}:${promisedShipDate}`;
}

/** One alert per shipment and stage (due soon, overdue) that names every required document still missing. */
export function buildDocumentDueAlert(
  owner: Recipient,
  data: { shipmentNo: string; reference: string; partyName: string; documentLabels: string[]; dueAt: Date; timeZone?: string; overdue: boolean; orderNo: string | null },
): OutgoingMessage {
  const documents = listInWords(data.documentLabels);
  const plural = data.documentLabels.length > 1;
  return {
    type: "document_due_alert",
    channel: "email",
    ...toStaff(owner),
    subject: `${documents} ${data.overdue ? "overdue" : "due soon"} for ${data.reference} (${data.partyName})`,
    body:
      `${documents} ${plural ? "are" : "is"} still missing for ${data.reference} (${data.partyName}, shipment ${data.shipmentNo}` +
      (data.orderNo ? `, for order ${data.orderNo}` : "") +
      `).
` +
      `${plural ? "They" : "It"} ${data.overdue ? (plural ? "were" : "was") : plural ? "are" : "is"} due on ${formatDateTime(data.dueAt, data.timeZone)}.
` +
      `Please request ${plural ? "the documents" : "the document"} and record the outcome on the shipment page.`,
    entityType: "shipment",
    entityId: data.shipmentNo,
    orderNo: data.orderNo,
    dedupeKey: documentDueAlertKey(data.shipmentNo, data.dueAt, data.overdue),
  };
}

export function buildDocumentRequest(
  party: Recipient,
  data: { shipmentNo: string; reference: string; documentLabel: string; requestedBy: string; orderNo: string | null },
): OutgoingMessage {
  return {
    type: "document_request",
    channel: "email",
    ...to(party),
    subject: `Request: ${data.documentLabel} for ${data.reference}`,
    body:
      `Hello ${party.name},\n\nWe have not yet received the ${data.documentLabel} for ${data.reference}. ` +
      `Please send it as a PDF by reply.\n\nThank you,\n${data.requestedBy}\n${SELLER_NAME}`,
    entityType: "shipment",
    entityId: data.shipmentNo,
    orderNo: data.orderNo,
  };
}

export function buildTaskAssigned(
  assignee: Recipient,
  data: { shipmentNo: string; reference: string; assignedBy: string; summary: string; orderNo: string | null },
): OutgoingMessage {
  return {
    type: "task_assigned",
    channel: "email",
    ...toStaff(assignee),
    subject: `Assigned to you: ${data.reference} (${data.shipmentNo})`,
    body: `Hello ${assignee.name},\n\n${data.assignedBy} assigned shipment ${data.shipmentNo} (${data.reference}) to you.\n${data.summary}`,
    entityType: "shipment",
    entityId: data.shipmentNo,
    orderNo: data.orderNo,
  };
}

// ------------------------------------------------------------------ story 6: order dashboard

export function buildShipDateAlert(
  owner: Recipient,
  data: { orderNo: string; customerName: string; promisedShipDate: string; statusLabel: string; blockerReason: string | null; nextAction: string },
): OutgoingMessage {
  return {
    type: "ship_date_alert",
    channel: "email",
    ...toStaff(owner),
    subject: `${data.orderNo} may miss its promised ship date (${formatDate(data.promisedShipDate)})`,
    body:
      `${data.orderNo} for ${data.customerName} is promised to ship on ${formatDate(data.promisedShipDate)} and is still "${data.statusLabel}".\n` +
      (data.blockerReason ? `Reason: ${data.blockerReason}\n` : "") +
      `Next action: ${data.nextAction}`,
    entityType: "order",
    entityId: data.orderNo,
    orderNo: data.orderNo,
    dedupeKey: shipDateAlertKey(data.orderNo, data.promisedShipDate),
  };
}
