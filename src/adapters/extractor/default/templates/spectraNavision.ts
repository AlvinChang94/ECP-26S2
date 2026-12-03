// What: reads the documents Spectra prints from Navision: the proforma invoice (an SO), the commercial invoice (an SI) and the packing list.
// Who calls it: templates/index.ts, through the default extractor. Learnt from Spectra's sample documents (October 2026).
// To extend: if Navision's print layout changes, adjust the patterns here and run `npm run test:golden:spectra`.
import type { PdfLine, PdfText, PdfTextItem } from "../../pdfText";
import { allText, findLine, type Found, found, type LayoutTemplate, matchItem, partNumberOf, plain, valueAfter, valueBelow, valueOnNextLine } from "./helpers";

const SO_NUMBER = /^SO-\d{6,}$/;
const QUANTITY = /^\d[\d,]*(\.\d*)?$/;
const MONEY = /^\d[\d,]*(\.\d+)?$/;

/**
 * The line under "Invoice Date | Order Date | SO # | Customer PO # | Resale #": two dates, the SO number,
 * then (if the customer gave one) the customer's PO number in the "Customer PO #" column.
 */
function orderReferences(text: PdfText): { firstDate: Found | null; soNumber: Found | null; customerPo: Found | null } {
  const line = text.lines.find((candidate) => /^\d/.test(plain(candidate.items[0]?.text ?? "")) && candidate.items.some((item) => SO_NUMBER.test(plain(item.text))));
  if (!line) return { firstDate: null, soNumber: null, customerPo: null };
  const soIndex = line.items.findIndex((item) => SO_NUMBER.test(plain(item.text)));
  const header = findLine(text, /^Customer PO ?#$/);
  const columnX = header ? header.line.items[header.index].box.x : 0.6;
  // Only an item in the "Customer PO #" column counts; the "Resale #" column further right is something else.
  const afterSo = line.items.slice(soIndex + 1).find((item) => Math.abs(item.box.x - columnX) < 0.1);
  return { firstDate: found(line.items[0]), soNumber: found(line.items[soIndex]), customerPo: found(afterSo) };
}

/** "Amount USD" in the table header gives the currency of the amounts. */
function tableCurrency(text: PdfText): Found | null {
  return matchItem(text, /^Amount (USD|SGD|EUR)$/);
}

/** The last amount on the "Invoice Total" line (the right-hand, USD column). */
function invoiceTotal(text: PdfText): Found | null {
  const at = findLine(text, /^Invoice Total$/);
  return at ? found(at.line.items[at.line.items.length - 1]) : null;
}

function firstItemNear(line: PdfLine | undefined, x: number): PdfTextItem | undefined {
  return line?.items.find((item) => Math.abs(item.box.x - x) < 0.06);
}

/**
 * The item lines of a proforma or commercial invoice:
 *   PI: "100 | 100 | ITEM-001 | CRD : | Unit | 200 | 20,000.00"
 *   SI: "300.00 | 300. | ITEM-002 | Unit | 100.00 | 30,000.00"
 * The quantity is the first column (PI: ordered) or the second (SI: shipped). The line below may repeat the item as a description.
 */
function itemRows(text: PdfText, quantityColumn: 0 | 1): Record<string, Found | null>[] {
  const header = findLine(text, /^Item Description$/);
  if (!header) return [];
  const rows: Record<string, Found | null>[] = [];
  for (let index = header.lineIndex + 1; index < text.lines.length; index++) {
    const line = text.lines[index];
    if (line.items.some((item) => /^(Total|GST @|INVOICE TOTAL)/.test(plain(item.text)))) break;
    const items = line.items;
    const last = items[items.length - 1];
    if (items.length < 4 || !QUANTITY.test(plain(items[0].text)) || !MONEY.test(plain(last.text))) continue;
    const partItem = items[2];
    const below = firstItemNear(text.lines[index + 1], partItem.box.x);
    rows.push({
      quantity: found(items[quantityColumn]),
      partNo: partNumberOf(found(partItem)),
      description: below && !QUANTITY.test(plain(below.text)) ? found(below) : null,
      unitPrice: found(items[items.length - 2]),
      lineTotal: found(last),
    });
  }
  return rows;
}

export const spectraProformaInvoice: LayoutTemplate = {
  name: "Spectra's Navision proforma invoice (sales order)",
  type: "proforma_invoice",
  matches: (text) => /PROFORMA INVOICE/.test(allText(text)) && /Sales Order No\./.test(allText(text)),
  read(text) {
    const references = orderReferences(text);
    return {
      header: {
        piNumber: valueAfter(text, /^Sales Order No\.?/),
        piDate: references.firstDate,
        customerName: valueOnNextLine(text, /^Bill To\s*:?$/),
        poNumber: references.customerPo,
        currency: tableCurrency(text),
        totalAmount: invoiceTotal(text),
      },
      rows: itemRows(text, 0),
    };
  },
};

export const spectraCommercialInvoice: LayoutTemplate = {
  name: "Spectra's Navision commercial invoice",
  type: "vendor_invoice",
  matches: (text) => /COMMERCIAL INVOICE/.test(allText(text)) && /SI-\d{6,}/.test(allText(text)),
  read(text) {
    const references = orderReferences(text);
    return {
      header: {
        invoiceNumber: valueAfter(text, /^Invoice No\.?/),
        invoiceDate: references.firstDate,
        // Spectra issues this invoice; its name is in the letterhead picture, not in the text.
        vendorName: null,
        // The customer's PO number links the invoice to the order (story 5). "EMAIL" or "BY EMAIL" means there was none.
        poNumber: references.customerPo,
        salesOrderNo: references.soNumber,
        currency: tableCurrency(text),
        totalAmount: invoiceTotal(text),
      },
      rows: itemRows(text, 1),
    };
  },
};

export const spectraPackingList: LayoutTemplate = {
  name: "Spectra's Navision packing list",
  type: "packing_list",
  matches: (text) => /PACKING LIST/.test(allText(text)) && /SI-\d{6,}/.test(allText(text)) && /Ship Via/.test(allText(text)),
  read(text) {
    // Rows: "300 | ITEM-002 TRAY" or "20. | ITEM-003" with "Model No ITEM-003" on the next line:
    // the current-shipment quantity, then the item number (and any words after it).
    const header = findLine(text, /^Shipment$/);
    const rows: Record<string, Found | null>[] = [];
    if (header) {
      for (let index = header.lineIndex + 1; index < text.lines.length; index++) {
        const items = text.lines[index].items;
        if (items.some((item) => /^TOTAL:/i.test(plain(item.text)))) break;
        const quantityAt = items.findIndex((item) => /^\d[\d,]*\.?0*$/.test(plain(item.text)));
        const part = quantityAt === -1 ? undefined : items[quantityAt + 1];
        if (!part) continue;
        const [, ...rest] = plain(part.text).split(" ");
        const below = firstItemNear(text.lines[index + 1], part.box.x);
        // The line below describes the item, unless it is another row or the country of origin ("COO: VIETNAM").
        const describedBelow =
          below && !/^COO:/i.test(plain(below.text)) && !text.lines[index + 1].items.some((item) => /^\d[\d,]*\.?0*$/.test(plain(item.text)));
        rows.push({
          quantity: found(items[quantityAt]),
          partNo: partNumberOf(found(part)),
          description: rest.length > 0 ? found(part, rest.join(" ")) : describedBelow ? found(below) : null,
          cartons: null,
        });
      }
    }
    return {
      header: {
        packingListNumber: valueBelow(text, /^Invoice No\.?$/),
        packingDate: valueBelow(text, /^Invoice Date$/),
        shipperName: null,
        consigneeName: valueOnNextLine(text, /^Bill To$/),
        poNumber: valueBelow(text, /^PO#$/),
        salesOrderNo: valueBelow(text, /^SO #$/),
      },
      rows,
    };
  },
};
