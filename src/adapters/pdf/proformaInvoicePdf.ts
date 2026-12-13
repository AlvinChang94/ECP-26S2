// What: draws a proforma invoice (PI) as a PDF from already-approved order data.
// Who calls it: the PI download route (story 2) and the sample-data generator (sample PI documents).
// To extend: change the layout here. Long values wrap within their column (PdfWriter.wrap); bank details live in Navision and are not printed.
import { displayMoney } from "@/domain/money";
import { PdfWriter } from "./pdfWriter";

export type ProformaInvoiceData = {
  piNumber: string;
  piDate: string; // as it should be printed, for example "2026-11-16"
  sellerName: string;
  customerName: string;
  poNumber: string;
  currency: string;
  paymentTerms: string;
  lines: { itemNo: string; description: string; quantity: number; unitPrice: string; lineTotal: string }[];
  totalAmount: string;
};

export async function renderProformaInvoice(data: ProformaInvoiceData, footer: string): Promise<Uint8Array> {
  const pdf = await PdfWriter.create({ title: `Proforma invoice ${data.piNumber}`, footer });
  pdf.text(pdf.left, 48, data.sellerName, { size: 14, bold: true });
  pdf.text(330, 48, "PROFORMA INVOICE", { size: 16, bold: true });

  // Two columns of "Label: value". A long value (a customer's full company name) wraps within its half and pushes the next row down.
  const rows: [string, string, string, string][] = [
    ["PI Number", data.piNumber, "PI Date", data.piDate],
    ["Customer", data.customerName, "PO Reference", data.poNumber],
    ["Currency", data.currency, "Payment terms", data.paymentTerms],
  ];
  let y = 100;
  for (const [leftLabel, leftValue, rightLabel, rightValue] of rows) {
    const leftLines = pdf.labelValue(pdf.left, y, leftLabel, leftValue, 110, 330 - pdf.left - 110 - 8);
    const rightLines = pdf.labelValue(330, y, rightLabel, rightValue, 110, pdf.right - 330 - 110);
    y += 16 + (Math.max(leftLines, rightLines) - 1) * 12;
  }

  // The part number column grows to fit the longest part number (Spectra's run to 21 characters); the description gives way.
  const widestPart = Math.max(0, ...data.lines.map((line) => pdf.widthOf(line.itemNo, 9)));
  const partWidth = Math.max(90, Math.ceil(widestPart) + 12);
  const bottom = pdf.table(
    y + 28,
    [
      { header: "Part No", width: partWidth },
      { header: "Description", width: 215 - (partWidth - 90) },
      { header: "Qty", width: 55 },
      { header: "Unit Price", width: 70 },
      { header: "Amount", width: 69 },
    ],
    data.lines.map((line) => [
      line.itemNo,
      line.description,
      String(line.quantity),
      displayMoney(line.unitPrice),
      displayMoney(line.lineTotal),
    ]),
  );
  pdf.labelValue(330, bottom + 6, "Total", displayMoney(data.totalAmount));
  return pdf.save();
}
