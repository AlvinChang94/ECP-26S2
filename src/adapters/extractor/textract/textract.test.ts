// What: tests Textract OCR and invoice mapping with a fake AWS client; no PDF or request is sent to AWS.
// Who calls it: `npm test`.
// To extend: add fake Textract responses for another field mapping or AWS job outcome.
import {
  GetDocumentTextDetectionCommand,
  GetExpenseAnalysisCommand,
  StartDocumentTextDetectionCommand,
  StartExpenseAnalysisCommand,
} from "@aws-sdk/client-textract";
import { describe, expect, it } from "vitest";
import { sha256OfBytes } from "@/domain/hash";
import { TextractExtractor, type TextractSender } from "./index";

const pdf = { bytes: new Uint8Array([37, 80, 68, 70, 45, 49]), fileName: "invoice.pdf" };
const box = { Width: 0.2, Height: 0.03, Left: 0.1, Top: 0.02 };

function fakeSender(respond: (command: unknown) => Promise<unknown>): TextractSender {
  return { send: respond } as unknown as TextractSender;
}

describe("TextractExtractor", () => {
  it("classifies OCR text and maps invoice fields, line items, confidence and page boxes", async () => {
    const calls: unknown[] = [];
    const sender = fakeSender(async (command) => {
      calls.push(command);
      if (command instanceof StartDocumentTextDetectionCommand) return { JobId: "text-job" };
      if (command instanceof GetDocumentTextDetectionCommand) {
        return command.input.NextToken
          ? { Blocks: [{ BlockType: "LINE", Text: "Supplier invoice", Page: 1, Geometry: { BoundingBox: box } }] }
          : {
              JobStatus: "SUCCEEDED",
              NextToken: "next-page",
              Blocks: [{ BlockType: "LINE", Text: "TAX INVOICE", Page: 1, Geometry: { BoundingBox: box } }],
            };
      }
      if (command instanceof StartExpenseAnalysisCommand) return { JobId: "expense-job" };
      if (command instanceof GetExpenseAnalysisCommand) {
        return {
          JobStatus: "SUCCEEDED",
          ExpenseDocuments: [
            {
              SummaryFields: [
                { Type: { Text: "INVOICE_RECEIPT_ID" }, ValueDetection: { Text: "INV-261072306", Confidence: 99, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                { Type: { Text: "INVOICE_RECEIPT_DATE" }, ValueDetection: { Text: "03/12/2026", Confidence: 98, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                { Type: { Text: "VENDOR_NAME" }, ValueDetection: { Text: "COMPUTER INFOTECH", Confidence: 97, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                { Type: { Text: "PO_NUMBER" }, ValueDetection: { Text: "PO-8341", Confidence: 96, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                { Type: { Text: "CURRENCY" }, ValueDetection: { Text: "SGD", Confidence: 95, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                { Type: { Text: "TOTAL" }, ValueDetection: { Text: "1,200.00", Confidence: 94, Geometry: { BoundingBox: box } }, PageNumber: 1 },
              ],
              LineItemGroups: [
                {
                  LineItems: [
                    {
                      LineItemExpenseFields: [
                        { Type: { Text: "PRODUCT_CODE" }, ValueDetection: { Text: "PART-01", Confidence: 93, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                        { Type: { Text: "ITEM" }, ValueDetection: { Text: "Computer accessory", Confidence: 92, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                        { Type: { Text: "QUANTITY" }, ValueDetection: { Text: "2", Confidence: 91, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                        { Type: { Text: "UNIT_PRICE" }, ValueDetection: { Text: "500.00", Confidence: 90, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                        { Type: { Text: "PRICE" }, ValueDetection: { Text: "1,000.00", Confidence: 89, Geometry: { BoundingBox: box } }, PageNumber: 1 },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        };
      }
      throw new Error("Unexpected Textract command.");
    });
    const extractor = new TextractExtractor("private-documents", "ap-southeast-1", sender, async () => undefined);

    const classification = await extractor.classify(pdf);
    const result = await extractor.extract(pdf, "vendor_invoice");
    const fields = new Map(result.fields.map((field) => [field.key, field]));

    expect(classification.type).toBe("vendor_invoice");
    expect(fields.get("invoiceNumber")).toMatchObject({ value: "INV-261072306", page: 1, confidence: 0.99, bbox: { x: 0.1, y: 0.02, width: 0.2, height: 0.03 } });
    expect(fields.get("invoiceDate")?.value).toBe("03/12/2026");
    expect(fields.get("vendorName")?.value).toBe("COMPUTER INFOTECH");
    expect(fields.get("poNumber")?.value).toBe("PO-8341");
    expect(fields.get("currency")?.value).toBe("SGD");
    expect(fields.get("totalAmount")?.value).toBe("1,200.00");
    expect(fields.get("lines[0].partNo")?.value).toBe("PART-01");
    expect(fields.get("lines[0].unitPrice")?.value).toBe("500.00");
    expect(fields.get("lines[0].lineTotal")?.value).toBe("1,000.00");
    expect(calls.filter((command) => command instanceof StartDocumentTextDetectionCommand)).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: { DocumentLocation: { S3Object: { Bucket: "private-documents", Name: `documents/${sha256OfBytes(pdf.bytes)}.pdf` } } },
    });
  });

  it("surfaces failed Textract jobs instead of silently returning empty fields", async () => {
    const sender = fakeSender(async (command) => {
      if (command instanceof StartDocumentTextDetectionCommand) return { JobId: "failed-job" };
      if (command instanceof GetDocumentTextDetectionCommand) return { JobStatus: "FAILED", StatusMessage: "Unsupported document." };
      throw new Error("Unexpected Textract command.");
    });
    const extractor = new TextractExtractor("private-documents", "ap-southeast-1", sender, async () => undefined);

    await expect(extractor.classify(pdf)).rejects.toThrow("Textract text detection failed: Unsupported document.");
  });

  it("does not hide an invoice-analysis failure", async () => {
    const sender = fakeSender(async (command) => {
      if (command instanceof StartDocumentTextDetectionCommand) return { JobId: "text-job" };
      if (command instanceof GetDocumentTextDetectionCommand) {
        return { JobStatus: "SUCCEEDED", Blocks: [{ BlockType: "LINE", Text: "TAX INVOICE", Page: 1, Geometry: { BoundingBox: box } }] };
      }
      if (command instanceof StartExpenseAnalysisCommand) return { JobId: "failed-expense-job" };
      if (command instanceof GetExpenseAnalysisCommand) return { JobStatus: "FAILED", StatusMessage: "No invoice detected." };
      throw new Error("Unexpected Textract command.");
    });
    const extractor = new TextractExtractor("private-documents", "ap-southeast-1", sender, async () => undefined);

    await expect(extractor.extract(pdf, "vendor_invoice")).rejects.toThrow("Textract invoice analysis failed: No invoice detected.");
  });
});
