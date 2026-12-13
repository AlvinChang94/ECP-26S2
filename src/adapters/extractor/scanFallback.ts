// What: reads a PDF with the usual reader (pdf.js text), and only when the PDF has no text layer (a scan) asks Amazon Textract instead.
// Who calls it: createExtractor() when SCAN_READER is "textract" (the default on AWS, where PDFs are in S3). Intake calls classify() and extract().
// To extend: the scan reader can be any DocumentExtractor (for example a Bedrock reader later); a failure always falls back to the usual reader.
import type { DocumentType } from "@/domain/documents";
import { readPdfText } from "./pdfText";
import type { Classification, DocumentExtractor, ExtractionResult, PdfInput } from "./types";

/** True when pdf.js finds any text in the PDF. A scan (an image of a page) has none. */
export async function pdfHasText(bytes: Uint8Array): Promise<boolean> {
  try {
    return (await readPdfText(bytes)).items.length > 0;
  } catch {
    return false; // pdf.js could not open it at all: let the scan reader try
  }
}

/** The first reason on a scan that Textract read: lets the app tell "a scan Textract read" from "a scan nobody could read". */
export const READ_WITH_TEXTRACT = "Scanned PDF (no text layer): read with Amazon Textract.";

export class ScanFallbackExtractor implements DocumentExtractor {
  readonly name: string;
  /** Classify and extract run one after the other on the same bytes: remember the text check instead of reading the PDF twice. */
  private readonly hasTextCache = new WeakMap<Uint8Array, Promise<boolean>>();

  constructor(
    private readonly usual: DocumentExtractor,
    private readonly scans: DocumentExtractor,
    private readonly hasText: (bytes: Uint8Array) => Promise<boolean> = pdfHasText,
  ) {
    this.name = `${usual.name}; ${scans.name} for scanned PDFs`;
  }

  async classify(pdf: PdfInput): Promise<Classification> {
    if (await this.isText(pdf)) return this.usual.classify(pdf);
    try {
      const result = await this.scans.classify(pdf);
      return { ...result, reasons: [READ_WITH_TEXTRACT, ...result.reasons] };
    } catch (error) {
      const fallback = await this.usual.classify(pdf);
      return { ...fallback, reasons: [`Amazon Textract could not read this scan (${describe(error)}).`, ...fallback.reasons] };
    }
  }

  async extract(pdf: PdfInput, type: DocumentType): Promise<ExtractionResult> {
    if (await this.isText(pdf)) return this.usual.extract(pdf, type);
    try {
      return await this.scans.extract(pdf, type);
    } catch (error) {
      console.error(`Amazon Textract could not read ${pdf.fileName}: ${describe(error)}`);
      return this.usual.extract(pdf, type);
    }
  }

  private isText(pdf: PdfInput): Promise<boolean> {
    let result = this.hasTextCache.get(pdf.bytes);
    if (!result) {
      result = this.hasText(pdf.bytes);
      this.hasTextCache.set(pdf.bytes, result);
    }
    return result;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
