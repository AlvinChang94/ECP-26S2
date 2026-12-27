import { type Area, canOpen } from "@/domain/access";
import type { StaffMember } from "@/domain/navision";
import { getDeps, type Deps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { bearerStaff } from "@/services/identity";

export function json(body: unknown, status = 200) {
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (status === 401) headers.set("WWW-Authenticate", "Bearer");
  return Response.json(body, { status, headers });
}

// No cookie fallback on native endpoints. A mobile client cannot select a user or a role.
export async function withStaff(request: Request, area: Area | null, handler: (deps: Deps, staff: StaffMember) => Promise<Response>) {
  try {
    const deps = await getDeps();
    const staff = deps.auth && await bearerStaff(deps.db, deps.auth, request.headers.get("authorization"));
    if (!staff) return json({ error: "unauthorized" }, 401);
    if (area && !canOpen(staff, area, deps.config.roleAccess)) return json({ error: "forbidden" }, 403);
    return await handler(deps, staff);
  } catch (error) {
    if (error instanceof UserError) return json({ error: "invalid_request", message: error.message }, 422);
    return json({ error: "unavailable" }, 503);
  }
}
