import { z } from "zod";
import { areaNames, staffRoles, supportedArea } from "@/domain/access";
import { requireThat } from "./errors";

const areas = z.array(z.enum(areaNames)).max(areaNames.length);

export function checkedAreas(workflow: string, input: unknown) {
  const role = z.enum(staffRoles).parse(workflow);
  const result = areas.safeParse(input);
  requireThat(result.success && result.data.some(area => area !== "poReview") &&
    new Set(result.data).size === result.data.length && result.data.every(area => supportedArea(role, area)) &&
    (role !== "admin" || result.data.includes("settings")),
  "Choose a starting page for each role, use supported areas and keep administration with IT.");
  return result.data;
}
