import { z } from "zod";
import { recordArrival } from "@/services/purchasing";
import { json, withStaff } from "../../../access";

const receipt = z.strictObject({ itemNo: z.string().min(1).max(100), quantity: z.int().positive() });

export async function POST(request: Request, context: RouteContext<"/api/v1/shipments/[shipmentNo]/arrivals">) {
  return withStaff(request, "shipments", async (deps, staff) => {
    if (staff.role !== "purchase") return json({ error: "forbidden" }, 403);
    const id = z.uuid().safeParse(request.headers.get("idempotency-key"));
    const input = receipt.safeParse(await request.json().catch(() => null));
    if (!id.success || !input.success) return json({ error: "invalid_request" }, 400);
    const { shipmentNo } = await context.params;
    await recordArrival(deps, staff, { ...input.data, shipmentNo, id: id.data });
    return json({ id: id.data });
  });
}
