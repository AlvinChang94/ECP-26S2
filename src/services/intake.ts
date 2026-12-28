// What: document intake. Stores a PDF, lets the extractor classify and read it, and routes it once a person confirms the type.
// Who calls it: the Inbox page actions, the upload route handler, the seed script and the KPI replay.
// To extend: to route a new document type, set its `routesTo` in src/domain/documents.ts and add a router to ROUTERS below.
import { workflowTransaction } from "./transaction";
import type { DocumentRow } from "@/adapters/db";
import type { InboxMessage } from "@/adapters/inbox";
import { canOpenPath, mayUpload, mayReadDocument, documentScope, type RoleAccess } from "@/domain/access";
import { type Actor, SYSTEM_ACTOR } from "@/domain/audit";
import { type DetachCause, DOCUMENT_SPECS, isDocumentType, type DocumentType, documentTypeLabel, type ExtractedField, type RouteKind } from "@/domain/documents";
import { validReviewEntry } from "@/domain/pdfReview";
import { fieldLabel, findFieldSpec, normalizeInput } from "@/domain/fields";
import { readPdfText, validatePdf } from "@/adapters/extractor/pdfText";
import { sha256OfText, sha256OfBytes } from "@/domain/hash";
import { resolveAi } from "@/adapters/aiConfig";
import { canReadWholePdf } from "@/adapters/extractor/llm/wholePdf";
import { MANUAL_REVIEW, readReceipt, readLocalUpload } from "./processing";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { getDocument, parseExtractedFields, workingType } from "./documents";
import { requireThat, UserError } from "./errors";
import { attachPoDocument, detachPoDocument } from "./orders";
import { detachProof, registerProof } from "./payments";
import { attachProformaInvoice, detachProformaInvoice } from "./proformaInvoices";
import { attachShipmentDocument, detachShipmentDocument } from "./shipments";

export function maxPdfBytes(config: Deps["config"]) { return config.maxUploadMiB * 1024 * 1024; }

export type IntakeInput = {
  bytes: Uint8Array;
  fileName: string;
  channel: "upload" | "email" | "whatsapp";
  sender: string | null;
  /** When the document arrived. Defaults to now (from the Clock). */
  receivedAt?: Date;
  /** Authenticated uploads treat this as a hint. Offline fixture imports can confirm it on intake. */
  chosenType?: DocumentType | null;
  /** Omit for the configured reader. False keeps this upload local. */
  wholePdf?: boolean;
  requestId?: string;
};

export type IntakeResult = {
  documentId: string;
  /** Id of an earlier document with exactly the same bytes, if there is one. */
  sameFileAs: string | null;
  /** Where the document went, when its type was confirmed during intake (the uploader chose the type). */
  route: RouteResult | null;
};

function referenceOf(type: DocumentType | null, fields: ExtractedField[]): string | null {
  const key = type ? DOCUMENT_SPECS[type].referenceField : null;
  return key ? (fields.find((field) => field.key === key)?.value ?? null) : null;
}

/**
 * Takes in one PDF: store the bytes, classify, extract. The result is only a proposal:
 * nothing else in the system changes until a person confirms the type (confirmDocumentType).
 */
export async function ingestDocument(deps: Deps, actor: Actor, input: IntakeInput): Promise<IntakeResult> {
  const result = await receivePdf(deps, actor, actor.role, input);
  // A local Cognito workspace has the same staff checks but no SQS worker.
  if (deps.auth && deps.config.identity && deps.config.storage.backend === "local" && !deps.config.queueUrl) {
    await readReceipt(deps, result.documentId, { retry: false });
  }
  return result;
}

// Mail selects a review queue only. A transport identity can never approve a
// document or take a staff role, even if the From header names a staff member.
export async function receiveMailPdf(deps: Deps, role: "sales" | "finance" | "purchase",
  input: Pick<IntakeInput, "fileName" | "bytes" | "sender" | "receivedAt"> & { requestId: string }) {
  requireThat(deps.auth && deps.config.dataPack === "synthetic" && deps.config.mail, "Mail intake is disabled.");
  return receivePdf(deps, SYSTEM_ACTOR, role, { ...input, channel: "email", chosenType: null });
}

async function receivePdf(deps: Deps, actor: Actor, role: Actor["role"], input: IntakeInput): Promise<IntakeResult> {
  if (deps.auth) requireThat(mayUpload(role, input.chosenType ?? null), "Your role cannot upload this document type.");
  const wholePdf = !!deps.auth && input.wholePdf !== false && canReadWholePdf(deps.config, role, input.channel);
  const active = resolveAi(deps.config.ai);
  requireThat(input.bytes.length > 0, "The file is empty.");
  requireThat(input.bytes.length <= maxPdfBytes(deps.config), "The file is larger than " + deps.config.maxUploadMiB + " MiB.");
  const header = Buffer.from(input.bytes.slice(0, 5)).toString("latin1");
  requireThat(header === "%PDF-", "Only PDF files can be taken in.");

  const sha256 = sha256OfBytes(input.bytes);
  const findEarlier = () => deps.db.document.findFirst({ where: { sha256, ...(deps.auth ? documentScope(role) : {}) }, orderBy: { createdAt: "asc" }, select: { id: true } });
  const fileKey = `documents/${sha256}.pdf`;
  if (deps.auth) {
    if (input.requestId) requireThat(/^[a-zA-Z0-9_.:-]{1,160}$/.test(input.requestId), "Invalid upload request ID.");
    const mail = actor.role === "system" && input.channel === "email";
    const receiptKey = input.requestId && !mail
      ? sha256OfText(JSON.stringify([actor.id, role, input.channel, input.requestId])) : null;
    const delivery = mail && input.requestId ? {
      key: sha256OfText(input.requestId),
      fingerprint: sha256OfText(JSON.stringify([sha256, role, input.sender, input.fileName])),
    } : null;
    const previous = async () => {
      if (delivery) {
        const received = await deps.db.mailReceipt.findUnique({ where: { key: delivery.key } });
        if (!received) return null;
        requireThat(received.fingerprint === delivery.fingerprint, "This mail receipt was already used for another document.");
        return { documentId: received.documentId, sameFileAs: null, route: null };
      }
      if (!receiptKey) return null;
      const row = await deps.db.document.findUnique({ where: { receiptKey },
        select: { id: true, sha256: true, wholePdf: true, requestedType: true, confirmedType: true, intakeRole: true } });
      if (!row) return null;
      requireThat(row.sha256 === sha256 && (input.wholePdf === undefined || row.wholePdf === input.wholePdf) && row.requestedType === (input.chosenType ?? null) && mayReadDocument(role, row),
        "This upload request was already used for another document.");
      return { documentId: row.id, sameFileAs: null, route: null };
    };
    const replay = await previous();
    if (replay) return replay;
    if (input.wholePdf) requireThat(wholePdf, "Whole PDF reading is unavailable for this upload. Refresh the Inbox.");
    requireThat(await validatePdf(input.bytes, deps.config.maxPdfPages), "Provide an unencrypted PDF with " + (deps.config.maxPdfPages === 1 ? "one readable page." : "1 to " + deps.config.maxPdfPages + " readable pages."));
    const earlier = await findEarlier();
    const version = await deps.files.put(fileKey, input.bytes);
    const now = deps.clock.now();
    try {
      const id = await deps.db.$transaction(async db => {
        const row = await db.document.create({ data: {
          receiptKey, fileKey, sourceVersion: version || null, sha256, fileName: input.fileName, channel: input.channel,
          receivedAt: input.receivedAt ?? now, receivedBy: actor.name, sender: input.sender, createdAt: now, intakeRole: role,
          requestedType: input.chosenType, wholePdf, pdfProvider: wholePdf ? active.provider : null,
          processing: "pending", detectedType: "unknown", detectedConfidence: 0,
          typeStatus: "detected", extractorName: "Queued", fieldsJson: "[]",
        } });
        if (delivery) await db.mailReceipt.create({ data: { ...delivery, documentId: row.id, recordedAt: now } });
        await recordAudit({ db, clock: deps.clock }, { actor, action: "document_received", entityType: "document", entityId: row.id,
          summary: row.fileName + (row.wholePdf ? " was submitted for full PDF reading with " + active.label + "." : " was received for review.") });
        return row.id;
      });
      return { documentId: id, sameFileAs: earlier?.id ?? null, route: null };
    } catch (error) {
      const duplicate = await previous();
      if (duplicate) return duplicate;
      throw error;
    }
  }
  const earlier = await findEarlier();
  await deps.files.put(fileKey, input.bytes);

  const pdf = { bytes: input.bytes, fileName: input.fileName };
  // Fixture imports and standalone tools have no authenticated uploader. Keep them offline.
  const classification = await deps.extractor.classify(pdf);
  const readAs = input.chosenType ?? (classification.type === "unknown" ? null : classification.type);
  const fields = readAs ? (await deps.extractor.extract(pdf, readAs)).fields : [];
  const now = deps.clock.now();

  const document = await deps.db.document.create({
    data: {
      fileKey,
      fileName: input.fileName,
      sha256,
      channel: input.channel,
      sender: input.sender,
      receivedAt: input.receivedAt ?? now,
      receivedBy: actor.name,
      intakeRole: role,
      detectedType: classification.type,
      detectedConfidence: Math.round(classification.confidence * 100),
      detectedReasons: classification.reasons.join("\n"),
      typeStatus: "detected",
      extractorName: deps.extractor.name,
      fieldsJson: JSON.stringify(fields),
      reference: referenceOf(readAs, fields),
      createdAt: now,
    },
  });
  await recordAudit(deps, {
    actor,
    action: "document_received",
    entityType: "document",
    entityId: document.id,
    summary:
      `${input.fileName} was received by ${input.channel}` +
      (classification.type === "unknown"
        ? "; the type could not be detected."
        : `; detected as ${documentTypeLabel(classification.type)} (${document.detectedConfidence}% sure).`),
  });

  const route = input.chosenType ? await confirmDocumentType(deps, actor, document.id, input.chosenType) : null;
  return { documentId: document.id, sameFileAs: earlier?.id ?? null, route };
}

// ---------------------------------------------------------------------------------------- Inbox (simulated email and WhatsApp)

export type InboxEntry = InboxMessage & { importedDocumentId: string | null };

/** Messages waiting in the inbox, each marked with the document it became if it was already imported. */
export async function listInbox(deps: Pick<Deps, "db" | "inbox">): Promise<InboxEntry[]> {
  const messages = await deps.inbox.list();
  const entries: InboxEntry[] = [];
  for (const message of messages) {
    const sha256 = sha256OfBytes(await deps.inbox.read(message.id));
    const imported = await deps.db.document.findFirst({ where: { sha256, channel: { in: ["email", "whatsapp"] } } });
    entries.push({ ...message, importedDocumentId: imported?.id ?? null });
  }
  return entries;
}

export async function importInboxMessage(deps: Deps, actor: Actor, messageId: string): Promise<IntakeResult> {
  requireThat(!deps.auth, "Folder imports are disabled.");
  const message = (await deps.inbox.list()).find((candidate) => candidate.id === messageId);
  requireThat(message, "That message is no longer in the inbox.");
  return ingestDocument(deps, actor, {
    bytes: await deps.inbox.read(message.id),
    fileName: message.fileName,
    channel: message.channel,
    sender: message.sender,
    receivedAt: message.receivedAt ?? undefined,
  });
}

/** Imports every waiting message that has not been imported yet. Returns how many were imported. */
export async function importAllInbox(deps: Deps, actor: Actor): Promise<number> {
  requireThat(!deps.auth, "Folder imports are disabled.");
  let imported = 0;
  for (const entry of await listInbox(deps)) {
    if (entry.importedDocumentId) continue;
    await importInboxMessage(deps, actor, entry.id);
    imported++;
  }
  return imported;
}

// ---------------------------------------------------------------------------------------- type confirmation and routing

export type RouteResult = {
  kind: RouteKind;
  /** Order number, payment proof id or shipment number the document now belongs to. Null when it was only filed. */
  routedId: string | null;
  /** The page where work on this document continues. Null means its own document page. */
  path: string | null;
};

type Routed = { routedId: string | null; path: string | null };

type Router = {
  attach(deps: Deps, actor: Actor, document: DocumentRow): Promise<Routed>;
  detach(deps: Deps, actor: Actor, document: DocumentRow, cause: DetachCause): Promise<void>;
};

/** Document types whose workflow is not built yet are filed: stored, shown, and nothing else. */
const FILE_ONLY: Router = { attach: async () => ({ routedId: null, path: null }), detach: async () => undefined };

/** One router per destination. */
const ROUTERS: Record<RouteKind, Router> = {
  order: {
    attach: async (deps, actor, document) => {
      const { orderNo } = await attachPoDocument(deps, actor, document);
      return { routedId: orderNo, path: `/orders/${orderNo}/review` };
    },
    detach: detachPoDocument,
  },
  proforma: {
    attach: async (deps, actor, document) => {
      const { orderNo } = await attachProformaInvoice(deps, actor, document);
      return { routedId: orderNo, path: orderNo ? `/orders/${encodeURIComponent(orderNo)}` : null };
    },
    detach: detachProformaInvoice,
  },
  payment: {
    attach: async (deps, actor, document) => {
      const { proofId, orderNo } = await registerProof(deps, actor, document);
      return { routedId: proofId, path: orderNo ? `/payments/${orderNo}` : "/payments" };
    },
    detach: detachProof,
  },
  shipment: {
    attach: async (deps, actor, document) => {
      // A reference that matches no vendor PO or order is not guessed at: the document waits on the Shipments page.
      const { shipmentNo } = await attachShipmentDocument(deps, actor, document);
      return { routedId: shipmentNo, path: shipmentNo ? `/shipments/${shipmentNo}` : "/shipments" };
    },
    detach: detachShipmentDocument,
  },
  filed: FILE_ONLY,
};

const REVIEW_REASON = "Reviewed against the original after requesting full PDF reading.";
const TYPED_REASON = "Typed from the PDF: nothing could be read from it (a scan).";

/** Compare a retry with the original typed entries, even when someone has since corrected a field. */
async function checkTypedRetry(deps: Deps, actor: Actor, row: DocumentRow, typed: Record<string, string>) {
  const edits = await deps.db.auditEvent.findMany({
    where: { entityType: "document", entityId: row.id, action: "field_edit", reason: row.wholePdf ? REVIEW_REASON : TYPED_REASON,
      id: { gt: row.editsFromEventId } },
    select: { actorId: true, field: true, newValue: true },
  });
  requireThat(edits.length === Object.keys(typed).length &&
    edits.every(edit => edit.actorId === actor.id && edit.field && edit.newValue === typed[edit.field]),
    "This document was confirmed with different entries. Refresh the document.");
}

/**
 * A person confirms (or corrects) the type. Only now does the document affect anything else:
 * it is routed to an order, a payment or a shipment. A wrong detected type therefore never routes silently.
 */
export async function confirmDocumentType(
  deps: Deps,
  actor: Actor,
  documentId: string,
  type: DocumentType,
  options: {
    /**
     * Values a person typed from the PDF because nothing could read it (a scan). They are recorded as edits, with the
     * person's name, before the document is routed, so routing (an order, a payment match, a shipment) uses them.
     */
    typedValues?: Record<string, string>;
    /** Native retries may repeat an initial confirmation, never silently retype a document. */
    firstConfirmationOnly?: boolean;
  } = {},
): Promise<RouteResult> {
  const document = await getDocument(deps, documentId);
  requireThat(document.processing === "ready", "The document is still being read.");
  if (deps.auth) requireThat(mayUpload(actor.role, type) && mayReadDocument(actor.role, document) && mayUpload(actor.role, document.confirmedType), "This document is outside your role.");
  requireThat(isDocumentType(type), "Choose one of the known document types.");
  const spec = DOCUMENT_SPECS[type];
  // Typed values are checked before anything changes, so a wrong field name leaves the document exactly as it was.
  for (const [key, value] of Object.entries(options.typedValues ?? {})) {
    requireThat(findFieldSpec(spec, key), `"${key}" is not a field of a ${spec.label}.`);
    requireThat(validReviewEntry(key, value), "Check the length, line number and characters of the entered values.");
  }

  const mobileEntries = options.firstConfirmationOnly ? options.typedValues : undefined;
  if (document.typeStatus === "confirmed" && document.confirmedType === type) {
    if (mobileEntries) await checkTypedRetry(deps, actor, document, mobileEntries);
    return { kind: spec.routesTo, routedId: document.routedId, path: null };
  }

  if (mobileEntries) requireThat(await needsTyping(deps, document), "Only drafts and unreadable PDFs accept manual entries at confirmation.");
  const previousType = document.typeStatus === "confirmed" ? document.confirmedType : null;
  requireThat(!previousType || !options.firstConfirmationOnly, "A colleague already confirmed a different type. Refresh the document.");

  // Finish external work before locking a row. A reader or storage failure
  // must leave any earlier workflow and its evidence intact.
  let reread: Pick<DocumentRow, "fieldsJson" | "reference" | "readerNote" | "readingId" | "extractorName"> | undefined;
  if (document.wholePdf || workingType(document) !== type) {
    const bytes = await deps.files.get(document.fileKey, document.sourceVersion);
    requireThat(sha256OfBytes(bytes) === document.sha256, "The PDF has changed. Upload the original again.");
    // A draft never counts as extracted evidence. Changing type starts a new edit history.
    if (document.wholePdf) {
      requireThat(Object.values(options.typedValues ?? {}).some(value => normalizeInput(value) !== null),
        "Review and enter values from the original PDF before confirming.");
      reread = { fieldsJson: "[]", reference: null, readerNote: "Values reviewed against the PDF.",
        readingId: null, extractorName: document.extractorName };
    } else if (document.extractorName === MANUAL_REVIEW) {
      requireThat(Object.values(options.typedValues ?? {}).some(value => normalizeInput(value) !== null),
        "Enter values from the PDF before confirming.");
    } else {
      const reading = deps.auth ? await readLocalUpload(deps, bytes, document.fileName, actor.role, type) : null;
      const extraction = reading ?? await deps.extractor.extract({ bytes, fileName: document.fileName }, type);
      reread = { fieldsJson: JSON.stringify(extraction.fields), reference: referenceOf(type, extraction.fields),
        readerNote: reading?.readerNote ?? null, readingId: null,
        extractorName: reading?.extractorName ?? deps.extractor.name };
    }
  }

  return workflowTransaction(deps, async scoped => {
    const tx = scoped.db;
    const claim = await tx.document.updateMany({
      where: { id: document.id, processing: "ready", confirmedType: document.confirmedType,
        typeStatus: document.typeStatus, confirmedAt: document.confirmedAt, editsFromEventId: document.editsFromEventId },
      data: { typeStatus: "confirmed", confirmedType: type, confirmedBy: actor.name, confirmedAt: deps.clock.now(),
        routedKind: null, routedId: null, ...reread },
    });
    if (!claim.count) {
      const latest = await getDocument(scoped, document.id);
      requireThat(latest.typeStatus === "confirmed" && latest.confirmedType === type &&
        (!deps.auth || mayReadDocument(actor.role, latest)), "The document changed. Refresh it before confirming.");
      if (mobileEntries) await checkTypedRetry(scoped, actor, latest, mobileEntries);
      return { kind: spec.routesTo, routedId: latest.routedId, path: null };
    }
    if (previousType && document.routedKind) {
      await ROUTERS[document.routedKind as RouteKind].detach(scoped, actor, document, "retyped");
    }
    const changed = previousType !== null || (document.detectedType !== type && document.detectedType !== "unknown");
    const confirmation = await recordAudit(scoped, {
      actor,
      action: changed ? "type_changed" : "type_confirmed",
      entityType: "document",
      entityId: document.id,
      field: "documentType",
      oldValue: previousType ?? document.detectedType,
      newValue: type,
      summary: changed
        ? `${actor.name} changed the type of ${document.fileName} from ${documentTypeLabel(previousType ?? document.detectedType)} to ${spec.label}.`
        : `${actor.name} confirmed ${document.fileName} as ${spec.label}.`,
    });
    // Ignore edits from an earlier reading. The confirmation itself is the
    // boundary, so unrelated audit writes cannot move it.
    let updated = reread ? await tx.document.update({ where: { id: document.id }, data: { editsFromEventId: confirmation } })
      : await getDocument(scoped, document.id);
    if (options.typedValues) updated = await recordTypedValues(scoped, actor, updated, type, options.typedValues);
    const routed = await ROUTERS[spec.routesTo].attach(scoped, actor, updated);
    await tx.document.update({ where: { id: document.id }, data: { routedKind: spec.routesTo, routedId: routed.routedId } });
    return { kind: spec.routesTo, routedId: routed.routedId, path: routed.path };
  }, document.routedKind === "payment" || spec.routesTo === "payment" ? { isolationLevel: "Serializable" } : undefined);
}

/**
 * Records what a person typed from a PDF nothing could read. Each value is an ordinary field edit (audit log: who, when,
 * old value, new value, "typed from the PDF"); the empty reading stays as it was. Unknown field names are refused.
 */
async function recordTypedValues(deps: Deps, actor: Actor, document: DocumentRow, type: DocumentType, typed: Record<string, string>): Promise<DocumentRow> {
  const spec = DOCUMENT_SPECS[type];
  const read = Object.fromEntries(parseExtractedFields(document).map((field) => [field.key, field.value]));
  for (const [key, text] of Object.entries(typed)) {
    const value = normalizeInput(text);
    const before = read[key] ?? null;
    if (value === null || value === before) continue;
    await recordAudit(deps, {
      actor,
      action: "field_edit",
      entityType: "document",
      entityId: document.id,
      field: key,
      oldValue: before,
      newValue: value,
      reason: document.wholePdf ? REVIEW_REASON : TYPED_REASON,
      summary: `${actor.name} ${document.wholePdf ? "reviewed" : "typed"} ${fieldLabel(spec, key)} from ${document.fileName}: "${value}".`,
    });
  }
  // The stored reference lets the shipment and payment pages find the document by its number.
  const referenceKey = spec.referenceField;
  const typedReference = referenceKey ? normalizeInput(typed[referenceKey]) : null;
  return typedReference ? deps.db.document.update({ where: { id: document.id }, data: { reference: typedReference } }) : document;
}

/**
 * Removes a document from OrderFlow, as if it had never arrived (a demo convenience: a wrong upload, or a scene to repeat).
 * It is first taken back from wherever it was routed, by the same steps as a type change, so the same limits apply: a
 * document that led to a Navision export or to a payment Finance confirmed cannot be removed. An order that existed only
 * because of this document is deleted with it. The audit log keeps every earlier event and records the removal.
 * The PDF bytes stay in the file store (another document may have the same bytes); an Inbox message shows as waiting again.
 */
export async function removeDocument(deps: Deps, actor: Actor, documentId: string): Promise<{ fileName: string; deletedOrderNo: string | null }> {
  // Removing the evidence and undoing its workflow must succeed or fail together.
  return workflowTransaction(deps, scoped => removeRoutedDocument(scoped, actor, documentId), { isolationLevel: "Serializable" });
}

async function removeRoutedDocument(deps: Deps, actor: Actor, documentId: string) {
  const document = await getDocument(deps, documentId);
  if (deps.auth) requireThat(mayUpload(actor.role, document.confirmedType) && mayReadDocument(actor.role, document), "This document is outside your role.");
  // The PO version (story 1) or the PI number (story 3) tell which order, if any, this document belongs to.
  const version = await deps.db.poVersion.findUnique({ where: { documentId } });
  const orderNo = version?.orderNo ?? (document.routedKind === "proforma" ? document.routedId : null);
  const orderBefore = orderNo ? await deps.db.order.findUnique({ where: { orderNo } }) : null;

  if (document.typeStatus === "confirmed" && document.routedKind) {
    await ROUTERS[document.routedKind as RouteKind].detach(deps, actor, document, "removed");
  }
  if (version) await deps.db.poVersion.delete({ where: { id: version.id } });
  await deps.db.flagDecision.deleteMany({ where: { entityType: "document", entityId: documentId } });
  await deps.db.document.delete({ where: { id: documentId } });

  // Delete the order only if this removal is what withdrew it and no other PO version is left on it.
  let deletedOrderNo: string | null = null;
  if (orderNo && orderBefore?.status === "open") {
    const orderAfter = await deps.db.order.findUnique({ where: { orderNo } });
    const versionsLeft = await deps.db.poVersion.count({ where: { orderNo } });
    if (orderAfter?.status === "cancelled" && versionsLeft === 0) {
      await deps.db.order.delete({ where: { orderNo } });
      deletedOrderNo = orderNo;
    }
  }

  await recordAudit(deps, {
    actor,
    action: "document_removed",
    entityType: "document",
    entityId: documentId,
    orderNo,
    summary: `${actor.name} removed ${document.fileName}` + (deletedOrderNo ? `, and with it ${deletedOrderNo}, which existed only because of this document.` : "."),
  });
  return { fileName: document.fileName, deletedOrderNo };
}

/** True when the reader found no value at all in a PDF (so far: a PDF of an unknown type is only read once its type is chosen). */
export function nothingWasRead(document: Pick<DocumentRow, "fieldsJson">): boolean {
  return parseExtractedFields(document).every((field) => field.value === null || field.value.trim() === "");
}

/**
 * Require explicit entries for a draft or unreadable PDF. An unknown local text PDF
 * can still be parsed after staff choose its type.
 */
export async function needsTyping(deps: Pick<Deps, "files" | "auth">, document: DocumentRow): Promise<boolean> {
  if (document.processing !== "ready" || document.typeStatus === "confirmed" || !nothingWasRead(document)) return false;
  // A readable document with an unknown title can be parsed once staff choose its type.
  if (document.wholePdf) return true;
  if (deps.auth) return document.extractorName === MANUAL_REVIEW ||
    (document.detectedType !== "unknown" && !!document.readerNote);
  // Offline sample tools use the plain text reader. Preserve their historic scan imports.
  if (document.detectedReasons?.includes("Scanned PDF (no text layer): read with Amazon Textract.")) return false;
  const bytes = await deps.files.get(document.fileKey, document.sourceVersion);
  return readPdfText(bytes).then(text => !text.items.length, () => true);
}

export async function listDocuments(deps: Pick<Deps, "db">, limit = 100, role?: Actor["role"]): Promise<DocumentRow[]> {
  return deps.db.document.findMany({ where: role ? documentScope(role) : {}, orderBy: [{ receivedAt: "desc" }, { createdAt: "desc" }], take: limit });
}

/** Where to send the person after a document was routed. */
export function pathForRoute(documentId: string, route: RouteResult | null, actor: Actor, access: RoleAccess): string {
  return route?.path && canOpenPath(actor, route.path, access) ? route.path : `/documents/${documentId}`;
}

export function parseDocumentType(value: string): DocumentType {
  if (!isDocumentType(value)) throw new UserError("Choose one of the known document types.");
  return value;
}
