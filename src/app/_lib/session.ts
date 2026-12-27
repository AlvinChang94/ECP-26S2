import { authenticate } from "./authenticate";
import { cache } from "react";
import { SESSION_COOKIE } from "@/services/identity";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AREAS, type Area, canOpen, landingPath } from "@/domain/access";
import { type Actor, ROLE_LABELS } from "@/domain/audit";
import type { StaffMember } from "@/domain/navision";
import { getDeps } from "@/services/deps";

export const requestDeps = cache(getDeps);

// React memoization lasts for a single render, never across staff requests.
export const getStaff = cache(async (): Promise<StaffMember | null> => {
  const cookie = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!cookie) return null;
  return authenticate(await requestDeps(), cookie).catch(() => null);
});

/** Require a current session for all staff pages and server actions. */
export async function requireStaff(): Promise<StaffMember> {
  const member = await getStaff();
  if (!member) redirect("/sign-in");
  return member;
}

export function actorOf(member: StaffMember): Actor {
  return { id: member.id, name: member.name, role: member.role, roleId: member.roleId };
}

/**
 * For route handlers (uploads and downloads), which answer with a status instead of a page:
 * "none" when a session is missing, "forbidden" when the member's role does not use this area.
 */
export async function staffForArea(area: Area): Promise<StaffMember | "none" | "forbidden"> {
  const member = await getStaff();
  if (!member) return "none";
  return canOpen(member, area, (await requestDeps()).config.roleAccess) ? member : "forbidden";
}

/** The page, layout and permission check share one settings snapshot per render. */
export async function areaPage(area: Area) {
  const member = await requireArea(area);
  return { member, deps: await requestDeps() };
}

/** Where each role starts after sign-in. */
export async function homePathFor(role: StaffMember) {
  return landingPath(role, (await requestDeps()).config.roleAccess);
}

/**
 * Least privilege: like requireStaff, but only for a member whose role uses this area (src/domain/access.ts).
 * Anyone else goes back to their own start page with a plain explanation. Pages, server actions and downloads all call it,
 * so hiding a link is never the only protection.
 */
export async function requireArea(area: Area): Promise<StaffMember> {
  const member = await requireStaff();
  if (!canOpen(member, area, (await requestDeps()).config.roleAccess)) {
    const message = `${AREAS[area]} is not part of the ${member.roleName ?? ROLE_LABELS[member.role]} role, so it is not available to ${member.name}.`;
    redirect(`${await homePathFor(member)}?error=${encodeURIComponent(message)}`);
  }
  return member;
}
