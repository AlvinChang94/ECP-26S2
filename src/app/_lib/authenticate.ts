import { webStaff } from "@/services/identity";
import type { Deps } from "@/services/deps";

// Without a configured identity provider a browser session can never authenticate.
export async function authenticate({ db, auth, config }: Deps, session: string) {
  return auth ? webStaff(db, auth, session, config.idleTimeoutMinutes) : null;
}
