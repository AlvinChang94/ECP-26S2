import { staffForArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { exportsResponse } from "../../exports";

export async function GET(request: Request, context: RouteContext<"/api/orders/[orderNo]/exports">) {
  const staff = await staffForArea("poReview");
  if (staff === "none") return new Response("Sign in first.", { status: 401 });
  if (staff === "forbidden") return new Response(null, { status: 403 });
  return exportsResponse(request, await getDeps(), staff, (await context.params).orderNo);
}
