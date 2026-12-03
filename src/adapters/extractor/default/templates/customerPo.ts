// What: reads a customer's purchase order laid out with "SUPPLIER | SHIP TO" blocks and "Part #:" under each item line.
// Who calls it: templates/index.ts, through the default extractor. Learnt from a customer PO in Spectra's sample documents.
// To extend: another customer's PO layout gets its own template file; keep this one for this layout only.
import type { PdfText } from "../../pdfText";
import { allText, findLine, type Found, found, type LayoutTemplate, matchItem, plain, valueAfter, valueBelow } from "./helpers";

/** The ship-to address: the lines under the customer's name in the SHIP TO column, joined. */
function shipToAddress(text: PdfText): Found | null {
  const header = findLine(text, /^SHIP TO$/);
  if (!header) return null;
  const x = header.line.items[header.index].box.x;
  const parts: Found[] = [];
  // Line 1 under the header is the customer's name; the address follows.
  for (let step = 2; step <= 5; step++) {
    const item = text.lines[header.lineIndex + step]?.items.find((candidate) => Math.abs(candidate.box.x - x) < 0.03);
    const value = found(item);
    if (value) parts.push(value);
  }
  return parts.length === 0 ? null : { value: parts.map((part) => part.value).join(", "), item: parts[0].item };
}

function itemRows(text: PdfText): Record<string, Found | null>[] {
  const header = findLine(text, /^Item Description$/);
  if (!header) return [];
  const rows: Record<string, Found | null>[] = [];
  for (let index = header.lineIndex + 1; index < text.lines.length; index++) {
    const items = text.lines[index].items;
    if (items.some((item) => /^Total\b/.test(plain(item.text)))) break;
    // "1 | Example processor box | 100 | PCS | 200.00 | 20,000.00", then "Part #: ITEM-001" on the next line.
    if (items.length < 5 || !/^\d+$/.test(plain(items[0].text))) continue;
    const partLine = text.lines[index + 1]?.items.find((item) => /^Part\s*#\s*:/i.test(plain(item.text)));
    rows.push({
      partNo: partLine ? found(partLine, plain(partLine.text).replace(/^Part\s*#\s*:\s*/i, "")) : null,
      description: found(items[1]),
      quantity: found(items[2]),
      unitPrice: found(items[items.length - 2]),
      lineTotal: found(items[items.length - 1]),
    });
  }
  return rows;
}

export const customerPoWithSupplierBlock: LayoutTemplate = {
  name: "customer purchase order (SUPPLIER and SHIP TO blocks, Part # under each line)",
  type: "customer_po",
  matches: (text) => {
    const all = allText(text);
    return /PURCHASE ORDER/.test(all) && /Purchase Order No\./.test(all) && /SUPPLIER/.test(all) && /Spectra Innovations/i.test(all);
  },
  read(text) {
    return {
      header: {
        poNumber: valueAfter(text, /^Purchase Order No\.?/),
        // The amendment marking: this layout prints none (a revision shows only in the file name, for example "R2").
        poKind: null,
        orderDate: valueAfter(text, /^Purchase Order Date/),
        customerName: valueBelow(text, /^SHIP TO$/),
        customerAddress: shipToAddress(text),
        currency: matchItem(text, /^Amount \((USD|SGD|EUR)\)$/),
        paymentTerms: valueAfter(text, /^Payment Terms$/),
        partialShipment: null,
        totalAmount: valueAfter(text, /^Total USD Excl\. GST$/),
      },
      rows: itemRows(text),
    };
  },
};
