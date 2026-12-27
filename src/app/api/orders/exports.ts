import type { StaffMember } from "@/domain/navision";
import { listApprovedExports, mayReadExports, readApprovedExport } from "@/services/approvedExports";
import type { Deps } from "@/services/deps";
import { json } from "../v1/access";

export async function exportsResponse(request: Request, deps: Deps, staff: StaffMember, orderNo: string) {
  if (!mayReadExports(deps, staff)) return json({ error: "forbidden" }, 403);
  const files = new URL(request.url).searchParams.getAll("file");
  if (files.length > 1) return json({ error: "invalid_request" }, 400);
  try {
    if (!files.length) {
      const order = await deps.db.order.findUnique({ where: { orderNo }, select: { orderNo: true } });
      if (!order) return json({ error: "not_found" }, 404);
      return json({ orderNo, items: await listApprovedExports(deps, staff, orderNo) });
    }
    const download = await readApprovedExport(deps, staff, orderNo, files[0]);
    if (!download) return json({ error: "not_found" }, 404);
    return new Response(Buffer.from(download.bytes), { headers: {
      "Content-Type": "application/json",
      "Content-Disposition": 'attachment; filename="' + download.file + '"',
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    } });
  } catch {
    return json({ error: "unavailable" }, 503);
  }
}
