// What: reads a vendor's tax invoice whose item table has a "Customer P/O No." column (Spectra's PO number on the vendor's invoice).
// Who calls it: templates/index.ts, through the default extractor (story 5, incoming goods). Learnt from a vendor invoice in Spectra's samples.
// To extend: another vendor's layout gets its own template file.
import type { PdfText } from "../../pdfText";
import { allText, findLine, type Found, found, type LayoutTemplate, matchItem, plain, valueAfter, withoutAsterisks } from "./helpers";

function itemRows(text: PdfText): Record<string, Found | null>[] {
  const header = findLine(text, /^Customer P\/O No\.$/);
  if (!header) return [];
  const rows: Record<string, Found | null>[] = [];
  for (let index = header.lineIndex + 1; index < text.lines.length; index++) {
    const items = text.lines[index].items;
    if (items.some((item) => /^(Total Quantity|Sub Total)/.test(plain(item.text)))) break;
    // "1 | PO-000001 | MEMORY CARD | 500 | 10.0000 | *****5,000.00", then the vendor's part name on the next line.
    if (items.length < 6 || !/^\d+$/.test(plain(items[0].text))) continue;
    const partItem = text.lines[index + 1]?.items.find((item) => Math.abs(item.box.x - items[2].box.x) < 0.03);
    rows.push({
      poNumber: found(items[1]),
      partNo: partItem ? found(partItem, plain(partItem.text).split(" ")[0]) : null,
      description: found(items[2]),
      quantity: found(items[3]),
      unitPrice: found(items[4]),
      lineTotal: withoutAsterisks(found(items[items.length - 1])),
    });
  }
  return rows;
}

export const vendorTaxInvoice: LayoutTemplate = {
  name: "vendor tax invoice with a Customer P/O No. column",
  type: "vendor_invoice",
  matches: (text) => /TAX INVOICE/.test(allText(text)) && /Customer P\/O No\./.test(allText(text)),
  read(text) {
    const rows = itemRows(text);
    const titleLine = findLine(text, /^TAX INVOICE$/);
    const amountDue = findLine(text, /^Amount Due$/);
    return {
      header: {
        invoiceNumber: valueAfter(text, /^Invoice No\.?:?$/),
        invoiceDate: matchItem(text, /^Date:\s*(\S+)$/),
        vendorName: titleLine ? found(text.lines[titleLine.lineIndex + 1]?.items[0]) : null,
        poNumber: rows[0]?.poNumber ?? null,
        currency: matchItem(text, /^(USD|SGD|EUR)$/),
        // The last column of "Amount Due" is the invoice currency; the other one is the SGD equivalent for GST.
        totalAmount: amountDue ? withoutAsterisks(found(amountDue.line.items[amountDue.line.items.length - 1])) : null,
      },
      // The row's poNumber was only used for the header above; toFields() ignores keys that are not line fields of an invoice.
      rows,
    };
  },
};
