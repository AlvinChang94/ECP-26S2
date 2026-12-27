import type { Db } from "@/adapters/db";
import { StoredGateway } from "@/adapters/navision/storedGateway";
import type { Deps } from "./deps";

/** Keep Navision overlays on the same connection as the workflow that reads them.
 * Only call model delegates in work. Dispatch notifications after commit. */
export function workflowTransaction<D extends Pick<Deps, "db" | "navision">, T>(
  deps: D, work: (scoped: D) => Promise<T>, options?: { isolationLevel: "Serializable" },
) {
  return deps.db.$transaction(tx => {
    const db = tx as Db;
    const navision = deps.navision instanceof StoredGateway ? deps.navision.forTransaction(db) : deps.navision;
    return work({ ...deps, db, navision });
  }, options);
}
