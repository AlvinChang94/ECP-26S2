// What: puts the app into its demo starting state: an empty database, then the scripted history, then the demo clock pinned to the demo's "now".
// Who calls it: `npm run seed` / `npm run reset-demo` (Spectra's real documents when data/spectra is on this computer, the synthetic demo otherwise),
// `npm run seed:spectra` and `npm run seed:synthetic` to choose. To extend: the histories are in scripts/spectra/scenario.ts (+ its private steps) and scripts/seed-scenario.ts.
import { execSync } from "node:child_process";
import { closeSync, openSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { FakeClock } from "../src/adapters/clock";
import { loadConfig } from "../src/adapters/config";
import type { Db } from "../src/adapters/db";
import { EMAIL_SETTINGS_PREFIX } from "../src/adapters/emailPolicy";
import { pinDemoClock } from "../src/services/clockControl";
import { buildDeps, CLOCK_OFFSET_SETTING } from "../src/services/deps";
import { generateSampleData } from "./sample-data/generate";
import { DEMO_NOW } from "./sample-data/master";
import { seedDemoScenario, seedStoredScenario } from "./seed-scenario";
import { buildSpectraInbox } from "./spectra/inbox";
import { focusScenario, loadSpectraScenario, seedSpectraScenario } from "./spectra/scenario";

const DEMO_SEED_CLAIM = "demoSeedClaim";

/** The database survives an EC2 replacement and is the source of truth for demo initialization. */
async function claimDemoInitialization(db: Db): Promise<boolean> {
  // Previous versions also wrote the clock offset as their final seed step.
  if (await db.appSetting.findUnique({ where: { key: CLOCK_OFFSET_SETTING } })) return false;

  const [initialization, existingOrder, existingDocument, existingShipment, existingAudit] = await Promise.all([
    db.appSetting.findUnique({ where: { key: DEMO_SEED_CLAIM } }),
    db.order.findFirst({ select: { orderNo: true } }),
    db.document.findFirst({ select: { id: true } }),
    db.shipment.findFirst({ select: { shipmentNo: true } }),
    db.auditEvent.findFirst({ select: { id: true } }),
  ]);
  if (initialization || existingOrder || existingDocument || existingShipment || existingAudit) {
    throw new Error("Demo initialization found existing or partially loaded data. Inspect the database before running an explicit demo reset.");
  }

  // The primary key prevents two starting servers from replaying the seed against the same database.
  await db.appSetting.create({ data: { key: DEMO_SEED_CLAIM, value: "claimed" } });
  return true;
}

async function emptyDemoDatabase(db: Db): Promise<void> {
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
  await db.counter.deleteMany({ where: { NOT: ["anthropic-", "openai-", "bedrock-"].map(prefix => ({ name: { startsWith: prefix } })) } });
  // System settings (every "email." address the IT administrator set) are not demo data: a reset keeps them.
  await db.appSetting.deleteMany({ where: { NOT: [{ key: { startsWith: EMAIL_SETTINGS_PREFIX } }, { key: { startsWith: "application." } }] } });
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(); // optional .env file; the defaults work without it
  } catch {
    // no .env file: fine
  }
  // Which demo: --spectra or --synthetic choose; otherwise DATA_PACK decides (Spectra's real documents when their private pack is here).
  const forced = process.argv.includes("--spectra") ? "spectra" : process.argv.includes("--synthetic") ? "synthetic" : undefined;
  const config = loadConfig(forced ? { ...process.env, DATA_PACK: forced } : process.env);
  if (config.dataPack === "spectra-originals" || process.env.DATA_PACK === "spectra-originals") {
    throw new Error("Use the original-document import for the presentation workspace. Resetting demo data is disabled there.");
  }
  const spectra = config.dataPack === "spectra";
  console.log(spectra ? "Demo data: Spectra's real sample documents (data/spectra, private)." : "Demo data: synthetic (made up, in the repository).");
  // config.ts only accepts file: (SQLite) or mysql:// (Amazon RDS). A DATABASE_URL set in the terminal wins over .env,
  // so a wrong one is usually left over from another project: say so plainly.
  const mysql = config.databaseUrl.startsWith("mysql://");
  const initialize = process.argv.includes("--initialize");
  const resetMysql = process.argv.includes("--reset-mysql");
  if (initialize && resetMysql) throw new Error("Choose either --initialize or --reset-mysql.");
  console.log(`Database: ${mysql ? config.databaseUrl.replace(/\/\/[^@]*@/, "//***@") : config.databaseUrl} (${mysql ? "MySQL" : "SQLite"}).`);
  if (mysql && !initialize && !resetMysql) {
    console.error(
      "DATABASE_URL points at a MySQL database. Use --initialize for first boot or --reset-mysql to explicitly empty and reseed it.\n" +
        "On a laptop you normally want SQLite: clear DATABASE_URL in your terminal\n" +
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
  // --focus=3: the Spectra demo for one user story only (its own history and Inbox), so other customers' orders stay out of view.
  const focusArgument = process.argv.find((argument) => argument.startsWith("--focus="));
  const focus = focusArgument ? Number(focusArgument.slice("--focus=".length)) : null;
  if (focus !== null && !(Number.isInteger(focus) && focus >= 1 && focus <= 6)) throw new Error("--focus needs a user story number, for example --focus=3.");
  if (focus !== null && !spectra) throw new Error("--focus only applies to the Spectra demo (data/spectra).");
  const fullScenario = spectra ? loadSpectraScenario() : null;
  const scenario = fullScenario && focus !== null ? focusScenario(fullScenario, focus) : fullScenario;
  if (focus !== null) console.log(`Focused on user story ${focus}: only its history and Inbox documents are loaded.`);
  if (scenario) {
    const inbox = await buildSpectraInbox(scenario, { focused: focus !== null });
    console.log(`1. Spectra's documents: Navision data from data/spectra/navision, ${inbox.copied} PDFs waiting in data/spectra/inbox.`);
    for (const warning of inbox.warnings) console.log(`   Note: ${warning}`);
  } else if (regenerate) {
    const summary = await generateSampleData(dataDir);
    console.log(`1. Sample data written (${summary.files} files, all synthetic).`);
  } else {
    console.log("1. Sample data files kept as they are.");
  }

  // 2. Apply migrations before checking if this database has already been initialized.
  if (!mysql) {
    const file = config.databaseUrl.slice("file:".length);
    mkdirSync(path.dirname(file), { recursive: true });
    // Prisma needs the SQLite file to exist on first deployment. Never truncate a workspace.
    if (!existsSync(file)) closeSync(openSync(file, "wx", 0o600));
  }
  // MySQL has its own migrations (prisma/mysql), generated from the same models.
  execSync(mysql ? "npx prisma migrate deploy --config prisma.mysql.config.ts" : "npx prisma migrate deploy", {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: config.databaseUrl },
  });

  const demoNow = scenario ? scenario.now : DEMO_NOW;
  const clock = new FakeClock(demoNow);
  config.ai.preferences.provider = "off"; // Seeding must never spend inference credits.
  const deps = buildDeps(config, clock);
  const db = deps.db;
  try {
    if (initialize) {
      if (!(await claimDemoInitialization(db))) {
        console.log("Demo already initialized. Existing records and the demo clock were kept.");
        return;
      }
    } else {
      await emptyDemoDatabase(db);
      console.log("2. Database emptied.");

      // 3. Clear the local copies. S3 PDFs are stored under their content hash.
      rmSync(path.join(config.storageDir, "documents"), { recursive: true, force: true });
      const exportDir = path.join(config.navisionDir, "export");
      if (existsSync(exportDir)) {
        for (const name of readdirSync(exportDir)) {
          rmSync(path.join(exportDir, name), { recursive: true, force: true });
        }
      }
      console.log("3. Uploaded files and the Navision export folder cleared.");
    }

    // 4. Replay the scripted history through the real services, on a simulated clock.
    const replay = initialize && !mysql ? seedStoredScenario : seedDemoScenario;
    const report = scenario ? await seedSpectraScenario(deps, clock, scenario) : await replay(deps, clock, path.join(dataDir, "seed"));
    console.log(`4. Demo history loaded: ${report}`);

    // 5. Pin the demo clock after the whole replay succeeds. Its durable offset also marks completion.
    await pinDemoClock(deps, demoNow);
  } finally {
    await db.$disconnect();
  }
  const singapore = demoNow.toLocaleString("en-GB", { timeZone: "Asia/Singapore", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  console.log(`5. Demo clock set to ${singapore} (Singapore time).`);
  console.log("Done. See docs/AWS_DEPLOY.md for local Cognito setup and docs/DEMO_SCRIPT.md for the walkthrough.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
