import { staffForArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { invoiceResponse } from "../../invoice";

export async function GET(_request: Request, context: RouteContext<"/api/orders/[orderNo]/pi">): Promise<Response> {
  const member = await staffForArea("orders");
  if (member === "none") return new Response("Sign in first.", { status: 401 });
  if (member === "forbidden") return new Response("Your role does not use order pages.", { status: 403 });
  return invoiceResponse(await getDeps(), member, (await context.params).orderNo);
}
