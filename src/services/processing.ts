import { DefaultExtractor } from "@/adapters/extractor/default";
import { readPdfText } from "@/adapters/extractor/pdfText";
import { ManualReviewRequired, readScanPages } from "@/adapters/extractor/ocr";
import { proposePayment, reviewScanFields } from "@/adapters/extractor/paymentAi";
import { resolveAi } from "@/adapters/aiConfig";
import { LlmExtractor } from "@/adapters/extractor/llm";
import { createAiReader } from "@/adapters/extractor/llm/providers";
import type { ActorRole } from "@/domain/audit";
import { DOCUMENT_SPECS, isDocumentType } from "@/domain/documents";
import { mayUpload } from "@/domain/access";
import { sha256OfBytes } from "@/domain/hash";
import type { Deps } from "./deps";

export const MANUAL_REVIEW = "Manual review";

// Shared by the queue worker and the synthetic payment assessment.
export async function readSource(bytes: Uint8Array, fileName: string) {
  const text = await readPdfText(bytes, readScanPages);
  const scanPages = text.scanPages ?? [];
  const scanned = scanPages.length > 0;
  const extractor = new DefaultExtractor(async () => text);
  const pdf = { bytes, fileName };
  const classification = await extractor.classify(pdf);
  async function extract(type: Parameters<DefaultExtractor["extract"]>[1]) {
    const result = await extractor.extract(pdf, type);
    if (scanned && type === "proof_of_payment") return { ...result, fields: reviewScanFields(result.fields, scanPages) };
    return result;
  }
  return { text, scanned, scanPages, classification, extract };
}

// Both inline development uploads and the AWS worker use the same provider and evidence checks.
export async function readUpload(deps: Deps, bytes: Uint8Array, fileName: string, digest: string,
  role: ActorRole | null, channel: string, requested?: string | null) {
  const { config, db } = deps;
  const { text, scanned, scanPages, classification: baseline, extract } = await readSource(bytes, fileName);
  if (!text.items.length) throw new ManualReviewRequired("No text was readable. Enter the values from the original PDF.");
  const { ready, label } = resolveAi(config.ai);
  const eligible = config.dataPack === "synthetic" && channel === "upload" && role !== null && mayUpload(role, null);
  const pdf = { bytes, fileName };
  // Finance and detected proofs never go through the general document prompts.
  const general = eligible && ready && config.ai.preferences.documents && role !== "finance" &&
    requested !== "proof_of_payment" && baseline.type !== "proof_of_payment" &&
    !/\b(?:IBAN|SWIFT|bank (?:account|reference)|proof of payment)\b/i.test(text.fullText)
    ? new LlmExtractor(createAiReader(db, config.ai), new DefaultExtractor(async () => text)) : null;
  const proposed = general && !requested ? await general.classify(pdf) : null;
  const classification = proposed && role && mayUpload(role, proposed.type) ? proposed : baseline;
  const target = requested ?? classification.type;
  const type = isDocumentType(target) && role && (!deps.auth || mayUpload(role, target)) ? target : null;
  const assisted = general && type && role && mayUpload(role, type);
  let fields = type ? (assisted ? await general.extract(pdf, type) : await extract(type)).fields : [];
  const empty = scanPages.filter(page => !text.lines.some(line => line.page === page));
  let readerNote = scanned
    ? `Local OCR on ${scanPages.length === 1 ? "page" : "pages"} ${scanPages.join(", ")}. Check the scan.` : "";
  if (empty.length) readerNote += ` No text on ${empty.length === 1 ? "page" : "pages"} ${empty.join(", ")}.`;
  let readingId: string | null = null;
  if (type === "proof_of_payment" && eligible && role === "finance" && config.ai.preferences.payments) {
    const ai = await proposePayment(db, text, digest, fields, config.ai);
    fields = ai.fields;
    readingId = ai.readingId;
    readerNote = [readerNote, ai.note].filter(Boolean).join(" ");
  }
  const reader = !scanned ? "PDF text" : scanPages.length === text.pageCount ? "Local OCR" : "PDF text + local OCR";
  const extractorName = reader + (assisted ? " · " + label + " with local fallback" : "");
  return { type, classification, fields, readerNote: readerNote || null, readingId, extractorName };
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
    const { type, classification, fields, readerNote, readingId, extractorName } =
      await readUpload(deps, bytes, row.fileName, row.sha256, row.intakeRole as ActorRole | null, row.channel, row.requestedType);
    const reference = type ? fields.find(f => f.key === DOCUMENT_SPECS[type].referenceField)?.value : null;
    await db.document.updateMany({ where, data: {
      processing: "ready", leaseUntil: null, detectedType: type ?? "unknown",
      detectedConfidence: type && type === classification.type ? Math.round(classification.confidence * 100) : 0,
      detectedReasons: row.requestedType ? "Document type supplied during upload." : classification.reasons.join("\n"),
      extractorName, readerNote, readingId,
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
