import { z } from "zod";
import { getFulfilment, mayRecordDelivery, recordDelivery } from "@/services/fulfilment";
import { json, withStaff } from "../../../access";

type Context = RouteContext<"/api/v1/orders/[orderNo]/deliveries">;
const delivery = z.strictObject({
  partNo: z.string().trim().min(1).max(100),
  quantity: z.int().positive(),
  note: z.string().trim().max(191).optional(),
});

export async function GET(request: Request, context: Context) {
  return withStaff(request, "orders", async (deps, staff) => {
    const { orderNo } = await context.params;
    const order = await deps.db.order.findUnique({ where: { orderNo }, select: { status: true } });
    if (!order) return json({ error: "not_found" }, 404);
    const fulfilment = await getFulfilment(deps, orderNo);
    return json({ orderNo, fulfilment, canRecord: mayRecordDelivery(staff.role) && order.status === "open" &&
      !!fulfilment?.lines.some(line => line.remaining > 0) });
  });
}

export async function POST(request: Request, context: Context) {
  return withStaff(request, "orders", async (deps, staff) => {
    if (!mayRecordDelivery(staff.role)) return json({ error: "forbidden" }, 403);
    const key = z.uuid().safeParse(request.headers.get("idempotency-key"));
    const input = delivery.safeParse(await request.json().catch(() => null));
    if (!key.success || !input.success) return json({ error: "invalid_request" }, 400);
    const { orderNo } = await context.params;
    await recordDelivery(deps, staff, { orderNo, ...input.data, requestId: key.data, note: input.data.note || null });
    return json({ id: key.data });
  });
}
