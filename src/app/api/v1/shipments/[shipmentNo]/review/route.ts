import { z } from "zod";
import {
  assignShipment, recordResolution, reopenFinding, requestDocument,
  ShipmentNotFound, ShipmentReviewConflict, ShipmentReviewDenied,
} from "@/services/shipments";
import { json, withStaff } from "../../../access";

const token = z.string().regex(/^[0-9a-f]{64}$/);
const review = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("resolve"), version: token, findingId: token, reason: z.string().trim().min(3).max(2000) }),
  z.strictObject({ action: z.literal("reopen"), version: token, findingId: token }),
  z.strictObject({ action: z.literal("assign"), version: token, staffId: z.string().min(1).max(100) }),
  z.strictObject({ action: z.literal("request"), version: token, documentKey: z.string().min(1).max(64) }),
]);

/** Each decision consumes the version displayed to the reviewer. Refresh before another action. */
export async function POST(request: Request, context: RouteContext<"/api/v1/shipments/[shipmentNo]/review">) {
  return withStaff(request, "shipments", async (deps, staff) => {
    if (staff.role !== "purchase" && staff.role !== "sales") return json({ error: "forbidden" }, 403);
    const input = review.safeParse(await request.json().catch(() => null));
    if (!input.success) return json({ error: "invalid_request" }, 400);
    const { shipmentNo } = await context.params;
    const change = input.data;
    const target = { shipmentNo, reviewVersion: change.version };
    try {
      switch (change.action) {
        case "resolve":
          await recordResolution(deps, staff, { ...target, findingId: change.findingId, reason: change.reason });
          break;
        case "reopen":
          await reopenFinding(deps, staff, { ...target, findingId: change.findingId });
          break;
        case "assign":
          await assignShipment(deps, staff, { ...target, staffId: change.staffId });
          break;
        case "request":
          await requestDocument(deps, staff, { ...target, documentKey: change.documentKey });
          break;
      }
    } catch (error) {
      if (error instanceof ShipmentReviewConflict) return json({ error: "shipment_changed" }, 409);
      if (error instanceof ShipmentReviewDenied) return json({ error: "forbidden" }, 403);
      if (error instanceof ShipmentNotFound) return json({ error: "not_found" }, 404);
      throw error;
    }
    return json({ shipmentNo, action: change.action });
  });
}
