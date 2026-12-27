import { pdfResponse } from "@/app/api/documents/pdf";
import { withStaff } from "../../../access";

export async function GET(request: Request, context: RouteContext<"/api/v1/documents/[id]/file">) {
  return withStaff(request, "inbox", async (deps, staff) => pdfResponse(deps, staff.role, (await context.params).id));
}
