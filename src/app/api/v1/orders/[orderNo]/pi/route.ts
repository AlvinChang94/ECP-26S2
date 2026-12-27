import { invoiceResponse } from "@/app/api/orders/invoice";
import { withStaff } from "../../../access";

export async function GET(request: Request, context: RouteContext<"/api/v1/orders/[orderNo]/pi">) {
  return withStaff(request, "orders", async (deps, member) =>
    invoiceResponse(deps, member, (await context.params).orderNo));
}
