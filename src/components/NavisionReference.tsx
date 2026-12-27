import { formatDateTime } from "@/domain/time";
import type { Deps } from "@/services/deps";
import { navisionReference } from "@/services/navisionReference";

export async function NavisionReference({ deps }: { deps: Pick<Deps, "navision" | "clock" | "config"> }) {
  const source = await navisionReference(deps);
  if (!source) return null;
  const age = source.ageDays === 0 ? "less than a day ago" : source.ageDays === 1 ? "1 day ago" : source.ageDays + " days ago";
  return (
    <p className="muted small" data-testid="navision-reference">
      {source.synthetic ? "Synthetic Navision snapshot" : "Navision snapshot"} <code>{source.version}</code>
      {" · "}First imported {formatDateTime(source.importedAt, deps.config.timeZone)} ({age}). Live sync is off.
    </p>
  );
}
