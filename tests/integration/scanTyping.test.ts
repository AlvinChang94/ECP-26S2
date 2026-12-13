// What: integration tests for the manual fallback: a PDF nothing can read (a scan) is typed in by a person, and the typed values
//       are audited and used for routing exactly like read values (a shipment by PO number, an order from a customer PO).
// Who calls it: `npm test`. The "scan" is a PDF drawn with no text layer, so pdf.js finds nothing, as with Spectra's scanned documents.
// To extend: add a case when another document type gets its own route.
import { PDFDocument, rgb } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDocument } from "@/services/documents";
import { confirmDocumentType, ingestDocument, needsTyping } from "@/services/intake";
import { getShipment } from "@/services/shipments";
import { createWorkspace, PETER, readDataFile, SAM, type TestWorkspace } from "../helpers/workspace";

/** A one-page PDF with only shapes on it: like a scan, it has no text for pdf.js to read. */
async function scanLikePdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  page.drawRectangle({ x: 60, y: 600, width: 300, height: 120, color: rgb(0.85, 0.85, 0.85) });
  return pdf.save();
}

let workspace: TestWorkspace;
beforeEach(() => {
  workspace = createWorkspace({ navision: "demo" });
});
afterEach(async () => {
  await workspace.cleanup();
});

async function takeInScan(fileName: string, actor = PETER): Promise<string> {
  const { documentId } = await ingestDocument(workspace.deps, actor, { bytes: await scanLikePdf(), fileName, channel: "email", sender: null });
  return documentId;
}

describe("typing a scanned document by hand", () => {
  it("nothing is read from a scan, so the document asks for typed values instead of a confirmation", async () => {
    const documentId = await takeInScan("vendor-scan.pdf");
    const document = await workspace.deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(document.detectedType).toBe("unknown");
    expect(document.detectedReasons).toContain("no readable text");
    expect(await needsTyping(workspace.deps, document)).toBe(true);
  });

  it("a text PDF of an unknown type is not a scan: the person only chooses its type and the reader reads it", async () => {
    const { documentId } = await ingestDocument(workspace.deps, SAM, { bytes: readDataFile("golden/files/doc-unknown.pdf"), fileName: "notice.pdf", channel: "email", sender: null });
    const document = await workspace.deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(document.detectedType).toBe("unknown");
    expect(await needsTyping(workspace.deps, document)).toBe(false);
  });

  it("typed values are audited with the person's name and route the document: a vendor invoice joins its shipment by PO number", async () => {
    const documentId = await takeInScan("vendor-scan.pdf");
    const route = await confirmDocumentType(workspace.deps, PETER, documentId, "vendor_invoice", {
      typedValues: { invoiceNumber: "INV-77", poNumber: "PO-8341", "lines[0].partNo": "PC-4402", "lines[0].quantity": "100", "lines[0].unitPrice": "52.75", vendorName: "  " },
    });
    expect(route.kind).toBe("shipment");
    expect(route.routedId).not.toBeNull();

    const loaded = await loadDocument(workspace.deps, documentId);
    expect([loaded.values.invoiceNumber, loaded.values.poNumber, loaded.values["lines[0].quantity"]]).toEqual(["INV-77", "PO-8341", "100"]);
    expect(loaded.values.vendorName ?? null).toBeNull(); // empty boxes are left out
    const edits = await workspace.deps.db.auditEvent.findMany({ where: { entityId: documentId, action: "field_edit" }, orderBy: { id: "asc" } });
    expect(edits).toHaveLength(5);
    expect(edits.every((edit) => edit.actorName === "Peter Goh" && edit.reason?.startsWith("Typed from the PDF"))).toBe(true);
    expect(edits.every((edit) => edit.oldValue === null)).toBe(true);

    const shipment = await getShipment(workspace.deps, route.routedId as string);
    expect(shipment.reference).toBe("PO-8341");
    expect(shipment.checklist.find((item) => item.key === "invoice")?.status).toBe("present");
  });

  it("a typed customer PO becomes an order with the typed values, checked against Navision like a read one", async () => {
    const documentId = await takeInScan("po-scan.pdf", SAM);
    const route = await confirmDocumentType(workspace.deps, SAM, documentId, "customer_po", {
      typedValues: { poNumber: "TYPED-PO-1", customerName: "Beacon Devices", "lines[0].partNo": "PC-4402", "lines[0].quantity": "10", "lines[0].unitPrice": "64.00" },
    });
    expect(route.kind).toBe("order");
    const order = await workspace.deps.db.order.findUniqueOrThrow({ where: { orderNo: route.routedId as string } });
    expect([order.poNumber, order.customerName]).toEqual(["TYPED-PO-1", "Beacon Devices"]);
  });

  it("refuses a field that does not belong to the chosen type, and changes nothing", async () => {
    const documentId = await takeInScan("vendor-scan.pdf");
    await expect(confirmDocumentType(workspace.deps, PETER, documentId, "vendor_invoice", { typedValues: { favouriteColour: "blue" } })).rejects.toThrow(
      '"favouriteColour" is not a field of a',
    );
    expect(await workspace.deps.db.auditEvent.count({ where: { entityId: documentId, action: { in: ["field_edit", "type_confirmed"] } } })).toBe(0);
    expect((await workspace.deps.db.document.findUniqueOrThrow({ where: { id: documentId } })).typeStatus).not.toBe("confirmed");
  });
});
