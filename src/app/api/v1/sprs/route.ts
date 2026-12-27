import { json, withStaff } from "../access";

export async function GET(request: Request) {
  return withStaff(request, "spr", async ({ db }, staff) => {
    const where = staff.role === "product_manager" ? { requesterId: staff.id }
      : staff.role === "approver" ? { assigneeId: staff.id } : { status: "Approved" };
    const items = await db.spr.findMany({ where, orderBy: { sprNo: "desc" }, take: 100,
      select: { sprNo: true, status: true, partNo: true, quantity: true, requestedBy: true, assignedTo: true } });
    return json({ items });
  });
}
