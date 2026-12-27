import { z } from "zod";
import { canOpen } from "@/domain/access";
import { formatMoney, toMoney } from "@/domain/money";
import { PurchaseChanged, purchaseForReview, reviewPurchase } from "@/services/purchasing";
import { json, withStaff } from "../../../access";

type Context = RouteContext<"/api/v1/sprs/[sprNo]/purchase">;
const revision = z.int().positive();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const decision = z.union([
  z.strictObject({ action: z.literal("release"), revision, quantity: z.int().positive(),
    documentsDue: date, paymentDue: date, reason: z.string().trim().max(500).optional() }),
  z.strictObject({ action: z.enum(["cancel", "cancel_remaining"]), revision, reason: z.string().trim().min(3).max(500) }),
]);

export async function GET(request: Request, context: Context) {
  return withStaff(request, "spr", async (deps, staff) => {
    if (staff.role !== "purchase") return json({ error: "forbidden" }, 403);
    const { sprNo } = await context.params;
    const spr = await deps.db.spr.findUnique({ where: { sprNo }, select: {
      status: true, vendorName: true, partNo: true, quantity: true, unitPrice: true, currency: true,
    } });
    const purchase = spr?.status === "Approved" ? await purchaseForReview(deps, sprNo) : null;
    if (!spr || !purchase) return json({ error: "not_found" }, 404);
    const { poNumber, status, revision, quantity, received, remaining, documentsDue, paymentDueDate } = purchase;
    const shipment = status === "released" && canOpen(staff, "shipments", deps.config.roleAccess)
      ? await deps.db.shipment.findUnique({ where: { direction_reference: { direction: "inbound", reference: poNumber } },
        select: { shipmentNo: true } }) : null;
    return json({
      sprNo, poNumber, status, revision, partNo: spr.partNo, vendorName: spr.vendorName,
      approvedQuantity: spr.quantity, quantity: status === "cancelled" ? 0 : quantity, received, remaining,
      currency: spr.currency, unitPrice: spr.unitPrice,
      total: status === "released" ? formatMoney(toMoney(spr.unitPrice).times(quantity)) : null,
      documentsDue,
      paymentDue: paymentDueDate, shipmentNo: shipment?.shipmentNo ?? null,
    });
  });
}

// Each release, amendment or arrival consumes the revision. After a timeout,
// fetch the current purchase before deciding whether another change is needed.
export async function PUT(request: Request, context: Context) {
  return withStaff(request, "spr", async (deps, staff) => {
    if (staff.role !== "purchase") return json({ error: "forbidden" }, 403);
    const parsed = decision.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: "invalid_request" }, 400);
    const { sprNo } = await context.params;
    const input = parsed.data;
    try {
      const result = await reviewPurchase(deps, staff, { sprNo, quantity: 0, documentsDue: "", paymentDue: "",
        ...input, reason: input.reason ?? "" });
      return json({ sprNo, revision: input.revision + 1,
        shipmentNo: canOpen(staff, "shipments", deps.config.roleAccess) ? result?.shipmentNo ?? null : null });
    } catch (error) {
      if (error instanceof PurchaseChanged) return json({ error: "purchase_changed" }, 409);
      throw error;
    }
  });
}
