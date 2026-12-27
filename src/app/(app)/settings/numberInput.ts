import type { ZodNumber } from "zod";

/** Keep browser constraints in sync with the server, including a minimum of zero. */
export function numberBounds(field: ZodNumber) {
  return { min: field.minValue ?? undefined, max: field.maxValue ?? undefined };
}
