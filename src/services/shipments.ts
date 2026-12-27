// What: story 5. Attaches shipping documents to a shipment, compares quantities, checks the required documents, alerts before the due date.
// Who calls it: the shipments pages and actions, the intake router (a confirmed shipping document), runDueJobs, the order dashboard, the seed.
// To extend: the rules are in src/domain/shipment/assess.ts. This file only gathers documents and Navision data for them. We detect and alert, never prevent.
import type { DocumentRow, OrderRow, ShipmentDocumentRow, ShipmentRow } from "@/adapters/db";
import { enqueue } from "@/adapters/notifier";
import { sha256OfText } from "@/domain/hash";
import { canActOnShipment, canOpen } from "@/domain/access";
import { type Actor, SYSTEM_ACTOR, type TimelineEntry } from "@/domain/audit";
import { DETACH_WORDS, type DetachCause, DOCUMENT_SPECS, type DocumentType, documentTypeLabel, type ExtractedField, isDocumentType } from "@/domain/documents";
import type { FieldEdit, FieldValues } from "@/domain/fields";
import { attachDecisions, type Flag, flagTitle, type FlagWithDecision, makeFlag, sortFlags, validateDecisionInput } from "@/domain/flags";
import type { ReceiptSummary } from "@/domain/shipment/receipts";
import type { NavPurchaseOrder, StaffMember } from "@/domain/navision";
import { buildDocumentDueAlert, buildDocumentRequest, buildTaskAssigned, documentDueAlertKey } from "@/domain/notifications";
import type { Fulfilment } from "@/domain/po/fulfilment";
import { normalizeReference } from "@/domain/payment/matching";
import {
  assessShipment,
  quantityLines,
  type ChecklistItem,
  deriveShipmentStatus,
  type Direction,
  type QtyLine,
  type ReconciliationRow,
  REQUIRED_DOCUMENTS,
  type RequiredDocumentKey,
  requiredDocumentsFor,
  SHIPMENT_DOCUMENT_TYPES,
  type ShipmentStatus,
} from "@/domain/shipment/assess";
import { addHours, formatDateTime, startOfBusinessDay } from "@/domain/time";
import { listEntityTimeline, recordAudit } from "./audit";
import { nextReference } from "./counters";
import type { Deps } from "./deps";
import { editDocumentFields } from "./documentEdit";
import { loadDocumentRow, loadDocumentRows, loadDocuments } from "./documents";
import { requireThat, UserError } from "./errors";
import { workflowTransaction } from "./transaction";
import { retirePendingNotices, sendDeadlineNotice } from "./outbox";
import { loadOrderSupply } from "./fulfilment";
import { decisionsFor } from "./poReview";

/** One shipment: an incoming shipment for Spectra's own stock is the purchase team's (src/domain/access.ts, canActOnShipment). */
function requireShipmentActor(actor: Actor, view: Pick<ShipmentView, "direction" | "orderNo" | "reference">): void {
  if (actor.role === "system" || canActOnShipment(actor.role, view)) return;
  throw new ShipmentReviewDenied(`${view.reference} brings goods for Spectra's own stock, not for a customer order: the purchase team follows it up.`);
}

/** Story 5 is worked by the purchase team and by sales team members. Others may look. The system never decides. */
export function requireShipmentRole(actor: Actor): void {
  if (actor.role !== "purchase" && actor.role !== "sales") {
    throw new UserError("Only the purchase team or a sales team member can do this.");
  }
}

// ------------------------------------------------------------------------------------- which shipment a reference means

export type ShipmentTarget = {
  direction: Direction;
  /** Vendor PO number (purchases) or our order number (sales). */
  reference: string;
  /** Vendor or customer. */
  partyName: string;
  /** The customer order this shipment serves, when known. */
  orderNo: string | null;
  /** When the required documents are due. */
  dueAt: Date | null;
};

async function inboundTarget(deps: Pick<Deps, "db">, purchaseOrder: NavPurchaseOrder): Promise<ShipmentTarget> {
  // Navision says which customer PO a vendor PO was raised for; that links the incoming goods to our order.
  const order = purchaseOrder.forCustomerPoNumber
    ? await deps.db.order.findFirst({ where: { poNumber: purchaseOrder.forCustomerPoNumber, status: "open" }, orderBy: { receivedAt: "asc" } })
    : null;
  return purchaseTarget(purchaseOrder, order?.orderNo ?? null);
}

function purchaseTarget(purchaseOrder: NavPurchaseOrder, orderNo: string | null): ShipmentTarget {
  return {
    direction: "inbound",
    reference: purchaseOrder.poNumber,
    partyName: purchaseOrder.vendorName,
    orderNo,
    dueAt: purchaseOrder.documentsDueAt ? new Date(purchaseOrder.documentsDueAt) : null,
  };
}

function outboundTarget(order: OrderRow, timeZone: string): ShipmentTarget {
  return {
    direction: "outbound",
    reference: order.orderNo,
    partyName: order.customerName ?? "",
    orderNo: order.orderNo,
    // Assumption A8: outgoing documents are due at the start of the promised ship day.
    dueAt: order.promisedShipDate ? startOfBusinessDay(order.promisedShipDate, timeZone) : null,
  };
}

/**
 * Works out which shipment a reference on a document means. A vendor PO number in Navision is a purchase (inbound);
 * one of our order numbers, a customer's PO number or a PI number is a sale (outbound). Null when it matches nothing.
 */
export async function resolveShipmentTarget(deps: Pick<Deps, "db" | "navision" | "config">, reference: string | null): Promise<ShipmentTarget | null> {
  const wanted = normalizeReference(reference ?? "");
  if (!wanted) return null;
  const purchaseOrder = (await deps.navision.listPurchaseOrders()).find((candidate) => normalizeReference(candidate.poNumber) === wanted);
  if (purchaseOrder) return inboundTarget(deps, purchaseOrder);
  const orders = await deps.db.order.findMany({ where: { status: "open" }, orderBy: { orderNo: "asc" } });
  const order = orders.find((candidate) =>
    [candidate.orderNo, candidate.poNumber, candidate.piNumber].some((number) => number !== null && normalizeReference(number) === wanted),
  );
  return order ? outboundTarget(order, deps.config.timeZone) : null;
}

type ShipmentSource = {
  shipment: ShipmentRow;
  order: OrderRow | null;
  purchase: NavPurchaseOrder | null;
  target: ShipmentTarget | null;
};

/** Resolve current references together. An order may have arrived after its shipment. */
async function shipmentSources(deps: Pick<Deps, "db" | "navision" | "config">, shipments: ShipmentRow[]): Promise<ShipmentSource[]> {
  const inbound = new Set(shipments.filter(row => row.direction === "inbound").map(row => row.reference));
  const outbound = shipments.filter(row => row.direction === "outbound").map(row => row.reference);
  const purchases = new Map<string, NavPurchaseOrder>();
  if (inbound.size === 1) {
    const [number] = inbound;
    const purchase = await deps.navision.getPurchaseOrder(number);
    if (purchase) purchases.set(number, purchase);
  } else if (inbound.size) {
    for (const purchase of await deps.navision.listPurchaseOrders()) {
      if (inbound.has(purchase.poNumber)) purchases.set(purchase.poNumber, purchase);
    }
  }
  const references = [...purchases.values()].flatMap(po => po.forCustomerPoNumber ? [po.forCustomerPoNumber] : []);
  const orders = !references.length && !outbound.length ? [] : await deps.db.order.findMany({
    where: { OR: [{ orderNo: { in: outbound } }, { poNumber: { in: references }, status: "open" }] },
    orderBy: [{ receivedAt: "asc" }, { orderNo: "asc" }],
  });
  const byId = new Map(orders.map(order => [order.orderNo, order]));
  const byPo = new Map<string, OrderRow>();
  for (const order of orders) {
    if (order.status === "open" && order.poNumber && !byPo.has(order.poNumber)) byPo.set(order.poNumber, order);
  }
  return shipments.map(shipment => {
    if (shipment.direction === "outbound") {
      const order = byId.get(shipment.reference) ?? null;
      return { shipment, order, target: order && outboundTarget(order, deps.config.timeZone), purchase: null };
    }
    const purchase = purchases.get(shipment.reference) ?? null;
    const order = purchase?.forCustomerPoNumber ? byPo.get(purchase.forCustomerPoNumber) ?? null : null;
    return { shipment, order, target: purchase && purchaseTarget(purchase, order?.orderNo ?? null), purchase };
  });
}

// ------------------------------------------------------------------------------------- what Navision knows about a purchase

export type InboundFacts = {
  purchaseOrder: NavPurchaseOrder | null;
  /** What was ordered on the vendor PO. */
  ordered: QtyLine[] | null;
  goodsReceipt: ReceiptSummary | null;
  /** Imported receipts plus recorded arrivals. Null when no receipt is recorded yet. */
  received: QtyLine[] | null;
  dueAt: Date | null;
};

/** Reads the ordered and received quantities of a vendor PO from Navision. Shared by the app and the golden test. */
export async function readInboundFacts(navision: Deps["navision"], poNumber: string): Promise<InboundFacts> {
  const [purchaseOrder, goodsReceipt] = await Promise.all([navision.getPurchaseOrder(poNumber), navision.getGoodsReceipt(poNumber)]);
  return inboundFacts(purchaseOrder, goodsReceipt);
}

function inboundFacts(purchaseOrder: NavPurchaseOrder | null, goodsReceipt: ReceiptSummary | null): InboundFacts {
  return {
    purchaseOrder,
    ordered: purchaseOrder ? purchaseOrder.lines.map((line) => ({ partNo: line.itemNo, quantity: line.quantity })) : null,
    goodsReceipt,
    received: goodsReceipt ? goodsReceipt.lines.map((line) => ({ partNo: line.itemNo, quantity: line.receivedQty })) : null,
    dueAt: purchaseOrder?.documentsDueAt ? new Date(purchaseOrder.documentsDueAt) : null,
  };
}

// ------------------------------------------------------------------------------------- one shipment, checked

export type ShipmentDocumentView = {
  link: ShipmentDocumentRow;
  document: DocumentRow;
  type: DocumentType;
  fields: ExtractedField[];
  edits: FieldEdit[];
  values: FieldValues;
};

export type ShipmentView = {
  shipment: ShipmentRow;
  direction: Direction;
  reference: string;
  partyName: string;
  orderNo: string | null;
  dueAt: Date | null;
  /** Confirmed documents attached to this shipment. */
  documents: ShipmentDocumentView[];
  /** Documents that arrived for this shipment but whose type nobody has confirmed yet. */
  pending: DocumentRow[];
  goodsReceipt: ReceiptSummary | null;
  /** Only vendor PO items may be received. Invoice-only items can appear in the comparison. */
  arrivalItems: string[];
  rows: ReconciliationRow[];
  checklist: ChecklistItem[];
  /** Every finding, each with the resolution a person recorded for it (if any). */
  flags: FlagWithDecision[];
  status: ShipmentStatus;
};

// Read the shared queue and linked evidence once for the entire board.
async function shipmentEvidence(deps: Pick<Deps, "db">, shipmentNos: string[]) {
  const [links, waiting, decisions] = await Promise.all([
    deps.db.shipmentDocument.findMany({ where: { shipmentNo: { in: shipmentNos } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    deps.db.document.findMany({
      where: { typeStatus: "detected", detectedType: { in: SHIPMENT_DOCUMENT_TYPES }, reference: { not: null } },
      orderBy: { receivedAt: "asc" },
    }),
    decisionsFor(deps, "shipment", shipmentNos),
  ]);
  const loaded = await loadDocuments(deps, links.map(link => link.documentId));
  const byShipment = new Map<string, ShipmentDocumentView[]>();
  for (const link of links) {
    const entry = loaded.get(link.documentId);
    if (!entry?.type) continue;
    const list = byShipment.get(link.shipmentNo) ?? [];
    list.push({ link, document: entry.document, type: entry.type, fields: entry.fields, edits: entry.edits, values: entry.values });
    byShipment.set(link.shipmentNo, list);
  }
  const pendingByReference = new Map<string, DocumentRow[]>();
  for (const document of waiting) {
    const key = normalizeReference(document.reference ?? "");
    if (!key) continue;
    const entries = pendingByReference.get(key) ?? [];
    entries.push(document);
    pendingByReference.set(key, entries);
  }
  return { byShipment, pendingByReference, decisions };
}

type ShipmentDeps = Pick<Deps, "db" | "navision" | "config">;
type DashboardScope = { orderNos: Set<string>; supply: ReturnType<typeof loadOrderSupply> };

async function shipmentViews(deps: ShipmentDeps, sources: ShipmentSource[], now: Date, scope?: DashboardScope) {
  if (!sources.length) return [];
  const inbound = sources.filter(source => source.shipment.direction === "inbound").map(source => source.shipment.reference);
  const outbound = sources.flatMap(source => source.shipment.direction === "outbound" && source.order ? [source.order] : []);
  // Dashboard and shipment quantities must come from the same approved revision.
  // A standalone board only needs ordered quantities, including orders that started with a PI.
  const [evidence, receipts, supply, customers] = await Promise.all([
    shipmentEvidence(deps, sources.map(source => source.shipment.shipmentNo)),
    inbound.length ? deps.navision.getGoodsReceipts(inbound) : new Map<string, ReceiptSummary>(),
    outbound.length ? scope?.supply ?? loadOrderSupply(deps, outbound, { includeDeliveries: false }) : null,
    deps.navision.getCustomersByName(outbound.flatMap(order => order.customerName ? [order.customerName] : [])),
  ]);
  const views: ShipmentView[] = [];
  for (const source of sources) {
    const ref = source.shipment.reference;
    const country = customers.get(source.order?.customerName ?? "")?.country;
    views.push(await loadShipmentView(deps, source, now, evidence, receipts.get(ref) ?? null, supply?.fulfilment.get(ref), country));
  }
  return views;
}

async function loadShipmentView(deps: ShipmentDeps, source: ShipmentSource, now: Date,
  evidence: Awaited<ReturnType<typeof shipmentEvidence>>, receipt: ReceiptSummary | null,
  fulfilment: Fulfilment | undefined, country: string | undefined): Promise<ShipmentView> {
  const { shipment, order, target, purchase } = source;
  const documents = evidence.byShipment.get(shipment.shipmentNo) ?? [];
  const direction = shipment.direction as Direction;
  const references = direction === "inbound" ? [shipment.reference] : [shipment.reference, order?.poNumber ?? "", order?.piNumber ?? ""];
  const accepted = new Set(references.map(normalizeReference).filter(Boolean));
  const pending = [...accepted].flatMap(ref => evidence.pendingByReference.get(ref) ?? []);
  if (accepted.size > 1) pending.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());

  let ordered: QtyLine[] | null = null;
  let received: QtyLine[] | null = null;
  let goodsReceipt: ReceiptSummary | null = null;
  let required: RequiredDocumentKey[] | undefined;
  if (direction === "inbound") {
    const facts = inboundFacts(purchase, receipt);
    ({ ordered, received, goodsReceipt } = facts);
    required = purchase?.requiredDocuments;
  } else {
    ordered = fulfilment ? fulfilment.lines.map(line => ({ partNo: line.itemNo, quantity: line.ordered })) : null;
    // Assumption A42: Singapore deliveries need no air waybill or permit.
    required = requiredDocumentsFor({ local: country?.trim().toLowerCase() === "singapore" });
  }

  // A vendor may print its own code for an item: Navision's "Vendor Item No." says which Spectra item it is.
  const vendorItemNos: Record<string, string> = Object.create(null);
  if (direction === "inbound") {
    const checked = new Set<string>();
    for (const entry of documents) {
      for (const line of quantityLines(entry.values)) {
        const code = line.partNo.trim();
        if (checked.has(code)) continue;
        checked.add(code);
        if (await deps.navision.getItem(code)) continue;
        const item = await deps.navision.getItemByVendorItemNo(code, purchase?.vendorId);
        if (item) vendorItemNos[code] = item.itemNo;
      }
    }
  }

  const dueAt = target ? target.dueAt : shipment.dueDate;
  const assessment = assessShipment({
    vendorItemNos,
    direction,
    reference: shipment.reference,
    ordered,
    documents: documents.map((entry) => ({ type: entry.type, values: entry.values })),
    pendingTypes: pending.map((document) => document.detectedType).filter(isDocumentType),
    received,
    dueAt,
    now,
    alertWindowHours: deps.config.documentAlertWindowHours,
    timeZone: deps.config.timeZone,
    required,
  });
  const flags = sortFlags(attachDecisions(assessment.flags, evidence.decisions.get(shipment.shipmentNo) ?? []));
  return {
    shipment,
    direction,
    reference: shipment.reference,
    partyName: target?.partyName ?? shipment.partyName,
    orderNo: target ? target.orderNo : shipment.orderNo,
    dueAt,
    documents,
    pending,
    goodsReceipt,
    arrivalItems: purchase ? [...new Set(purchase.lines.map(line => line.itemNo))] : [],
    rows: assessment.rows,
    checklist: assessment.checklist,
    flags,
    status: deriveShipmentStatus(flags),
  };
}

export async function findShipment(deps: ShipmentDeps & Pick<Deps, "clock">, shipmentNo: string): Promise<ShipmentView | null> {
  const shipment = await deps.db.shipment.findUnique({ where: { shipmentNo } });
  if (!shipment) return null;
  return (await shipmentViews(deps, await shipmentSources(deps, [shipment]), deps.clock.now()))[0];
}

export async function getShipment(deps: ShipmentDeps & Pick<Deps, "clock">, shipmentNo: string): Promise<ShipmentView> {
  const view = await findShipment(deps, shipmentNo);
  if (!view) throw new ShipmentNotFound(`Shipment ${shipmentNo} does not exist.`);
  return view;
}

/** The audit trail of a shipment: its own events and those of its documents (received, type confirmed, values corrected), oldest first. */
export async function listShipmentTimeline(deps: Pick<Deps, "db">, view: ShipmentView): Promise<TimelineEntry[]> {
  const ids = [...view.documents.map(entry => entry.document.id), ...view.pending.map(document => document.id)];
  return listEntityTimeline(deps, "shipment", view.shipment.shipmentNo, ids);
}

const STATUS_ORDER: Record<ShipmentStatus, number> = { needs_review: 0, waiting: 1, resolved: 2, verified: 3 };

/** Every tracked shipment, checked. The ones that need a person come first, then the earliest due date. */
export async function listShipments(deps: ShipmentDeps & Pick<Deps, "clock">, now: Date = deps.clock.now(), scope?: DashboardScope): Promise<ShipmentView[]> {
  if (scope && !scope.orderNos.size) return [];
  const shipments = await deps.db.shipment.findMany({ orderBy: { shipmentNo: "asc" } });
  const sources = await shipmentSources(deps, shipments);
  const relevant = scope ? sources.filter(({ target, shipment }) => scope.orderNos.has((target ? target.orderNo : shipment.orderNo) ?? "")) : sources;
  const views = await shipmentViews(deps, relevant, now, scope);
  const dueTime = (view: ShipmentView): number => view.dueAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return views.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || dueTime(a) - dueTime(b));
}

export type UnmatchedDocument = { document: DocumentRow; type: DocumentType; reference: string | null; flag: Flag };

/** Confirmed shipping documents whose reference matched no vendor PO and no order. A person links them by hand. */
export async function listUnmatchedDocuments(deps: Pick<Deps, "db">): Promise<UnmatchedDocument[]> {
  const rows = await deps.db.document.findMany({ where: { typeStatus: "confirmed", routedKind: "shipment", routedId: null }, orderBy: { receivedAt: "asc" } });
  const unmatched: UnmatchedDocument[] = [];
  for (const loaded of await loadDocumentRows(deps, rows)) {
    const row = loaded.document;
    if (!loaded.type) continue;
    const reference = referenceOn(loaded.type, loaded.values);
    unmatched.push({ document: row, type: loaded.type, reference, flag: referenceNotFound(row.fileName, reference) });
  }
  return unmatched;
}

function referenceOn(type: DocumentType, values: FieldValues): string | null {
  const key = DOCUMENT_SPECS[type].referenceField;
  return key ? (values[key] ?? null) : null;
}

/** Every number on the document that may name its shipment: the main reference first, then Spectra's SO number. */
function referencesOn(type: DocumentType, values: FieldValues): string[] {
  const keys = [DOCUMENT_SPECS[type].referenceField, ...(DOCUMENT_SPECS[type].extraReferenceFields ?? [])];
  return keys.flatMap((key) => (key && values[key] ? [values[key] as string] : []));
}

function referenceNotFound(fileName: string, reference: string | null): Flag {
  return makeFlag({
    code: "REFERENCE_NOT_FOUND",
    field: "reference",
    reason: reference
      ? `The reference "${reference}" on ${fileName} matches no vendor PO in Navision and no open order. Link it to a shipment by hand.`
      : `No reference could be read from ${fileName}. Link it to a shipment by hand.`,
    values: [reference],
  });
}

export type ShipmentTiles = { total: number; needsReview: number; waiting: number; dueAlerts: number; unmatchedDocuments: number };

/** Counts for the tiles on the shipments page, computed from the same checked shipments the table shows. */
export function summarizeShipments(views: ShipmentView[], unmatchedDocuments: number): ShipmentTiles {
  const hasOpenDueFlag = (view: ShipmentView): boolean =>
    view.flags.some((flag) => (flag.code === "DOCUMENT_DUE_SOON" || flag.code === "DOCUMENT_OVERDUE") && flag.decision === null);
  return {
    total: views.length,
    needsReview: views.filter((view) => view.status === "needs_review").length,
    waiting: views.filter((view) => view.status === "waiting").length,
    dueAlerts: views.filter(hasOpenDueFlag).length,
    unmatchedDocuments,
  };
}

// ------------------------------------------------------------------------------------- starting and filling a shipment

export async function findOrCreateShipment(deps: { db: Pick<Deps["db"], "shipment" | "counter" | "auditEvent">; clock: Deps["clock"]; config: Deps["config"] }, actor: Actor, target: ShipmentTarget): Promise<{ shipment: ShipmentRow; created: boolean }> {
  const existing = await deps.db.shipment.findUnique({ where: { direction_reference: { direction: target.direction, reference: target.reference } } });
  if (existing) return { shipment: await refreshShipmentRow(deps, existing, target), created: false };

  const shipmentNo = await nextReference(deps, "shipment");
  const shipment = await deps.db.shipment.create({
    data: {
      shipmentNo,
      direction: target.direction,
      reference: target.reference,
      partyName: target.partyName,
      orderNo: target.orderNo,
      dueDate: target.dueAt,
      createdAt: deps.clock.now(),
    },
  });
  await recordAudit(deps, {
    actor,
    action: "shipment_created",
    entityType: "shipment",
    entityId: shipmentNo,
    orderNo: target.orderNo,
    summary:
      `${shipmentNo} now tracks the ${target.direction === "inbound" ? "incoming shipment for vendor PO" : "outgoing shipment for order"} ${target.reference} (${target.partyName})` +
      (target.dueAt ? `. Required documents are due on ${formatDateTime(target.dueAt, deps.config.timeZone)}.` : ". No due date is known for its documents."),
  });
  return { shipment, created: true };
}

/** Keeps the stored copy of party, order and due date in step with Navision and the order (used for lists and as a fallback). */
async function refreshShipmentRow(deps: { db: Pick<Deps["db"], "shipment"> }, shipment: ShipmentRow, target: ShipmentTarget): Promise<ShipmentRow> {
  const sameDue = (shipment.dueDate?.getTime() ?? null) === (target.dueAt?.getTime() ?? null);
  if (shipment.partyName === target.partyName && shipment.orderNo === target.orderNo && sameDue) return shipment;
  return deps.db.shipment.update({
    where: { shipmentNo: shipment.shipmentNo },
    data: { partyName: target.partyName, orderNo: target.orderNo, dueDate: target.dueAt },
  });
}

/** Writes what the rules found to the audit trail, so the timeline shows when a difference was first seen. */
async function recordCheck(deps: Pick<Deps, "db" | "navision" | "config" | "clock">, shipmentNo: string): Promise<ShipmentView> {
  const view = await getShipment(deps, shipmentNo);
  const open = view.flags.filter((flag) => flag.severity !== "info" && flag.decision === null);
  await recordAudit(deps, {
    actor: SYSTEM_ACTOR,
    action: "shipment_checked",
    entityType: "shipment",
    entityId: shipmentNo,
    orderNo: view.orderNo,
    summary:
      open.length === 0
        ? `${shipmentNo} (${view.reference}) was checked: nothing needs review.`
        : `${shipmentNo} (${view.reference}) was checked: ${open.length} finding${open.length === 1 ? "" : "s"} for a person to review. ${open.map((flag) => flag.reason).join(" ")}`,
  });
  return view;
}

async function addDocument(deps: Pick<Deps, "db" | "navision" | "config" | "clock">, actor: Actor, document: DocumentRow, type: DocumentType, target: ShipmentTarget, how: string): Promise<string> {
  const { shipment, created } = await findOrCreateShipment(deps, actor, target);
  if (!created) await lockShipment(deps.db, shipment.shipmentNo);
  await deps.db.shipmentDocument.create({ data: { shipmentNo: shipment.shipmentNo, documentId: document.id, docType: type, createdAt: deps.clock.now() } });
  await recordAudit(deps, {
    actor,
    action: "shipment_document_added",
    entityType: "shipment",
    entityId: shipment.shipmentNo,
    orderNo: target.orderNo,
    summary: `${documentTypeLabel(type)} ${document.fileName} was added to ${shipment.shipmentNo} (${target.reference}) ${how}.`,
  });
  await recordCheck(deps, shipment.shipmentNo);
  return shipment.shipmentNo;
}

/**
 * Routes a confirmed shipping document: its reference decides the shipment. A reference that matches nothing
 * is not guessed at: the document waits in "Documents that match no shipment" for a person to link it.
 */
export async function attachShipmentDocument(deps: Pick<Deps, "db" | "navision" | "config" | "clock">, actor: Actor, document: DocumentRow): Promise<{ shipmentNo: string | null }> {
  const loaded = await loadDocumentRow(deps, document);
  requireThat(loaded.type, "Confirm the document type first.");
  const reference = referenceOn(loaded.type, loaded.values);
  // Try each number the document carries (for example the customer's PO number, then Spectra's SO number).
  let target: ShipmentTarget | null = null;
  for (const candidate of referencesOn(loaded.type, loaded.values)) {
    target ??= await resolveShipmentTarget(deps, candidate);
  }
  if (!target) {
    await recordAudit(deps, {
      actor: SYSTEM_ACTOR,
      action: "shipment_checked",
      entityType: "document",
      entityId: document.id,
      summary: referenceNotFound(document.fileName, reference).reason,
    });
    return { shipmentNo: null };
  }
  return { shipmentNo: await addDocument(deps, actor, document, loaded.type, target, "by its reference") };
}

/** Undoes attachShipmentDocument when a person changes the document's type. The shipment itself stays. */
export async function detachShipmentDocument(deps: Pick<Deps, "db" | "clock">, actor: Actor, document: DocumentRow, cause: DetachCause = "retyped"): Promise<void> {
  const link = await deps.db.shipmentDocument.findUnique({ where: { documentId: document.id } });
  if (!link) return;
  await lockShipment(deps.db, link.shipmentNo);
  await deps.db.shipmentDocument.delete({ where: { id: link.id } });
  const shipment = await deps.db.shipment.findUnique({ where: { shipmentNo: link.shipmentNo } });
  await recordAudit(deps, {
    actor,
    action: "shipment_document_added",
    entityType: "shipment",
    entityId: link.shipmentNo,
    orderNo: shipment?.orderNo ?? null,
    summary: `${document.fileName} was taken off ${link.shipmentNo} because ${DETACH_WORDS[cause].because(actor.name, document.fileName)}.`,
  });
}

/** A person links a document whose reference matched nothing to a shipment, by typing the vendor PO or order number. */
export async function linkDocumentToShipment(deps: Pick<Deps, "db" | "navision" | "config" | "clock">, actor: Actor, input: { documentId: string; reference: string }): Promise<string> {
  requireShipmentRole(actor);
  requireThat(!deps.config.identity || actor.role === "purchase", "Only Purchase may link shipment evidence.");
  requireThat(!deps.config.identity || canOpen(actor, "inbox", deps.config.roleAccess), "Inbox access is required to link evidence.");
  return workflowTransaction(deps, async deps => {
    await deps.db.document.updateMany({
      where: { id: input.documentId, typeStatus: "confirmed", routedKind: "shipment", routedId: null },
      data: { routedId: null },
    });
    const document = await deps.db.document.findUnique({ where: { id: input.documentId } });
    requireThat(document && document.typeStatus === "confirmed" && document.routedKind === "shipment", "Only a confirmed shipping document can be linked to a shipment.");
    requireThat(!document.routedId, `This document already belongs to ${document.routedId}.`);
    requireThat(document.confirmedType && isDocumentType(document.confirmedType), "Confirm the document type first.");
    const target = await resolveShipmentTarget(deps, input.reference);
    requireThat(target, `"${input.reference}" matches no vendor PO in Navision and no open order. Enter a vendor PO number or an order number.`);
    const shipmentNo = await addDocument(deps, actor, document, document.confirmedType, target, `by hand by ${actor.name}`);
    await deps.db.document.update({ where: { id: document.id }, data: { routedId: shipmentNo } });
    return shipmentNo;
  });
}

/**
 * A person starts tracking a shipment before any of its documents has arrived, by entering a vendor PO or order number.
 * From then on its missing documents are flagged and alerted like any other shipment's.
 */
export async function trackShipment(deps: Pick<Deps, "db" | "navision" | "clock" | "config">, actor: Actor, reference: string): Promise<{ shipmentNo: string; created: boolean }> {
  requireShipmentRole(actor);
  requireThat(reference.trim().length > 0, "Enter a vendor PO number or an order number.");
  const target = await resolveShipmentTarget(deps, reference);
  requireThat(target, `"${reference}" matches no vendor PO in Navision and no open order.`);
  requireShipmentActor(actor, target);
  const { shipment, created } = await findOrCreateShipment(deps, actor, target);
  return { shipmentNo: shipment.shipmentNo, created };
}

// --------------------------------------------------------------------------- reviewing a shipment

type ReviewDeps = ShipmentDeps & Pick<Deps, "clock">;
type ReviewInput = { shipmentNo: string; reviewVersion?: string };
export class ShipmentReviewConflict extends UserError {}
export class ShipmentReviewDenied extends UserError {}
export class ShipmentNotFound extends UserError {}

type FindingInput = ReviewInput & ({ fingerprint: string } | { findingId: string });

export function shipmentFindingId(shipmentNo: string, flag: Flag) {
  return sha256OfText(JSON.stringify([shipmentNo, flag.fingerprint]));
}

function selectedFinding(view: ShipmentView, input: FindingInput) {
  return view.flags.find(flag => "findingId" in input
    ? shipmentFindingId(view.shipment.shipmentNo, flag) === input.findingId
    : flag.fingerprint === input.fingerprint);
}

/** A new audit event also invalidates a form after a resolution is undone or a request repeated.
 * Include derived findings, which can change when an arrival is recorded or a deadline passes. */
export async function shipmentReviewVersion(deps: Pick<Deps, "db">, view: ShipmentView) {
  const { shipmentNo, assigneeName } = view.shipment;
  const last = await deps.db.auditEvent.findFirst({
    where: { entityType: "shipment", entityId: shipmentNo }, orderBy: { id: "desc" }, select: { id: true },
  });
  return sha256OfText(JSON.stringify([shipmentNo, last?.id, assigneeName, view.orderNo, view.dueAt, view.rows, view.checklist,
    view.flags.map(flag => [flag.fingerprint, flag.decision?.reason, flag.decision?.byName]),
    view.documents.map(doc => [doc.document.id, doc.edits.at(-1)?.id])]));
}

/** Acquire the shipment row before inspecting or changing its evidence in a transaction. */
export async function lockShipment(db: Pick<Deps["db"], "shipment">, shipmentNo: string) {
  await db.shipment.updateMany({ where: { shipmentNo }, data: { shipmentNo } });
}

/** Serialize competing reviewers before reading the evidence. Use the same lock as the alert sweep.
 * Web and mobile supply the version they showed. Offline imports operate on the current state. */
async function reviewShipment<T>(deps: ReviewDeps, actor: Actor, input: ReviewInput,
  change: (scoped: ReviewDeps, view: ShipmentView) => Promise<T>) {
  requireShipmentRole(actor);
  return workflowTransaction(deps, async scoped => {
    const { shipmentNo, reviewVersion } = input;
    await lockShipment(scoped.db, shipmentNo);
    const view = await getShipment(scoped, shipmentNo);
    requireShipmentActor(actor, view);
    if (reviewVersion !== undefined && reviewVersion !== await shipmentReviewVersion(scoped, view)) {
      throw new ShipmentReviewConflict("The shipment changed. Review the latest findings before trying again.");
    }
    return change(scoped, view);
  });
}

/** Commit every correction and the resulting check together. */
export async function editShipmentDocument(deps: ReviewDeps, actor: Actor,
  input: ReviewInput & { documentId: string; changes: { field: string; value: string | null }[] },
): Promise<number> {
  return reviewShipment(deps, actor, input, async (scoped, view) => {
    requireThat(!deps.config.identity || (actor.role === "purchase" && canOpen(actor, "inbox", deps.config.roleAccess)),
      "Only Purchase with Inbox access may change shipment evidence.");
    requireThat(view.documents.some(entry => entry.document.id === input.documentId), "That document does not belong to this shipment.");
    const changed = await editDocumentFields(scoped, actor, { ...input, orderNo: view.orderNo });
    if (changed > 0) await recordCheck(scoped, input.shipmentNo);
    return changed;
  });
}

function requiredDocument(key: string) {
  const required = REQUIRED_DOCUMENTS.find((candidate) => candidate.key === key);
  if (!required) throw new UserError("Choose one of the required documents.");
  return required;
}

/** Asks the other party for a missing document. The request is written to the Outbox and recorded on the shipment. */
export async function requestDocument(deps: Deps, actor: Actor, input: ReviewInput & { documentKey: string }): Promise<void> {
  const notice = await reviewShipment(deps, actor, input, async (deps, view) => {
    const required = requiredDocument(input.documentKey);
    const item = view.checklist.find((candidate) => candidate.key === (required.key as RequiredDocumentKey));
    requireThat(item?.status === "missing", `${required.label} is not missing for ${view.reference}.`);

    // Purchases: ask the vendor. Sales: ask the warehouse, which prepares the outgoing papers (assumption A25).
    let party: { name: string; email: string };
    if (view.direction === "inbound") {
      const purchaseOrder = await deps.navision.getPurchaseOrder(view.reference);
      const vendor = purchaseOrder ? await deps.navision.getVendor(purchaseOrder.vendorId) : null;
      party = { name: view.partyName, email: vendor?.email || "(no email address on the vendor card)" };
    } else {
      party = (await deps.navision.getStaffDirectory()).warehouseContact;
    }
    const result = await enqueue(deps.db, deps.clock,
      buildDocumentRequest(party, { shipmentNo: view.shipment.shipmentNo, reference: view.reference, documentLabel: required.label, requestedBy: actor.name, orderNo: view.orderNo }),
    );
    await recordAudit(deps, {
      actor,
      action: "document_requested",
      entityType: "shipment",
      entityId: view.shipment.shipmentNo,
      orderNo: view.orderNo,
      field: required.key,
      newValue: `Outbox message ${result.id}`,
      summary: `${actor.name} requested the ${required.label} for ${view.reference} from ${party.name}.`,
    });
    return result.id;
  });
  await deps.notifier.deliver(notice);
}

async function availableReviewers(deps: ShipmentDeps) {
  const { staff } = await deps.navision.getStaffDirectory();
  const eligible = staff.filter(member => (member.role === "purchase" || member.role === "sales") &&
    canOpen(member, "shipments", deps.config.roleAccess));
  if (!deps.config.identity || !eligible.length) return eligible;
  const bindings = await deps.db.staffBinding.findMany({
    where: { issuer: deps.config.identity.issuer, active: true, staffId: { in: eligible.map(member => member.id) } },
    select: { staffId: true, role: true, name: true },
  });
  return eligible.filter(member => bindings.some(b => b.staffId === member.id && b.role === (member.roleId ?? member.role) && b.name === member.name));
}

/** Only offer people who can actually follow up this shipment. */
export async function listAssignees(deps: ShipmentDeps, view: Pick<ShipmentView, "direction" | "orderNo">) {
  return (await availableReviewers(deps)).filter(member => canActOnShipment(member.role, view));
}

/** Gives the shipment to a team member to follow up. They are told through the Outbox. */
export async function assignShipment(deps: Deps, actor: Actor, input: ReviewInput & { staffId: string }): Promise<void> {
  const notice = await reviewShipment(deps, actor, input, async (deps, view) => {
    const assignee = (await listAssignees(deps, view)).find((member) => member.id === input.staffId);
    requireThat(assignee, "Choose someone from the purchase or sales team with access to this shipment.");
    requireThat(view.shipment.assigneeName !== assignee.name, `${view.shipment.shipmentNo} is already assigned to ${assignee.name}.`);

    await deps.db.shipment.update({ where: { shipmentNo: view.shipment.shipmentNo }, data: { assigneeName: assignee.name } });
    const open = view.flags.filter((flag) => flag.severity !== "info" && flag.decision === null);
    const stale = { entityType: "shipment", entityId: input.shipmentNo };
    await retirePendingNotices(deps.db, { ...stale, type: "task_assigned" }, "The shipment was reassigned.");
    await retirePendingNotices(deps.db, { ...stale, type: "document_due_alert" }, "The shipment was reassigned.");
    const result = await enqueue(deps.db, deps.clock,
      buildTaskAssigned(assignee, {
        shipmentNo: view.shipment.shipmentNo,
        reference: view.reference,
        assignedBy: actor.name,
        summary: open.length === 0 ? "Nothing needs review at the moment." : `To review:\n${open.map((flag) => `- ${flag.reason}`).join("\n")}`,
        orderNo: view.orderNo,
      }),
    );
    await recordAudit(deps, {
      actor,
      action: "shipment_assigned",
      entityType: "shipment",
      entityId: view.shipment.shipmentNo,
      orderNo: view.orderNo,
      field: "assignee",
      oldValue: view.shipment.assigneeName,
      newValue: assignee.name,
      summary: `${actor.name} assigned ${view.shipment.shipmentNo} (${view.reference}) to ${assignee.name}.`,
    });
    return result.id;
  });
  await deps.notifier.deliver(notice);
}

/**
 * A person records the outcome of a finding (for example "vendor will ship the 5 missing units next week").
 * It needs a reason and the person's name, and it is tied to this exact finding: if the quantities change, or a missing
 * document becomes overdue, that is a new finding and needs a new decision. Nothing is ever closed automatically.
 * Invariant test: tests/invariants/override-needs-reason.test.ts
 */
export async function recordResolution(deps: ReviewDeps, actor: Actor, input: FindingInput & { reason: string }): Promise<void> {
  return reviewShipment(deps, actor, input, async (deps, view) => {
    const flag = selectedFinding(view, input);
    requireThat(flag, "That finding has changed since the page was loaded (a document or quantity is different now). Check the page again.");
    requireThat(flag.severity !== "info", "This is a note, not an exception. There is nothing to resolve.");
    requireThat(!flag.decision, `This finding already has a resolution recorded by ${flag.decision?.byName}.`);
    const problem = validateDecisionInput(flag, { reason: input.reason, byName: actor.name }, "resolution");
    if (problem) throw new UserError(problem);

    const reason = input.reason.trim();
    await deps.db.flagDecision.create({
      data: {
        entityType: "shipment",
        entityId: view.shipment.shipmentNo,
        kind: "resolution",
        flagCode: flag.code,
        field: flag.field,
        fingerprint: flag.fingerprint,
        reason,
        byName: actor.name,
        byRole: actor.role,
        at: deps.clock.now(),
      },
    });
    await recordAudit(deps, {
      actor,
      action: "flag_resolution",
      entityType: "shipment",
      entityId: view.shipment.shipmentNo,
      orderNo: view.orderNo,
      field: flag.field,
      oldValue: "open",
      newValue: "resolved",
      reason,
      summary: `${actor.name} recorded a resolution for "${flagTitle(flag.code)}" on ${view.shipment.shipmentNo}: ${flag.reason}`,
    });
  });
}

/** Takes a recorded resolution back, for example when it was recorded against the wrong finding. The finding is open again. */
export async function reopenFinding(deps: ReviewDeps, actor: Actor, input: FindingInput): Promise<void> {
  return reviewShipment(deps, actor, input, async (deps, view) => {
    const flag = selectedFinding(view, input);
    requireThat(flag?.decision, "There is no recorded resolution to take back.");
    await deps.db.flagDecision.deleteMany({ where: { entityType: "shipment", entityId: view.shipment.shipmentNo, fingerprint: flag.fingerprint } });
    await recordAudit(deps, {
      actor,
      action: "flag_resolution",
      entityType: "shipment",
      entityId: view.shipment.shipmentNo,
      orderNo: view.orderNo,
      field: flag.field,
      oldValue: "resolved",
      newValue: "open",
      reason: flag.decision.reason,
      summary: `${actor.name} reopened "${flagTitle(flag.code)}" on ${view.shipment.shipmentNo}. The earlier resolution by ${flag.decision.byName} no longer counts.`,
    });
  });
}

// ------------------------------------------------------------------------------------- due-date alerts

/** Who is told about a shipment: the person it is assigned to, otherwise the purchase team (purchases) or sales (sales). */
function ownerOf(reviewers: StaffMember[], view: ShipmentView): StaffMember | null {
  const staff = reviewers.filter(member => canActOnShipment(member.role, view));
  const assigned = view.shipment.assigneeName ? staff.find((member) => member.name === view.shipment.assigneeName) : null;
  return assigned ?? staff.find((member) => member.role === (view.direction === "inbound" ? "purchase" : "sales")) ?? null;
}

/**
 * Run by runDueJobs: writes an alert to the Outbox when a required document is still missing inside the alert window
 * before its due date, and again once the due date has passed. Each alert is written once. An alert is a reminder to a person;
 * it does not stop or change anything.
 */
export async function documentDueAlertSweep(deps: Deps, now: Date): Promise<string[]> {
  const lines: string[] = [];
  const shipments = await deps.db.shipment.findMany({ orderBy: { shipmentNo: "asc" } });
  const due: { key: string; source: ShipmentSource }[] = [];
  for (const source of await shipmentSources(deps, shipments)) {
    const { shipment, target } = source;
    // Purchase edits already update this row atomically. A sweep that read an
    // older version must never write that old deadline back over a newer one.
    if (target && !shipment.reference.startsWith("VPO-SPR-")) source.shipment = await refreshShipmentRow(deps, shipment, target);
    const dueAt = source.shipment.dueDate;
    if (!dueAt || now.getTime() < addHours(dueAt, -deps.config.documentAlertWindowHours).getTime()) continue;
    due.push({ source, key: documentDueAlertKey(shipment.shipmentNo, dueAt, now >= dueAt) });
  }
  if (!due.length) return lines;
  const sent = await deps.db.outboxMessage.findMany({
    where: { dedupeKey: { in: due.map(row => row.key) } }, select: { dedupeKey: true },
  });
  const delivered = new Set(sent.map(row => row.dedupeKey));
  const pending = due.filter(row => !delivered.has(row.key)).map(row => row.source);
  let reviewers: StaffMember[] | undefined;
  for (const view of await shipmentViews(deps, pending, now)) {
    if (!view.dueAt) continue;
    for (const code of ["DOCUMENT_DUE_SOON", "DOCUMENT_OVERDUE"] as const) {
      // A finding a person already recorded an outcome for needs no further reminder.
      const open = view.flags.filter((flag) => flag.code === code && flag.decision === null);
      if (open.length === 0) continue;
      reviewers ??= await availableReviewers(deps);
      const owner = ownerOf(reviewers, view);
      if (!owner) continue;
      const labels = open.map((flag) => REQUIRED_DOCUMENTS.find((required) => required.key === flag.field)?.label ?? flag.field);
      const overdue = code === "DOCUMENT_OVERDUE";
      const message = buildDocumentDueAlert(owner, {
        timeZone: deps.config.timeZone,
        shipmentNo: view.shipment.shipmentNo,
        reference: view.reference,
        partyName: view.partyName,
        documentLabels: labels,
        dueAt: view.dueAt,
        overdue,
        orderNo: view.orderNo,
      });
      const queued = await sendDeadlineNotice(deps, message, {
        actor: SYSTEM_ACTOR,
        action: "due_date_alert",
        entityType: "shipment",
        entityId: view.shipment.shipmentNo,
        orderNo: view.orderNo,
        summary: `Due-date alert sent to ${owner.name}: ${labels.join(", ")} ${overdue ? "overdue" : "due soon"} for ${view.reference} (due ${formatDateTime(view.dueAt, deps.config.timeZone)}).`,
      }, async db => {
        // Serialize two sweeps with each other and with a purchase changing its deadline.
        const { shipmentNo } = view.shipment;
        await lockShipment(db, shipmentNo);
        const current = await db.shipment.findUnique({
          where: { shipmentNo }, select: { dueDate: true, assigneeName: true },
        });
        return !!current && current.dueDate?.getTime() === view.dueAt?.getTime() && current.assigneeName === view.shipment.assigneeName;
      });
      if (queued) lines.push(`${view.shipment.shipmentNo}: due-date alert sent to ${owner.name} (${labels.join(", ")} ${overdue ? "overdue" : "due soon"} for ${view.reference}).`);
    }
  }
  return lines;
}
