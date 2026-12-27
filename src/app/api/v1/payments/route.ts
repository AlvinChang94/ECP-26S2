import { getPaymentSummary, listVendorPayments } from "@/services/payments";
import { json, withStaff } from "../access";

export async function GET(request: Request) {
  return withStaff(request, "payments", async (deps) => {
    const [board, vendors] = await Promise.all([getPaymentSummary(deps), listVendorPayments(deps)]);
    return json({ tiles: board.tiles, vendors, items: board.rows.map(({ order, state, late }) =>
      ({ orderNo: order.orderNo, piNumber: order.piNumber, status: state.status, daysWaiting: state.daysWaiting, late })) });
  });
}
