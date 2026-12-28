import { z } from "zod";
import { resolveAi } from "@/adapters/aiConfig";
import type { AppConfig } from "@/adapters/config";
import { mayUpload } from "@/domain/access";
import type { ActorRole } from "@/domain/audit";
import { DOCUMENT_SPECS, DOCUMENT_TYPES, isDocumentType } from "@/domain/documents";
import { findFieldSpec } from "@/domain/fields";
import { MAX_DRAFT_LINES, validReviewEntry, type PdfDraft } from "@/domain/pdfReview";
import { readPdfText } from "../pdfText";
import { DefaultExtractor } from "../default";
import type { LlmReader } from ".";

export function canReadWholePdf(config: AppConfig, role: ActorRole | null, channel: string) {
  const active = resolveAi(config.ai);
  const { preferences } = config.ai;
  if (config.dataPack !== "synthetic" || !active.ready || !role || !mayUpload(role, null)) return false;
  if (channel !== "upload" && channel !== "whatsapp" && !(channel === "email" && preferences.mailPdfs)) return false;
  return role === "finance" ? preferences.payments : preferences.documents;
}

function hasPaymentDetails(text: string) {
  return /\b(?:IBAN|SWIFT|bank (?:account|reference)|proof of payment)\b/i.test(text);
}

const supporting = {
  correspondence: "This appears to be correspondence or a quotation. Leave it unconfirmed unless it is an order.",
  artwork: "This appears to be artwork. Leave it unconfirmed unless it contains a business document.",
  export_certificate: "This appears to be an export certificate. Do not file it as an import permit.",
  unknown: "No supported document was identified. Check the original before choosing a type.",
};
const answerSchema = z.strictObject({
  type: z.enum([...DOCUMENT_TYPES, "correspondence", "artwork", "export_certificate", "unknown"]),
  fields: z.array(z.strictObject({ key: z.string(), value: z.string(), page: z.number().int() })),
});
const instructions = [
  "Read the primary business document for Spectra Innovations. Inspect all pages including handwriting.",
  "Never combine an order with its attachments, later invoices, messages or other orders.",
  "A purchase order issued by Spectra to a supplier is vendor_po. An order from a customer to Spectra is customer_po.",
  "Classify a chat or quotation as correspondence, logos as artwork and an export certificate as export_certificate, never import_permit.",
  "If the primary document is ambiguous or unsupported, use unknown. Return no fields for types without listed keys.",
  "Copy legible values exactly, including punctuation, from the primary document only. Omit guesses and unreadable or absent fields.",
  `Return each key once with its 1-based PDF page. For lines use lines[0].partNo etc., starting at 0, at most ${MAX_DRAFT_LINES} rows.`,
].join(" ");

export async function readWholePdf(reader: LlmReader, config: AppConfig, bytes: Uint8Array, documentId: string,
  role: ActorRole | null, channel: string, requested: string | null) {
  if (!role || !canReadWholePdf(config, role, channel) || !mayUpload(role, requested) ||
    !bytes.length || bytes.length > config.maxUploadMiB * 1024 * 1024) return null;
  // Check the embedded text without starting OCR. A full scan can have no text layer.
  const text = await readPdfText(bytes);
  const pages = text.pageCount;
  const local = await new DefaultExtractor(async () => text).classify({ bytes, fileName: "document.pdf" });
  const finance = role === "finance";
  if (!finance && (local.type === "proof_of_payment" || (local.type === "unknown" && hasPaymentDetails(text.fullText)))) return null;
  if (!pages || pages > config.maxPdfPages) return null;
  const keys = DOCUMENT_TYPES.filter(type => mayUpload(role, type)).map(type => {
    const spec = DOCUMENT_SPECS[type];
    const header = spec.fields.filter(field => !field.enteredByStaff).map(field => field.key);
    return { type, header, lines: spec.lineFields.map(field => field.key) };
  });
  const paymentRules = " Only read a completed payment receipt or bank confirmation. Never treat an invoice or payment request as proof. " +
    "Read the amount received by the beneficiary and its currency. Exclude fees, balances and debits. " +
    "Keep the bank reference separate from the invoice reference. Omit account numbers and unrelated personal details.";
  const answer = await reader.readStructured({ task: "pdf", bytes, documentId, schema: answerSchema,
    purpose: finance ? "payments" : "documents", system: finance ? instructions + paymentRules : instructions,
    user: "Available field keys by document type: " + JSON.stringify(keys) });
  if (!answer) return null;
  const { type, fields } = answer;
  if (!isDocumentType(type)) return { type: null, note: supporting[type], draft: {} };
  if (!mayUpload(role, type) || (requested && requested !== type)) {
    return { type: null, note: "The suggested type conflicts with the upload. Review the original and choose its type.", draft: {} };
  }
  // Page numbers are model claims, never evidence boxes or confirmed values.
  const draft: PdfDraft = {};
  const seen = new Set<string>();
  for (const { key, value, page } of fields) {
    const field = findFieldSpec(DOCUMENT_SPECS[type], key);
    if (!field || field.enteredByStaff) continue;
    if (seen.has(key)) { delete draft[key]; continue; }
    seen.add(key);
    if (page < 1 || page > pages || !value.trim() || !validReviewEntry(key, value)) continue;
    draft[key] = { value: value.trim(), page };
  }
  const note = finance
    ? "Check the amount, currency and reference against the proof. Reviewing this draft does not mark the invoice paid."
    : `Check each suggestion against the PDF. The draft covers up to ${MAX_DRAFT_LINES} lines. Review additional lines and attachments separately.`;
  return { type, draft, note };
}
