import { readFileSync } from "node:fs";
import { syncEmailPolicy } from "../../src/adapters/emailPolicy";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../../src/adapters/config";
import { createDb } from "../../src/adapters/db";
import { importSnapshot, snapshotSchema } from "../../src/adapters/navision/storedGateway";

async function main() {
  const config = loadConfig();
  if (config.dataPack !== "synthetic") throw new Error("This release accepts the synthetic reference set only.");
  const data: Record<string, unknown> = {};
  for (const file of Object.keys(snapshotSchema.shape)) {
    const json = JSON.parse(await readFile(path.resolve("data/navision", file), "utf8"));
    if (!json._note?.startsWith("SYNTHETIC SAMPLE DATA")) throw new Error("Unexpected reference source.");
    // Planned absences in the historical demo must not affect real-time approvals.
    if (file === "staff.json") json.plannedLeave = [];
    data[file] = json;
  }
  const db = createDb(config.databaseUrl, { ssl: config.databaseSsl });
  try {
    const stage = process.argv.includes("--stage");
    const id = await importSnapshot(db, data, { activate: !stage });
    if (process.argv.includes("--email-policy-stdin")) {
      await syncEmailPolicy(db, JSON.parse(readFileSync(0, "utf8")));
    }
    console.log(stage ? id : "Reference snapshot " + id);
  } finally {
    await db.$disconnect();
  }
}
main().catch(() => { console.error("Reference import failed. Check the schema and synthetic files."); process.exitCode = 1; });
