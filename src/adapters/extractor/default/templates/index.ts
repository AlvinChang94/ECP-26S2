// What: the list of known real-world document layouts. The default extractor tries these before its generic label rules.
// Who calls it: src/adapters/extractor/default/index.ts (classify and extract).
// To extend: write a template file for the new layout, add it to TEMPLATES, add a golden case for a real sample (docs/DEVELOPER_GUIDE.md recipe 3.10).
import type { PdfText } from "../../pdfText";
import { customerPoWithSupplierBlock } from "./customerPo";
import { plain, type LayoutTemplate } from "./helpers";
import { purchasePacket, scannedPurchaseOrder, scannedShippingInvoice, scannedTaxInvoice } from "./scans";
import { arabicTransferStatement, hsbcDocumentaryCreditAdvice, transferSummary } from "./payments";
import { spectraCommercialInvoice, spectraPackingList, spectraProformaInvoice } from "./spectraNavision";
import { cargoClearancePermit, houseAirWaybill } from "./transport";
import { vendorTaxInvoice } from "./vendorInvoice";

/** Most specific first. All markers must be present in the same document. */
export const TEMPLATES: LayoutTemplate[] = [
  spectraProformaInvoice,
  spectraCommercialInvoice,
  spectraPackingList,
  customerPoWithSupplierBlock,
  houseAirWaybill,
  cargoClearancePermit,
  arabicTransferStatement,
  transferSummary,
  hsbcDocumentaryCreditAdvice,
  vendorTaxInvoice,
  scannedTaxInvoice,
  scannedPurchaseOrder,
  scannedShippingInvoice,
];

export function findTemplate(text: PdfText): LayoutTemplate | null {
  if (text.items.length === 0) return null;
  const document = plain(text.fullText);
  const cover = text.scanPages?.includes(1)
    ? plain(text.items.filter(item => item.page === 1).map(item => item.text).join(" ")) : "";
  if (text.coverOnly) {
    // A vendor-number label alone also occurs on orders addressed to us.
    const issuer = text.items.some(item => item.page === 1 && item.box.y < 0.1 && item.box.x < 0.4 && /^spectra$/i.test(item.text));
    return issuer && purchasePacket.markers.every(pattern => pattern.test(cover)) ? purchasePacket : null;
  }
  return TEMPLATES.find(({ markers, scannedCover }) =>
    markers.every(pattern => pattern.test(scannedCover ? cover : document))) ?? null;
}
