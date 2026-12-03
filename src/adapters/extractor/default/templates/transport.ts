// What: reads two shipping documents from Spectra's samples: a forwarder's house air waybill (HAWB) and Singapore Customs' cargo clearance permit.
// Who calls it: templates/index.ts, through the default extractor (story 5's required documents).
// To extend: a bill of lading or another forwarder's waybill gets its own template; keep the field keys of DOCUMENT_SPECS.
import type { PdfText } from "../../pdfText";
import { allText, findLine, type Found, found, type LayoutTemplate, plain, valueAfter, valueBelow } from "./helpers";

/** The first item in the left-hand column within a few lines below a label (waybill boxes put the value under the box title). */
function leftValueBelow(text: PdfText, label: RegExp, maxLinesDown = 6, maxX = 0.2): Found | null {
  const at = findLine(text, label);
  if (!at) return null;
  for (let step = 1; step <= maxLinesDown; step++) {
    const item = text.lines[at.lineIndex + step]?.items.find((candidate) => candidate.box.x < maxX);
    if (item) return found(item);
  }
  return null;
}

export const houseAirWaybill: LayoutTemplate = {
  name: "forwarder's house air waybill (HAWB)",
  type: "awb_bl",
  matches: (text) => /HAWB NO/.test(allText(text)) && /AIR WAYBILL/.test(allText(text)),
  read(text) {
    const piecesHeader = findLine(text, /^Pieces$/);
    let pieces: Found | null = null;
    if (piecesHeader) {
      for (let step = 1; step <= 12 && !pieces; step++) {
        const item = text.lines[piecesHeader.lineIndex + step]?.items[0];
        if (item && item.box.x < 0.07 && /^\d+$/.test(plain(item.text))) pieces = found(item);
      }
    }
    return {
      header: {
        documentNumber: valueAfter(text, /^HAWB NO\s*:?/),
        shipperName: leftValueBelow(text, /^Shipper Name and Address$/),
        consigneeName: leftValueBelow(text, /^Consignee's Name and Address$/),
        origin: leftValueBelow(text, /^Airport of Departure/),
        destination: leftValueBelow(text, /^Airport Destination$/),
        pieces,
        // The forwarder's own reference. It does not name Spectra's order, so a person links the waybill to its shipment.
        reference: valueBelow(text, /^Reference Number$/),
      },
      rows: [],
    };
  },
};

export const cargoClearancePermit: LayoutTemplate = {
  name: "Singapore Customs cargo clearance permit",
  type: "import_permit",
  matches: (text) => /CARGO CLEARANCE PERMIT/.test(allText(text)) && /PERMIT NO/.test(allText(text)),
  read(text) {
    // "VALIDITY PERIOD | : | 06/10/2026 | -" and the end date on the next line, in the same column.
    const validity = findLine(text, /^VALIDITY PERIOD$/);
    const start = validity?.line.items.find((item) => /^\d{2}\/\d{2}\/\d{4}$/.test(plain(item.text)));
    const end = start && validity ? text.lines[validity.lineIndex + 1]?.items.find((item) => Math.abs(item.box.x - start.box.x) < 0.03) : undefined;
    // On an export permit the waybill number sits under "OUT HAWB/HUCR/HBL" on a later page.
    const outHawb = findLine(text, /^OUT HAWB/);
    let waybill: Found | null = null;
    if (outHawb) {
      const x = outHawb.line.items[outHawb.index].box.x;
      for (let step = 1; step <= 10 && !waybill; step++) {
        const item = text.lines[outHawb.lineIndex + step]?.items.find((candidate) => Math.abs(candidate.box.x - x) < 0.03);
        // A waybill number has letters and digits ("ABC1234567"); a lot number of digits only is something else.
        if (item && /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{6,}$/.test(plain(item.text))) waybill = found(item);
      }
    }
    return {
      header: {
        permitNumber: valueAfter(text, /^PERMIT NO\s*:?/),
        // Empty on an export permit (Spectra is the exporter); filled in on an import permit.
        importerName: valueBelow(text, /^IMPORTER:$/),
        issueDate: found(start),
        validUntil: found(end),
        reference: waybill,
      },
      rows: [],
    };
  },
};
