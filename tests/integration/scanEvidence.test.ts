import { describe, expect, it } from "vitest";
import { DefaultExtractor } from "@/adapters/extractor/default";
import { groundedFields, paymentSpans } from "@/adapters/extractor/paymentAi";
import type { PdfText } from "@/adapters/extractor/pdfText";

function page(...rows: string[][]): PdfText {
  let id = 0;
  const lines = rows.map((words, index) => {
    const y = 0.14 + index / 20;
    const items = words.map((text, col) => ({
      id: id++, page: 1, text, box: { x: col / 10, y, width: 0.08, height: 0.03 },
    }));
    return { page: 1, y, items };
  });
  return { pageCount: 1, scanPages: [1], lines, items: lines.flatMap(l => l.items),
    fullText: rows.map(row => row.join(" ")).join("\n") };
}

const pdf = { bytes: new Uint8Array(), fileName: "unlabelled.pdf" };
const invoice = [
  ["TAX", "INVOICE", "SI-123456"], ["Customer", "PO#"],
  ["10", "PART123", "Unit", "12.40", "124.00"],
  ["INVOICE", "TOTAL", "SGD", "173.45", "Invoice", "Total", "USD", "124.00"],
  ["Print", "Date", "12-12-2026"],
];

describe("scanned covers", () => {
  it("keeps exact invoice evidence and the billing total, never the print date or tax equivalent", async () => {
    const text = page(...invoice);
    const reader = new DefaultExtractor(async () => text);
    expect(await reader.classify(pdf)).toMatchObject({ type: "vendor_invoice", confidence: 0.7 });
    const { fields } = await reader.extract(pdf, "vendor_invoice");
    expect(Object.fromEntries(fields.map(f => [f.key, f.value]))).toMatchObject({
      invoiceNumber: "SI-123456", currency: "USD", totalAmount: "124.00", invoiceDate: null, poNumber: null,
      "lines[0].partNo": "PART123", "lines[0].quantity": "10", "lines[0].unitPrice": "12.40", "lines[0].lineTotal": "124.00",
    });
    expect(fields.filter(f => f.value).every(f => f.page === 1 && f.bbox && f.confidence <= 0.7)).toBe(true);
    expect(fields.find(f => f.key === "totalAmount")?.bbox).toEqual(text.lines[3].items[7].box);
  });

  it("skips ambiguous totals, uncertain rows and evidence from attachments", async () => {
    const text = page(...invoice, ["Invoice", "Total", "USD", "125.00"], ["1O", "PART123", "Unit", "12.40", "124.00"]);
    const reader = new DefaultExtractor(async () => text);
    const { fields } = await reader.extract(pdf, "vendor_invoice");
    expect(fields.find(f => f.key === "totalAmount")?.value).toBeNull();
    expect(fields.some(f => f.key.startsWith("lines[1]"))).toBe(false);
    const attachment = page(...invoice);
    for (const line of attachment.lines) {
      line.page = 2;
      for (const item of line.items) item.page = 2;
    }
    expect((await new DefaultExtractor(async () => attachment).classify(pdf)).type).toBe("unknown");
  });

  it("uses the ship-to party and title together and does not invent a PO number", async () => {
    const order = page(["PURCHASE", "ORDER"], ["To:", "Ship", "To", ":"], ["Supplier", "Spectra", "Innovations"],
      ["Order", "Total", "USD", "124.00"]);
    const reader = new DefaultExtractor(async () => order);
    expect((await reader.classify(pdf)).type).toBe("vendor_po");
    const { fields } = await reader.extract(pdf, "vendor_po");
    expect(fields.find(f => f.key === "poNumber")?.value).toBeNull();
    expect(fields.find(f => f.key === "totalAmount")?.value).toBe("124.00");
    const other = page(["PURCHASE ORDER"], ["Ship To: Another buyer"], ["Order Total"]);
    expect((await new DefaultExtractor(async () => other).classify(pdf)).type).toBe("unknown");
  });

  it("reads a shipping invoice even when the title starts below the letterhead", async () => {
    const text = page(["INVOICE", "NO.", ":", "12345678"], ["DATE:", "01/2/2026"], ["SHIPMENT", "PAYMENT:"]);
    const reader = new DefaultExtractor(async () => text);
    expect((await reader.classify(pdf)).type).toBe("vendor_invoice");
    const { fields } = await reader.extract(pdf, "vendor_invoice");
    expect(fields.find(f => f.key === "invoiceNumber")?.value).toBe("12345678");
    expect(fields.find(f => f.key === "invoiceDate")?.value).toBe("01/2/2026");
  });
});

describe("bank advice evidence", () => {
  it("selects only the credited tokens and ties each to its original box", () => {
    const text = page(["Bank Reference:", "PI-123456"], ["Fees:", "13.12"], ["Proceed Received: USD 145.00"],
      ["1,205.02", "المبلغ بعملة المستفيد"], ["Beneficiary Amount", "المستفي", "مبلغ"], ["245.65"]);
    const spans = paymentSpans(text);
    expect(spans.map(s => s.value)).toEqual(["USD", "145.00", "1,205.02", "245.65"]);
    const answer = JSON.stringify({ amount: { id: 2, value: "1,205.02" }, currency: null, reference: null });
    expect(groundedFields(text, answer)[0].bbox).toEqual(text.lines[3].items[0].box);
  });

  it("never carries a label over a page break or treats blocked amounts as candidates", () => {
    const text = page(["Proceed Received: USD 120.00", "fee"], ["500.00", "المبلغ بعملة المستفيد", "account"],
      ["Beneficiary Amount", "fee"], ["3.00"], ["Beneficiary Amount"], ["15.00"]);
    text.lines[5].page = 2;
    expect(paymentSpans(text)).toEqual([]);
  });
});

it("accepts only unambiguous values beside the vendor order labels on a long scanned cover", async () => {
  const text = page(["Purchase", "Order", "No."], ["Vendor", "No."], ["Ship", "To"], ["Order", "Total"]);
  text.coverOnly = true;
  text.pageCount = 10;
  function add(textValue: string, row: number, pageNo = 1) {
    text.items.push({ id: text.items.length, text: textValue, page: pageNo, box: { x: 0.6, y: text.lines[row].y, width: 0.1, height: 0.02 } });
  }
  text.items.unshift({ id: 100, page: 1, text: "Spectra", box: { x: 0.1, y: 0.05, width: 0.1, height: 0.03 } });
  add("PO-123456", 0);
  add("USD", 3);
  add("12.20", 3);
  add("33.30", 3, 2);
  const reader = new DefaultExtractor(async () => text);
  expect(await reader.classify(pdf)).toMatchObject({ type: "vendor_po", confidence: 0.7 });
  const read = async () => Object.fromEntries((await reader.extract(pdf, "vendor_po")).fields.map(f => [f.key, f.value]));
  expect(await read()).toMatchObject({ poNumber: "PO-123456", currency: "USD", totalAmount: "12.20" });
  add("22.20", 3);
  expect((await read()).totalAmount).toBeNull();
});
