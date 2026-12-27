import { wholeDaysBetween } from "@/domain/time";
import type { Deps } from "./deps";

/** Public metadata comes from the same cached snapshot as the business lookups.
 * ImportedAt records the first local import, never the ERP's last stock update. */
export async function navisionReference({ navision, clock, config }: Pick<Deps, "navision" | "clock" | "config">) {
  const snapshot = await navision.getReferenceSnapshot();
  if (!snapshot) return null;
  return {
    synthetic: config.dataPack === "synthetic",
    version: snapshot.id.slice(0, 12),
    importedAt: snapshot.importedAt,
    ageDays: wholeDaysBetween(snapshot.importedAt, clock.now()),
  };
}
