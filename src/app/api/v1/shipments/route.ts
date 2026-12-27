import { listShipments } from "@/services/shipments";
import { json, withStaff } from "../access";
import { shipmentSummary } from "./summary";

export async function GET(request: Request) {
  return withStaff(request, "shipments", async (deps) => {
    const shipments = await listShipments(deps);
    return json({ items: shipments.map(shipmentSummary) });
  });
}
