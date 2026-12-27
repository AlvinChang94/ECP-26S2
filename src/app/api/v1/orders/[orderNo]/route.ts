import { canOpen, mayDownloadPi } from "@/domain/access";
import type { AuditAction } from "@/domain/audit";
import { mayReadExports } from "@/services/approvedExports";
import { getOrderOverview } from "@/services/orderDashboard";
import { json, withStaff } from "../../access";
import { orderSummary } from "../summary";
import { shipmentSummary } from "../../shipments/summary";

export async function GET(request: Request, context: RouteContext<"/api/v1/orders/[orderNo]">) {
  return withStaff(request, "orders", async (deps, staff) => {
    const { orderNo } = await context.params;
    const order = await deps.db.order.findUnique({ where: { orderNo } });
    if (!order) return json({ error: "not_found" }, 404);

    // Mobile task cards share the web status, without internal links, raw
    // evidence, approval reasons or unrestricted audit free text.
    const actions: AuditAction[] = ["order_created", "pi_recorded", "po_amended", "export_approved",
      "order_cancelled", "delivery_recorded", "ship_date_alert"];
    if (staff.role === "finance" && canOpen(staff, "payments", deps.config.roleAccess)) {
      actions.push("proof_matched", "proof_linked", "payment_confirmed", "payment_review_required");
    }
    const maySeeShipments = canOpen(staff, "shipments", deps.config.roleAccess);
    if (maySeeShipments) {
      actions.push("shipment_created", "shipment_assigned", "shipment_checked", "goods_arrived");
    }
    const [overview, activity] = await Promise.all([
      getOrderOverview(deps, order),
      deps.db.auditEvent.findMany({
        where: { orderNo: order.orderNo, action: { in: actions } },
        select: { at: true, actorName: true, actorRole: true, action: true },
        orderBy: { id: "desc" }, take: 30,
      }),
    ]);
    const { result, state, customerUpdate } = overview;
    const hasExport = !!order.currentPoVersionId && state.exported;
    return json({
      ...orderSummary(overview), piNumber: order.piNumber,
      blockerReason: result.blockerReason, shipRiskNote: result.shipRiskNote, customerUpdate,
      tasks: result.tasks.map(({ title, assignee }) => ({ title, assignee })),
      fulfilment: state.fulfilment, activity,
      shipments: maySeeShipments ? overview.shipments.map(shipmentSummary) : [],
      canDownloadPi: (hasExport || !!order.piDocumentId) && mayDownloadPi(staff, order.piDocumentId, deps.config.roleAccess),
      piSource: order.piDocumentId ? "uploaded" : hasExport ? "generated" : null,
      canDownloadExports: hasExport && mayReadExports(deps, staff),
    });
  });
}
