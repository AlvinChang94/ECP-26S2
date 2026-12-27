import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { getDeps } from "../../src/services/deps";
import { createWorker } from "../../src/services/worker";

async function main() {
  const deps = await getDeps();
  const step = createWorker(deps);
  const activation = process.env.ORDERFLOW_ACTIVATION_ID;
  let starting = true;
  let stopping = false;
  process.once("SIGTERM", () => { stopping = true; });
  process.once("SIGINT", () => { stopping = true; });
  try {
    do {
      try {
        await step(starting);
        // systemd clears the runtime directory on restart. Publish only after
        // a complete database and queue cycle in this process.
        if (starting && activation && process.env.RUNTIME_DIRECTORY) {
          await writeFile(process.env.RUNTIME_DIRECTORY + "/ready.json", JSON.stringify({ activation, pid: process.pid }));
        }
        starting = false;
      } catch (error) {
        console.error("Worker cycle failed", error instanceof Error ? error.name : "unknown");
        if (process.argv.includes("--once")) throw error;
        await delay(5000);
      }
    } while (!stopping && !process.argv.includes("--once"));
  } finally {
    await deps.db.$disconnect();
  }
}

main().catch(() => { console.error("Worker stopped unexpectedly"); process.exitCode = 1; });
