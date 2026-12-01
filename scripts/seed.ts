// What: puts the app into its demo starting state: an empty database, then the scripted history, then the demo clock pinned to the demo's "now".
// Who calls it: `npm run seed` / `npm run reset-demo` (Spectra's real documents when data/spectra is on this computer, the synthetic demo otherwise),
// `npm run seed:spectra` and `npm run seed:synthetic` to choose. To extend: the histories are in scripts/spectra/scenario.ts (+ its private steps) and scripts/seed-scenario.ts.
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { FakeClock } from "../src/adapters/clock";
import { loadConfig } from "../src/adapters/config";
import { pinDemoClock } from "../src/services/clockControl";
import { buildDeps } from "../src/services/deps";
import { generateSampleData } from "./sample-data/generate";
import { DEMO_NOW } from "./sample-data/master";
import { seedDemoScenario } from "./seed-scenario";
import { buildSpectraInbox } from "./spectra/inbox";
import { loadSpectraScenario, seedSpectraScenario } from "./spectra/scenario";

async function main(): Promise<void> {
  try {
    process.loadEnvFile(); // optional .env file; the defaults work without it
  } catch {
    // no .env file: fine
  }
  // Which demo: --spectra or --synthetic choose; otherwise DATA_PACK decides (Spectra's real documents when their private pack is here).
  const forced = process.argv.includes("--spectra") ? "spectra" : process.argv.includes("--synthetic") ? "synthetic" : undefined;
  const config = loadConfig(forced ? { ...process.env, DATA_PACK: forced } : process.env);
  const spectra = config.dataPack === "spectra";
  console.log(spectra ? "Demo data: Spectra's real sample documents (data/spectra, private)." : "Demo data: synthetic (made up, in the repository).");
  // config.ts only accepts file: (SQLite) or mysql:// (Amazon RDS). A DATABASE_URL set in the terminal wins over .env,
  // so a wrong one is usually left over from another project: say so plainly.
  const mysql = config.databaseUrl.startsWith("mysql://");
  console.log(`Database: ${mysql ? config.databaseUrl.replace(/\/\/[^@]*@/, "//***@") : config.databaseUrl} (${mysql ? "MySQL" : "SQLite"}).`);
  // The seed empties every table. On MySQL that must be asked for explicitly, so a DATABASE_URL left over from another
  // project (set in the terminal, which wins over .env) can never wipe that project's database.
  if (mysql && !process.argv.includes("--reset-mysql")) {
    console.error(
      "DATABASE_URL points at a MySQL database. The seed empties every table, so it only runs on MySQL with --reset-mysql\n" +
        "(the AWS server does this once on first start). On a laptop you normally want SQLite: clear DATABASE_URL in your terminal\n" +
        "(Command Prompt: set DATABASE_URL=   PowerShell: Remove-Item Env:DATABASE_URL) so .env is used.",
    );
    process.exit(1);
  }
  const dataDir = path.resolve(process.cwd(), "data");
  const regenerate = !spectra && (process.argv.includes("--regenerate-data") || !existsSync(path.join(config.navisionDir, "items.json")));

  // NAVISION_DIR and INBOX_DIR win over DATA_PACK. Seeding one pack's history against the other pack's Navision files fails
  // halfway, so stop here with the reason. The app reads the same settings, so it would show the wrong data too.
  // (A private copy elsewhere, like the end-to-end tests' .e2e folder, is fine.)
  const otherPack = path.resolve(process.cwd(), spectra ? "data" : "data/spectra");
  if ([config.navisionDir, config.inboxDir].some((dir) => path.dirname(dir) === otherPack)) {
    console.error(
      `The demo data is "${config.dataPack}", but NAVISION_DIR or INBOX_DIR points at the other pack (${config.navisionDir}).
` +
        "Remove NAVISION_DIR and INBOX_DIR from .env (DATA_PACK chooses the folders), or set DATA_PACK to match them.",
    );
    process.exit(1);
  }
  const scenario = spectra ? loadSpectraScenario() : null;
  if (scenario) {
    const inbox = await buildSpectraInbox(scenario);
    console.log(`1. Spectra's documents: Navision data from data/spectra/navision, ${inbox.copied} PDFs waiting in data/spectra/inbox.`);
    for (const warning of inbox.warnings) console.log(`   Note: ${warning}`);
  } else if (regenerate) {
    const summary = await generateSampleData(dataDir);
    console.log(`1. Sample data written (${summary.files} files, all synthetic).`);
  } else {
    console.log("1. Sample data files kept as they are.");
  }

  // 2. Database: create the file and tables if needed (Prisma keeps the migration history), then empty every table.
  if (!mysql) mkdirSync(path.dirname(config.databaseUrl.slice("file:".length)), { recursive: true });
  // MySQL has its own migrations (prisma/mysql), generated from the same models.
  execSync(mysql ? "npx prisma migrate deploy --config prisma.mysql.config.ts" : "npx prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: config.databaseUrl },
  });

  const demoNow = scenario ? scenario.now : DEMO_NOW;
  const clock = new FakeClock(demoNow);
  const deps = buildDeps(config, clock);
  const db = deps.db;
  await db.auditEvent.deleteMany();
  await db.outboxMessage.deleteMany();
  await db.scheduledJob.deleteMany();
  await db.approvalToken.deleteMany();
  await db.spr.deleteMany();
  await db.paymentProof.deleteMany();
  await db.shipmentDocument.deleteMany();
  await db.shipment.deleteMany();
  await db.delivery.deleteMany();
  await db.flagDecision.deleteMany();
  await db.partAlias.deleteMany();
  await db.poVersion.deleteMany();
  await db.order.deleteMany();
  await db.document.deleteMany();
  await db.counter.deleteMany();
  await db.appSetting.deleteMany();
  console.log("2. Database emptied.");

  // 3. Uploaded files and everything the app wrote for Navision. (With S3 the old PDFs stay in the bucket: they are stored
  //    under their content hash, so the seed simply writes the same objects again.)
  rmSync(path.join(config.storageDir, "documents"), { recursive: true, force: true });
  const exportDir = path.join(config.navisionDir, "export");
  if (existsSync(exportDir)) {
    for (const name of readdirSync(exportDir)) {
      if (name !== ".gitkeep") rmSync(path.join(exportDir, name), { recursive: true, force: true });
    }
  }
  console.log("3. Uploaded files and the Navision export folder cleared.");

  // 4. Replay the scripted history through the real services, on a simulated clock.
  const report = scenario ? await seedSpectraScenario(deps, clock, scenario) : await seedDemoScenario(deps, clock, path.join(dataDir, "seed"));
  console.log(`4. Demo history loaded: ${report}`);

  // 5. From now on the app's clock is real time shifted so that "now" is the demo's starting moment.
  await pinDemoClock(deps, demoNow);
  await db.$disconnect();
  const singapore = demoNow.toLocaleString("en-GB", { timeZone: "Asia/Singapore", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  console.log(`5. Demo clock set to ${singapore} (Singapore time).`);
  console.log('Done. Start the app with "npm run dev" and open http://localhost:3000. The demo steps are in docs/DEMO_SCRIPT.md.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
