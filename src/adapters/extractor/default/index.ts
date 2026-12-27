// What: the default DocumentExtractor: pdf.js text with positions, known real-world layouts (templates), then a keyword classifier and label rules.
// Used by the upload worker, offline tools and the LLM fallback.
// To extend: a new real layout gets a template in ./templates; our generated sample layouts are described in layouts.ts.
import type { DocumentType } from "@/domain/documents";
import { type PdfText, readPdfText } from "../pdfText";
import type { Classification, DocumentExtractor, ExtractionResult, PdfInput } from "../types";
import { classifyText } from "./classifier";
import { parseByLayout } from "./labelParser";
import { findTemplate } from "./templates";
import { toFields } from "./templates/helpers";

/** A recognised layout is a strong signal, but a person still confirms the type. */
const TEMPLATE_CONFIDENCE = 0.97;

export class DefaultExtractor implements DocumentExtractor {
  constructor(private readonly readText = readPdfText) {}

  readonly name = "default (pdf.js text, known layouts and label rules)";

  /** classify() and extract() are usually called one after the other for the same bytes, so the text is read once. */
  private readonly textCache = new WeakMap<Uint8Array, Promise<PdfText>>();

  async classify(pdf: PdfInput): Promise<Classification> {
    const text = await this.read(pdf);
    const template = findTemplate(text);
    if (template) {
      return { type: template.type, confidence: TEMPLATE_CONFIDENCE, reasons: [`The layout is recognised: ${template.name}.`] };
    }
    return classifyText(text);
  }

  async extract(pdf: PdfInput, type: DocumentType): Promise<ExtractionResult> {
    const text = await this.read(pdf);
    // A known layout is read by its template, but only for the type a person chose: a different type means the generic rules.
    const template = findTemplate(text);
    if (template && template.type === type) {
      const { header, rows } = template.read(text);
      return { type, fields: toFields(type, header, rows) };
    }
    return { type, fields: parseByLayout(text, type) };
  }

  /** Also used by the LLM extractor, which sends this text (with positions) to the model. */
  read(pdf: PdfInput): Promise<PdfText> {
    let text = this.textCache.get(pdf.bytes);
    if (!text) {
      text = this.readText(pdf.bytes);
      this.textCache.set(pdf.bytes, text);
    }
    return text;
  }
}
