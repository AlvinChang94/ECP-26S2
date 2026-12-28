import type { PdfText, PdfTextItem } from "../../pdfText";
import { found, type LayoutTemplate } from "./helpers";

// Scanned packets may contain unrelated attachments. Use only the first
// page, retain exact OCR tokens and leave doubtful identifiers for review.
function coverLines(text: PdfText) {
  return text.lines.filter(line => line.page === 1);
}

const amount = /^(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2,4}$/;
const currency = /^(USD|SGD|EUR)$/;

function printedTotal(text: PdfText, label: string) {
  const matches: { currency: PdfTextItem; value: PdfTextItem }[] = [];
  for (const { items } of coverLines(text)) {
    for (let i = 0; i + 3 < items.length; i++) {
      if (items[i].text === label && items[i + 1].text === "Total" &&
          currency.test(items[i + 2].text) && amount.test(items[i + 3].text)) {
        matches.push({ currency: items[i + 2], value: items[i + 3] });
      }
    }
  }
  if (matches.length !== 1) return { currency: null, totalAmount: null };
  return { currency: found(matches[0].currency), totalAmount: found(matches[0].value) };
}

export const scannedTaxInvoice: LayoutTemplate = {
  name: "scanned tax invoice with a Customer PO column",
  type: "vendor_invoice",
  scannedCover: true,
  markers: [/\bTAX INVOICE\b/, /\bCustomer PO\s*#/, /\bInvoice Total\b/, /\bSI-\d{6,}\b/],
  read(text) {
    const lines = coverLines(text);
    const numbers = lines.filter(line => line.y < 0.3).flatMap(line => line.items).filter(item => /^SI-\d{6,}$/.test(item.text));
    const rows = [];
    for (const { items } of lines) {
      const unit = items.findIndex(item => item.text === "Unit");
      if (unit < 2 || unit + 2 >= items.length) continue;
      const quantity = items[unit - 2], part = items[unit - 1], price = items[unit + 1], total = items[unit + 2];
      if (!/^\d+$/.test(quantity.text) || !/^(?=.*\d)[A-Z0-9-]{6,}$/.test(part.text) ||
          !amount.test(price.text) || !amount.test(total.text)) continue;
      rows.push({ quantity: found(quantity), partNo: found(part), unitPrice: found(price), lineTotal: found(total) });
    }
    // The print date is not necessarily the invoice date.
    const invoiceNumber = numbers.length === 1 ? found(numbers[0]) : null;
    return { header: { invoiceNumber, ...printedTotal(text, "Invoice") }, rows };
  },
};

// Sparse OCR separates table cells into distinct lines. Require a single
// matching value on the same row to the right of each printed label.
function beside(text: PdfText, label: RegExp, pattern: RegExp) {
  const labels = coverLines(text).filter(line => label.test(line.items.map(item => item.text).join(" ")));
  if (labels.length !== 1) return null;
  const last = labels[0].items.at(-1)!;
  const values = text.items.filter(item => item.page === 1 && item.box.x > last.box.x &&
    Math.abs(item.box.y - last.box.y) < 0.007 && pattern.test(item.text));
  return values.length === 1 ? found(values[0]) : null;
}

export const purchasePacket: LayoutTemplate = {
  name: "scanned purchase order with a vendor number",
  type: "vendor_po",
  scannedCover: true,
  markers: [/\bPurchase Order No\./i, /\bVendor No\./i, /\bShip To\b/i, /\bOrder Total\b/i],
  read(text) {
    return { header: {
      poNumber: beside(text, /^Purchase Order No\.$/i, /^PO-\d{5,16}$/),
      currency: beside(text, /^Order Total$/i, currency),
      totalAmount: beside(text, /^Order Total$/i, amount),
    }, rows: [] };
  },
};

export const scannedPurchaseOrder: LayoutTemplate = {
  name: "scanned purchase order for delivery to Spectra",
  type: "vendor_po",
  scannedCover: true,
  markers: [/\bPURCHASE ORDER\b/, /\bTo\s*:\s*Ship To\s*:.{0,100}\bSpectra Innovations\b/i, /\bOrder Total\b/],
  read: text => ({ header: printedTotal(text, "Order"), rows: [] }),
};

export const scannedShippingInvoice: LayoutTemplate = {
  name: "scanned shipping invoice",
  type: "vendor_invoice",
  scannedCover: true,
  markers: [/\bINVOICE NO\.?\s*:\s*\d{5,}\b/, /\bDATE\s*:\s*\d{1,2}\/\d{1,2}\/\d{4}\b/, /\bSHIPMENT\b/, /\bPAYMENT\s*:/],
  read(text) {
    const lines = coverLines(text).filter(line => line.y < 0.3);
    const header = lines.find(line => line.items.some(item => item.text === "INVOICE"));
    const number = header?.items.at(-1);
    const invoiceNumber = number && /^\d{5,}$/.test(number.text) ? found(number) : null;
    const date = lines.find(line => line.items[0]?.text === "DATE:")?.items[1];
    const invoiceDate = date && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(date.text) ? found(date) : null;
    return { header: { invoiceNumber, invoiceDate }, rows: [] };
  },
};
