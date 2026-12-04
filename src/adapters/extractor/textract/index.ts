// What: reads scanned PDFs with Amazon Textract and uses AnalyzeExpense for vendor-invoice fields.
// Who calls it: createExtractor() when EXTRACTOR=textract; the document intake service calls classify() and extract().
// To extend: add a Textract field mapping here; keep values, confidence and page boxes as Textract returned them.
import {
  GetDocumentTextDetectionCommand,
  GetExpenseAnalysisCommand,
  StartDocumentTextDetectionCommand,
  StartExpenseAnalysisCommand,
  TextractClient,
  type Block,
  type ExpenseField,
} from "@aws-sdk/client-textract";
import { z } from "zod";
import { DOCUMENT_SPECS, type BoundingBox, type DocumentType, type ExtractedField } from "@/domain/documents";
import { lineKey } from "@/domain/fields";
import { sha256OfBytes } from "@/domain/hash";
import { parseByLayout } from "../default/labelParser";
import { classifyText } from "../default/classifier";
import { findTemplate } from "../default/templates";
import { toFields } from "../default/templates/helpers";
import type { PdfText, PdfTextItem } from "../pdfText";
import type { Classification, DocumentExtractor, ExtractionResult, PdfInput } from "../types";

const MAX_POLL_ATTEMPTS = 180;
const POLL_DELAY_MS = 1000;

export type TextractSender = Pick<TextractClient, "send">;
type Wait = (milliseconds: number) => Promise<void>;

const SUMMARY_FIELD_KEYS: Record<string, string> = {
  INVOICERECEIPTID: "invoiceNumber",
  INVOICENUMBER: "invoiceNumber",
  INVOICERECEIPTDATE: "invoiceDate",
  INVOICEDATE: "invoiceDate",
  VENDORNAME: "vendorName",
  PONUMBER: "poNumber",
  CURRENCY: "currency",
};

const LINE_FIELD_KEYS: Record<string, string> = {
  PRODUCTCODE: "partNo",
  ITEM: "description",
  DESCRIPTION: "description",
  QUANTITY: "quantity",
  UNITPRICE: "unitPrice",
  PRICE: "lineTotal",
  LINETOTAL: "lineTotal",
  AMOUNT: "lineTotal",
};

const TextractBoundingBoxSchema = z.object({
  Left: z.number().optional(),
  Top: z.number().optional(),
  Width: z.number().optional(),
  Height: z.number().optional(),
});

const ExpenseFieldSchema = z.object({
  Type: z.object({ Text: z.string().optional() }).optional(),
  ValueDetection: z
    .object({
      Text: z.string().optional(),
      Confidence: z.number().min(0).max(100).optional(),
      Geometry: z.object({ BoundingBox: TextractBoundingBoxSchema.optional() }).optional(),
    })
    .optional(),
  PageNumber: z.number().int().positive().optional(),
});

const ExpenseDocumentSchema = z.object({
  SummaryFields: z.array(ExpenseFieldSchema).optional(),
  LineItemGroups: z
    .array(z.object({ LineItems: z.array(z.object({ LineItemExpenseFields: z.array(ExpenseFieldSchema).optional() })).optional() }))
    .optional(),
});

const TextractLineSchema = z.object({
  BlockType: z.literal("LINE"),
  Text: z.string().min(1),
  Page: z.number().int().positive().optional(),
  Geometry: z.object({ BoundingBox: TextractBoundingBoxSchema.optional() }).optional(),
});

type ExpenseDocument = z.infer<typeof ExpenseDocumentSchema>;

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function documentKey(pdf: PdfInput): string {
  return `documents/${documentHash(pdf)}.pdf`;
}

function documentHash(pdf: PdfInput): string {
  return sha256OfBytes(pdf.bytes);
}

function boundingBox(block: Block): BoundingBox {
  const box = block.Geometry?.BoundingBox;
  return { x: box?.Left ?? 0, y: box?.Top ?? 0, width: box?.Width ?? 0, height: box?.Height ?? 0 };
}

function toPdfText(blocks: Block[]): PdfText {
  const lines = blocks.flatMap((block) => {
    if (block.BlockType !== "LINE") return [];
    const checked = TextractLineSchema.safeParse(block);
    if (!checked.success) throw new Error("Textract returned an invalid text line.");
    const line = checked.data;
    return [{
      page: line.Page ?? 1,
      item: {
        id: 0,
        text: line.Text,
        page: line.Page ?? 1,
        box: boundingBox(block),
      } satisfies PdfTextItem,
    }];
  });
  lines.sort((a, b) => a.page - b.page || a.item.box.y - b.item.box.y || a.item.box.x - b.item.box.x);

  const items = lines.map((line, id) => ({ ...line.item, id }));
  const pdfLines = lines.map((line, index) => ({ page: line.page, y: line.item.box.y, items: [items[index]] }));
  return {
    pageCount: lines.reduce((count, line) => Math.max(count, line.page), 0),
    items,
    lines: pdfLines,
    fullText: pdfLines.map((line) => line.items.map((item) => item.text).join(" ")).join("\n"),
  };
}

function textFields(text: PdfText, type: DocumentType): ExtractedField[] {
  const template = findTemplate(text);
  if (!template || template.type !== type) return parseByLayout(text, type);
  const result = template.read(text);
  return toFields(type, result.header, result.rows);
}

function expenseField(key: string, field: ExpenseField): ExtractedField | null {
  const detection = field.ValueDetection;
  if (!detection?.Text) return null;
  const value = detection.Text.trim();
  if (!value) return null;
  const box = detection.Geometry?.BoundingBox;
  return {
    key,
    value,
    page: field.PageNumber ?? null,
    bbox: box ? { x: box.Left ?? 0, y: box.Top ?? 0, width: box.Width ?? 0, height: box.Height ?? 0 } : null,
    confidence: Math.max(0, Math.min(1, (detection.Confidence ?? 0) / 100)),
  };
}

function expenseType(field: ExpenseField): string {
  return (field.Type?.Text ?? "").replace(/[^a-z0-9]/gi, "").toUpperCase();
}

function mergeExpenseFields(type: DocumentType, baseline: ExtractedField[], document: ExpenseDocument): ExtractedField[] {
  const fields = new Map(baseline.map((field) => [field.key, field]));
  const summary = document.SummaryFields ?? [];
  for (const [expenseName, key] of Object.entries(SUMMARY_FIELD_KEYS)) {
    const detected = summary.find((field) => expenseType(field) === expenseName && field.ValueDetection?.Text);
    if (detected) {
      const field = expenseField(key, detected);
      if (field) fields.set(key, field);
    }
  }
  const total =
    summary.find((field) => expenseType(field) === "TOTAL" && field.ValueDetection?.Text) ??
    summary.find((field) => expenseType(field) === "AMOUNTDUE" && field.ValueDetection?.Text);
  if (total) {
    const field = expenseField("totalAmount", total);
    if (field) fields.set("totalAmount", field);
  }

  const rowGroups = document.LineItemGroups ?? [];
  let rowIndex = 0;
  for (const group of rowGroups) {
    for (const row of group.LineItems ?? []) {
      const mapped = new Map<string, ExpenseField>();
      for (const candidate of row.LineItemExpenseFields ?? []) {
        const key = LINE_FIELD_KEYS[expenseType(candidate)];
        if (key && candidate.ValueDetection?.Text && !mapped.has(key)) mapped.set(key, candidate);
      }
      if (mapped.size === 0) continue;
      for (const spec of DOCUMENT_SPECS[type].lineFields) {
        const candidate = mapped.get(spec.key);
        const field = candidate ? expenseField(lineKey(rowIndex, spec.key), candidate) : null;
        if (field) fields.set(field.key, field);
        else if (!fields.has(lineKey(rowIndex, spec.key))) {
          fields.set(lineKey(rowIndex, spec.key), { key: lineKey(rowIndex, spec.key), value: null, page: null, bbox: null, confidence: 0 });
        }
      }
      rowIndex++;
    }
  }
  return [...fields.values()];
}

export class TextractExtractor implements DocumentExtractor {
  readonly name = "Amazon Textract (document text; AnalyzeExpense for vendor invoices)";
  private readonly client: TextractSender;
  private readonly wait: Wait;
  private readonly textCache = new WeakMap<Uint8Array, Promise<PdfText>>();
  private readonly expenseCache = new WeakMap<Uint8Array, Promise<ExpenseDocument>>();

  constructor(
    private readonly bucket: string,
    region: string,
    client?: TextractSender,
    waitForPoll: Wait = wait,
  ) {
    this.client = client ?? new TextractClient({ region });
    this.wait = waitForPoll;
  }

  async classify(pdf: PdfInput): Promise<Classification> {
    return classifyText(await this.read(pdf));
  }

  async extract(pdf: PdfInput, type: DocumentType): Promise<ExtractionResult> {
    const text = await this.read(pdf);
    const baseline = textFields(text, type);
    if (type !== "vendor_invoice") return { type, fields: baseline };
    const expense = await this.readExpense(pdf);
    return { type, fields: mergeExpenseFields(type, baseline, expense) };
  }

  private read(pdf: PdfInput): Promise<PdfText> {
    let result = this.textCache.get(pdf.bytes);
    if (!result) {
      result = this.detectText(pdf);
      this.textCache.set(pdf.bytes, result);
    }
    return result;
  }

  private readExpense(pdf: PdfInput): Promise<ExpenseDocument> {
    let result = this.expenseCache.get(pdf.bytes);
    if (!result) {
      result = this.analyzeExpense(pdf);
      this.expenseCache.set(pdf.bytes, result);
    }
    return result;
  }

  private async detectText(pdf: PdfInput): Promise<PdfText> {
    const started = await this.client.send(
      new StartDocumentTextDetectionCommand({
        ClientRequestToken: documentHash(pdf),
        DocumentLocation: { S3Object: { Bucket: this.bucket, Name: documentKey(pdf) } },
      }),
    );
    if (!started.JobId) throw new Error("Textract did not return a job id for document text detection.");

    let response = await this.getTextPage(started.JobId);
    const blocks = [...(response.Blocks ?? [])];
    while (response.NextToken) {
      response = await this.client.send(new GetDocumentTextDetectionCommand({ JobId: started.JobId, NextToken: response.NextToken }));
      blocks.push(...(response.Blocks ?? []));
    }
    return toPdfText(blocks);
  }

  private async getTextPage(jobId: string) {
    let response = await this.client.send(new GetDocumentTextDetectionCommand({ JobId: jobId }));
    for (let attempt = 0; response.JobStatus === "IN_PROGRESS"; attempt++) {
      if (attempt >= MAX_POLL_ATTEMPTS) throw new Error(`Textract text detection job ${jobId} did not finish in time.`);
      await this.wait(POLL_DELAY_MS);
      response = await this.client.send(new GetDocumentTextDetectionCommand({ JobId: jobId }));
    }
    if (response.JobStatus !== "SUCCEEDED" && response.JobStatus !== "PARTIAL_SUCCESS") {
      throw new Error(`Textract text detection failed: ${response.StatusMessage ?? response.JobStatus ?? "unknown job status"}.`);
    }
    return response;
  }

  private async analyzeExpense(pdf: PdfInput): Promise<ExpenseDocument> {
    const started = await this.client.send(
      new StartExpenseAnalysisCommand({
        ClientRequestToken: documentHash(pdf),
        DocumentLocation: { S3Object: { Bucket: this.bucket, Name: documentKey(pdf) } },
      }),
    );
    if (!started.JobId) throw new Error("Textract did not return a job id for invoice analysis.");

    let response = await this.getExpensePage(started.JobId);
    const documents = [...(response.ExpenseDocuments ?? [])];
    while (response.NextToken) {
      response = await this.client.send(new GetExpenseAnalysisCommand({ JobId: started.JobId, NextToken: response.NextToken }));
      documents.push(...(response.ExpenseDocuments ?? []));
    }
    if (documents.length !== 1) {
      throw new Error(`Textract returned ${documents.length} invoice documents; expected one invoice per PDF.`);
    }
    const checked = ExpenseDocumentSchema.safeParse(documents[0]);
    if (!checked.success) throw new Error("Textract returned an invalid invoice analysis response.");
    return checked.data;
  }

  private async getExpensePage(jobId: string) {
    let response = await this.client.send(new GetExpenseAnalysisCommand({ JobId: jobId }));
    for (let attempt = 0; response.JobStatus === "IN_PROGRESS"; attempt++) {
      if (attempt >= MAX_POLL_ATTEMPTS) throw new Error(`Textract invoice analysis job ${jobId} did not finish in time.`);
      await this.wait(POLL_DELAY_MS);
      response = await this.client.send(new GetExpenseAnalysisCommand({ JobId: jobId }));
    }
    if (response.JobStatus !== "SUCCEEDED" && response.JobStatus !== "PARTIAL_SUCCESS") {
      throw new Error(`Textract invoice analysis failed: ${response.StatusMessage ?? response.JobStatus ?? "unknown job status"}.`);
    }
    return response;
  }
}
