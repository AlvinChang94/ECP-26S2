// What: the mock sign-in. Remembers which persona was picked (a cookie) and turns it into an Actor for services.
// Who calls it: layouts, pages, server actions and route handlers (requireArea for anything that belongs to some roles only).
// To extend: with Amazon Cognito, replace the cookie lookup with the signed-in user's claims (docs/AWS_MAPPING.md).
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AREAS, type Area, canOpen, HOME_PATHS } from "@/domain/access";
import { type Actor, ROLE_LABELS } from "@/domain/audit";
import type { StaffMember } from "@/domain/navision";
import { getDeps } from "@/services/deps";

export const PERSONA_COOKIE = "orderflow_persona";

/** The persona picked on the sign-in page, or null. Staff come from the approvedStaff file in mock Navision. */
export async function getPersona(): Promise<StaffMember | null> {
  const store = await cookies();
  const staffId = store.get(PERSONA_COOKIE)?.value;
  if (!staffId) return null;
  const deps = await getDeps();
  const directory = await deps.navision.getStaffDirectory();
  return directory.staff.find((member) => member.id === staffId) ?? null;
}

/** Like getPersona, but sends the visitor to the sign-in page when nobody is picked. */
export async function requirePersona(): Promise<StaffMember> {
  const persona = await getPersona();
  if (!persona) redirect("/sign-in");
  return persona;
}

export function actorOf(persona: StaffMember): Actor {
  return { name: persona.name, role: persona.role };
}

/**
 * For route handlers (uploads and downloads), which answer with a status instead of a page:
 * "none" when nobody is signed in, "forbidden" when the persona's role does not use this area.
 */
export async function personaForArea(area: Area): Promise<StaffMember | "none" | "forbidden"> {
  const persona = await getPersona();
  if (!persona) return "none";
  return canOpen(persona.role, area) ? persona : "forbidden";
}

/** Where each role starts after picking a persona. */
export function homePathFor(role: StaffMember["role"]): string {
  return HOME_PATHS[role];
}

/**
 * Least privilege: like requirePersona, but only for a persona whose role uses this area (src/domain/access.ts).
 * Anyone else goes back to their own start page with a plain explanation. Pages, server actions and downloads all call it,
 * so hiding a link is never the only protection.
 */
export async function requireArea(area: Area): Promise<StaffMember> {
  const persona = await requirePersona();
  if (!canOpen(persona.role, area)) {
    const message = `${AREAS[area]} is not part of the ${ROLE_LABELS[persona.role]} role, so it is not available to ${persona.name}.`;
    redirect(`${homePathFor(persona.role)}?error=${encodeURIComponent(message)}`);
  }
  return persona;
}
