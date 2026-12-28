import { DefaultExtractor } from "@/adapters/extractor/default";
import { findTemplate } from "@/adapters/extractor/default/templates";
import { purchasePacket } from "@/adapters/extractor/default/templates/scans";
import { readWholePdf } from "@/adapters/extractor/llm/wholePdf";
import { readPdfText } from "@/adapters/extractor/pdfText";
import { ManualReviewRequired, MAX_SCAN_PAGES, readScanPages, SCAN_LIMIT_NOTE } from "@/adapters/extractor/ocr";
import { reviewScanFields } from "@/adapters/extractor/paymentAi";
import { resolveAi } from "@/adapters/aiConfig";
import { validReviewEntry } from "@/domain/pdfReview";
import { createAiReader } from "@/adapters/extractor/llm/providers";
import type { ActorRole } from "@/domain/audit";
import { DOCUMENT_SPECS, isDocumentType } from "@/domain/documents";
import { mayUpload } from "@/domain/access";
import { sha256OfBytes } from "@/domain/hash";
import type { Deps } from "./deps";

export const MANUAL_REVIEW = "Manual review";

// Shared by the queue worker and the synthetic payment assessment.
export async function readSource(bytes: Uint8Array, fileName: string) {
  const text = await readPdfText(bytes, readScanPages, MAX_SCAN_PAGES);
  const scanPages = text.scanPages ?? [];
  const scanned = scanPages.length > 0;
  const extractor = new DefaultExtractor(async () => text);
  const pdf = { bytes, fileName };
  const classification = await extractor.classify(pdf);
  if (text.coverOnly && findTemplate(text) !== purchasePacket) throw new ManualReviewRequired(SCAN_LIMIT_NOTE);
  async function extract(type: Parameters<DefaultExtractor["extract"]>[1]) {
    const result = await extractor.extract(pdf, type);
    if (scanned && type === "proof_of_payment") return { ...result, fields: reviewScanFields(result.fields, scanPages) };
    return result;
  }
  return { text, scanned, scanPages, classification, extract };
}

// The fallback and retyping paths must never spend another request or change providers.
export async function readLocalUpload(deps: Deps, bytes: Uint8Array, fileName: string, role: ActorRole | null, requested?: string | null) {
  const { text, scanned, scanPages, classification, extract } = await readSource(bytes, fileName);
  if (!text.items.length) throw new ManualReviewRequired("No text was readable. Enter the values from the original PDF.");
  if (text.coverOnly && (!role || !mayUpload(role, "vendor_po") || (requested && requested !== "vendor_po"))) {
    throw new ManualReviewRequired(SCAN_LIMIT_NOTE);
  }
  const target = requested ?? classification.type;
  const type = isDocumentType(target) && role && mayUpload(role, target) ? target : null;
  const fields = type ? (await extract(type)).fields : [];
  const empty = scanPages.filter(page => !text.lines.some(line => line.page === page));
  let readerNote = scanned
    ? `Local OCR on ${scanPages.length === 1 ? "page" : "pages"} ${scanPages.join(", ")}. Check the scan.` : "";
  if (text.coverOnly) readerNote = `Only page 1 of ${text.pageCount} was read. More than ${MAX_SCAN_PAGES} pages need OCR. Check every attachment before confirming.`;
  if (empty.length) readerNote += ` No text on ${empty.length === 1 ? "page" : "pages"} ${empty.join(", ")}.`;
  const active = resolveAi(deps.config.ai);
  if (type === "proof_of_payment" && !active.ready) {
    readerNote += ` ${active.provider === "off" ? "AI" : active.label} paused. Verify against the original.`;
  }
  const extractorName = !scanned ? "PDF text" : text.coverOnly || scanPages.length === text.pageCount ? "Local OCR" : "PDF text + local OCR";
  return { type, classification, fields, readerNote: readerNote.trim().slice(0, 191) || null, extractorName };
}

export async function readReceipt(deps: Deps, id: string, { retry = true } = {}) {
  const { db, files } = deps;
  const now = deps.clock.now();
  const leaseUntil = new Date(now.getTime() + 120000);
  const claim = await db.document.updateMany({
    where: { id, typeStatus: "detected", attempts: { lt: 3 }, processing: { in: ["pending", "queued", "reading"] },
      OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }, { processing: "queued" }] },
    data: { processing: "reading", leaseUntil, attempts: { increment: 1 } },
  });
  if (!claim.count) return;
  const where = { id, processing: "reading", leaseUntil };
  const row = await db.document.findUniqueOrThrow({ where: { id } });
  try {
    const bytes = await files.get(row.fileKey, row.sourceVersion);
    if (row.sha256 !== sha256OfBytes(bytes)) throw new Error("File integrity check failed");
    const role = row.intakeRole as ActorRole | null;
    if (row.wholePdf) {
      const active = resolveAi(deps.config.ai);
      // Older opt-in receipts were exclusively for OpenAI.
      const sameProvider = active.provider === (row.pdfProvider ?? "openai");
      const result = sameProvider ? await readWholePdf(createAiReader(db, deps.config.ai), deps.config, bytes,
        id, role, row.channel, row.requestedType) : null;
      // Unsupported attachments stay unclassified. A missing provider response gets a local reading.
      if (result && (!result.type || Object.keys(result.draft).length)) {
        await db.document.updateMany({ where, data: {
          processing: "ready", leaseUntil: null, detectedType: result.type ?? "unknown", detectedConfidence: 0,
          readerNote: result.note, extractorName: active.label + " · full PDF", pdfDraftJson: JSON.stringify(result.draft),
        } });
        return;
      }
    }
    const { type, classification, fields, readerNote, extractorName } =
      await readLocalUpload(deps, bytes, row.fileName, role, row.requestedType);
    if (row.wholePdf) {
      // Preserve the same review contract for the API and web, even after a fallback.
      const draft = Object.fromEntries(fields.filter(field => field.value && validReviewEntry(field.key, field.value))
        .map(field => [field.key, { value: field.value, page: field.page }]));
      await db.document.updateMany({ where, data: {
        processing: "ready", leaseUntil: null, detectedType: type ?? "unknown", detectedConfidence: 0,
        readerNote: ("AI reading unavailable. Check the local draft against the PDF. " + (readerNote ?? "")).trim().slice(0, 191),
        extractorName, pdfDraftJson: JSON.stringify(draft),
      } });
      return;
    }
    const reference = type ? fields.find(f => f.key === DOCUMENT_SPECS[type].referenceField)?.value : null;
    await db.document.updateMany({ where, data: {
      processing: "ready", leaseUntil: null, detectedType: type ?? "unknown",
      detectedConfidence: type && type === classification.type ? Math.round(classification.confidence * 100) : 0,
      detectedReasons: row.requestedType ? "Document type supplied during upload." : classification.reasons.join("\n"),
      extractorName, readerNote,
      reference, fieldsJson: JSON.stringify(fields),
    } });
  } catch (error) {
    if (!(error instanceof ManualReviewRequired) && retry && row.attempts < 3) {
      await db.document.updateMany({ where, data: { processing: "pending", leaseUntil: new Date(now.getTime() + 30000 * row.attempts) } });
      throw error;
    }
    await db.document.updateMany({ where, data: {
      processing: "ready", leaseUntil: null, extractorName: MANUAL_REVIEW,
      readerNote: error instanceof ManualReviewRequired ? error.message :
        "The PDF could not be read automatically. Choose its type and enter the values from the original.",
    } });
  }
}
