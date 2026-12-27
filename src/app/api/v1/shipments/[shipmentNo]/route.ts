import { canActOnShipment, canOpen, mayReadDocument } from "@/domain/access";
import { flagTitle } from "@/domain/flags";
import { findShipment, listAssignees, shipmentFindingId, shipmentReviewVersion } from "@/services/shipments";
import { json, withStaff } from "../../access";
import { shipmentSummary } from "../summary";

export async function GET(request: Request, context: RouteContext<"/api/v1/shipments/[shipmentNo]">) {
  return withStaff(request, "shipments", async (deps, staff) => {
    const { shipmentNo } = await context.params;
    const view = await findShipment(deps, shipmentNo);
    if (!view) return json({ error: "not_found" }, 404);

    const arrivalItems = staff.role === "purchase" ? view.arrivalItems : [];
    const evidence = staff.role === "purchase" && canOpen(staff, "inbox", deps.config.roleAccess);
    const documents = evidence
      ? [...view.documents.map(entry => entry.document), ...view.pending]
        .filter(doc => mayReadDocument(staff.role, doc))
        .map(({ id, confirmedType, detectedType }) => ({ id, confirmedType, detectedType }))
      : [];

    const receipt = evidence ? view.goodsReceipt : null;
    const canReview = canActOnShipment(staff.role, view);
    const review = canReview ? {
      version: await shipmentReviewVersion(deps, view),
      assignees: (await listAssignees(deps, view)).map(({ id, name }) => ({ id, name })),
    } : null;
    return json({
      ...shipmentSummary(view), rows: view.rows, documents, review,
      receiptSources: receipt ? { receiptNumbers: receipt.receiptNumbers, receivedAt: receipt.receivedAt,
        lines: receipt.lines.map(({ itemNo, importedQty, recordedQty, receivedQty }) =>
          ({ itemNo, importedQty, recordedQty, receivedQty })) } : null,
      canRecordArrival: arrivalItems.length > 0, arrivalItems,
      findings: view.flags.filter(flag => flag.severity !== "info").map(flag => ({
        ...(canReview ? { id: shipmentFindingId(shipmentNo, flag) } : {}),
        code: flag.code, title: flagTitle(flag.code), severity: flag.severity,
        reason: flag.reason, resolved: !!flag.decision,
      })),
    });
  });
}
