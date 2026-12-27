import type { ShipmentView } from "@/services/shipments";

/** Keep order links and the shipment board consistent. Evidence belongs to the detail route. */
export function shipmentSummary({ shipment, direction, reference, orderNo, status, dueAt, checklist, flags }: ShipmentView) {
  return {
    shipmentNo: shipment.shipmentNo, direction, reference, orderNo, status, dueAt, checklist,
    assignee: shipment.assigneeName,
    openFindings: flags.filter(flag => flag.severity !== "info" && !flag.decision).length,
  };
}
