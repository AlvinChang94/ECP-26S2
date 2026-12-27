import { webStaff } from "@/services/identity";
import type { Deps } from "@/services/deps";

// Still require a live, hashed and revocable StaffSession for every browser.
export async function authenticate({ db, config }: Deps, session: string) {
  if (config.identity || !config.databaseUrl.replaceAll("\\", "/").endsWith("/.e2e/orderflow.db")) return null;
  return webStaff(db, { stillAssigned: async row => row.issuer === "urn:orderflow:playwright" }, session, config.idleTimeoutMinutes);
}
