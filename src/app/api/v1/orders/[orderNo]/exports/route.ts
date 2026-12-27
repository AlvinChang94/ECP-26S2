import { exportsResponse } from "@/app/api/orders/exports";
import { withStaff } from "../../../access";

export async function GET(request: Request, context: RouteContext<"/api/v1/orders/[orderNo]/exports">) {
  return withStaff(request, "poReview", async (deps, staff) =>
    exportsResponse(request, deps, staff, (await context.params).orderNo));
}
