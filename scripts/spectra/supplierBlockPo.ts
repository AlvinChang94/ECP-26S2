// What: draws a customer PO in the layout of the real customer PO in Spectra's samples (SUPPLIER / SHIP TO blocks, "Part #:" under each line).
// Who calls it: scripts/spectra/build-pack.ts, to make the demo's error variants (a wrong price, a mistyped part number, ...). Every page says FABRICATED.
// To extend: the values come from the private spec file data/spectra/fabricated/po-variants.json; this file holds no client data.
import { PdfWriter } from "../../src/adapters/pdf/pdfWriter";
import { displayMoney, formatMoney, toMoney } from "../../src/domain/money";

export type SupplierBlockPoSpec = {
  file: string;
  /** Why this variant exists, for the provenance register. */
  purpose: string;
  customerName: string;
  customerAddressLines: string[];
  /** The SUPPLIER block: the supplier's name and first address line, from the private spec. */
  supplierLines: string[];
  poNumber: string;
  poDate: string;
  paymentTerms: string;
  lines: { description: string; partNo: string; quantity: number; unitCost: string }[];
};

const WIDTH = 595.28;
const HEIGHT = 841.89;
/** Positions as fractions of the page, measured from the real document so the layout template reads the variants too. */
const at = (x: number, y: number): [number, number] => [x * WIDTH, y * HEIGHT];

export const FABRICATED_FOOTER = "FABRICATED FOR THE OrderFlow DEMO: a copy of a real PO layout with changed values. Not a real document.";

export async function renderSupplierBlockPo(spec: SupplierBlockPoSpec): Promise<Uint8Array> {
  const pdf = await PdfWriter.create({ title: `Purchase order ${spec.poNumber} (fabricated)`, footer: FABRICATED_FOOTER });
  const put = (x: number, y: number, value: string, bold = false) => pdf.text(...at(x, y), value, { size: 9, bold });

  put(0.166, 0.03, spec.customerName, true);
  put(0.166, 0.056, spec.customerAddressLines.join(", "));
  put(0.417, 0.1, "PURCHASE ORDER", true);
  put(0.081, 0.135, "Supplier Code");
  put(0.253, 0.135, ": DEMO");
  put(0.522, 0.135, "Purchase Order No.");
  put(0.717, 0.135, `: ${spec.poNumber}`);
  put(0.522, 0.152, "Purchase Order Date");
  put(0.717, 0.152, `: ${spec.poDate}`);
  put(0.081, 0.186, "Payment Terms");
  put(0.253, 0.186, `: ${spec.paymentTerms}`);
  put(0.081, 0.225, "SUPPLIER", true);
  put(0.522, 0.225, "SHIP TO", true);
  spec.supplierLines.slice(0, 2).forEach((line, index) => put(0.081, 0.242 + index * 0.015, line));
  put(0.522, 0.242, spec.customerName);
  spec.customerAddressLines.slice(0, 4).forEach((line, index) => put(0.522, 0.257 + index * 0.0145, line));

  put(0.082, 0.366, "Sr No.", true);
  put(0.144, 0.366, "Item Description", true);
  put(0.596, 0.366, "Quantity", true);
  put(0.675, 0.366, "UOM", true);
  put(0.756, 0.366, "Unit Cost", true);
  put(0.862, 0.366, "Amount (USD)", true);
  let y = 0.398;
  let total = toMoney("0");
  spec.lines.forEach((line, index) => {
    const amount = toMoney(line.unitCost).times(line.quantity);
    total = total.plus(amount);
    put(0.1, y, String(index + 1));
    put(0.144, y, line.description);
    put(0.633, y, String(line.quantity));
    put(0.67, y, "PCS");
    put(0.777, y, displayMoney(formatMoney(toMoney(line.unitCost))));
    put(0.902, y, displayMoney(formatMoney(amount)));
    put(0.144, y + 0.015, `Part #: ${line.partNo}`);
    y += 0.045;
  });
  put(0.682, y + 0.02, "Total USD Excl. GST");
  put(0.897, y + 0.02, displayMoney(formatMoney(total)));
  return pdf.save();
}
