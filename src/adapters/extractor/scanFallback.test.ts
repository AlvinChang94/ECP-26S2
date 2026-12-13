// What: unit tests for ScanFallbackExtractor: text PDFs go to the usual reader, scans to the scan reader, and a failing scan reader falls back.
// Who calls it: `npm test` (Vitest). The readers are fakes; no PDF is read and no AWS call is made.
// To extend: add a case when the fallback gains a rule (for example a minimum amount of text before a PDF counts as "text").
import { describe, expect, it } from "vitest";
import type { DocumentType } from "@/domain/documents";
import { ScanFallbackExtractor } from "./scanFallback";
import type { Classification, DocumentExtractor, ExtractionResult, PdfInput } from "./types";

class FakeReader implements DocumentExtractor {
  calls: string[] = [];
  constructor(
    readonly name: string,
    private readonly fail = false,
  ) {}
  async classify(pdf: PdfInput): Promise<Classification> {
    this.calls.push(`classify ${pdf.fileName}`);
    if (this.fail) throw Object.assign(new Error("AccessDenied"), { name: "AccessDeniedException" });
    return { type: "vendor_invoice", confidence: 0.9, reasons: [`read by ${this.name}`] };
  }
  async extract(pdf: PdfInput, type: DocumentType): Promise<ExtractionResult> {
    this.calls.push(`extract ${pdf.fileName}`);
    if (this.fail) throw new Error("job failed");
    return { type, fields: [{ key: "invoiceNumber", value: this.name, page: 1, bbox: null, confidence: 0.9 }] };
  }
}

const pdf = (fileName: string): PdfInput => ({ bytes: new Uint8Array([fileName.length]), fileName });

describe("ScanFallbackExtractor", () => {
  it("leaves text PDFs to the usual reader: Textract is never called for them", async () => {
    const usual = new FakeReader("pdf.js");
    const scans = new FakeReader("Textract");
    const reader = new ScanFallbackExtractor(usual, scans, async () => true);
    await reader.classify(pdf("invoice.pdf"));
    await reader.extract(pdf("invoice.pdf"), "vendor_invoice");
    expect(usual.calls).toEqual(["classify invoice.pdf", "extract invoice.pdf"]);
    expect(scans.calls).toEqual([]);
  });

  it("sends a scan (no text layer) to the scan reader and says so in the reasons", async () => {
    const usual = new FakeReader("pdf.js");
    const scans = new FakeReader("Textract");
    const reader = new ScanFallbackExtractor(usual, scans, async () => false);
    const classification = await reader.classify(pdf("scan.pdf"));
    expect(classification.reasons[0]).toBe("Scanned PDF (no text layer): read with Amazon Textract.");
    expect((await reader.extract(pdf("scan.pdf"), "vendor_invoice")).fields[0].value).toBe("Textract");
    expect(usual.calls).toEqual([]);
  });

  it("checks for text once per PDF, not once per call", async () => {
    let checks = 0;
    const bytes = new Uint8Array([1, 2, 3]);
    const reader = new ScanFallbackExtractor(new FakeReader("pdf.js"), new FakeReader("Textract"), async () => {
      checks++;
      return false;
    });
    await reader.classify({ bytes, fileName: "scan.pdf" });
    await reader.extract({ bytes, fileName: "scan.pdf" }, "vendor_invoice");
    expect(checks).toBe(1);
  });

  it("falls back to the usual reader when Textract fails, and says why: the document is still taken in", async () => {
    const usual = new FakeReader("pdf.js");
    const reader = new ScanFallbackExtractor(usual, new FakeReader("Textract", true), async () => false);
    const classification = await reader.classify(pdf("scan.pdf"));
    expect(classification.reasons[0]).toBe("Amazon Textract could not read this scan (AccessDeniedException: AccessDenied).");
    expect((await reader.extract(pdf("scan.pdf"), "vendor_invoice")).fields[0].value).toBe("pdf.js");
  });

  it("names both readers, so each document records what could have read it", () => {
    expect(new ScanFallbackExtractor(new FakeReader("pdf.js"), new FakeReader("Textract")).name).toBe("pdf.js; Textract for scanned PDFs");
  });
});
