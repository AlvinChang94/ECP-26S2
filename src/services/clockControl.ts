// Only the offline seed uses simulated time. Authenticated requests use SystemClock.
import { CLOCK_OFFSET_SETTING, type Deps } from "./deps";

/** Sets the simulated "now" to an exact moment (used once, at the end of the seed). */
export async function pinDemoClock(deps: Pick<Deps, "db">, simulatedNow: Date, realNow: Date = new Date()): Promise<void> {
  const offset = simulatedNow.getTime() - realNow.getTime();
  await deps.db.appSetting.upsert({
    where: { key: CLOCK_OFFSET_SETTING },
    create: { key: CLOCK_OFFSET_SETTING, value: String(offset) },
    update: { value: String(offset) },
  });
}
