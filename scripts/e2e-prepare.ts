// What: prepares a private copy of the sample data for the end-to-end tests in the .e2e folder, so they never touch your demo database.
// Who calls it: the "e2e:server" npm script, which Playwright starts before the tests (see playwright.config.ts).
// To extend: the folders must match the environment variables in playwright.config.ts. The seed script then fills the database there.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const workspace = path.join(root, ".e2e");
const dataDir = path.join(root, "data");
const navisionDir = path.join(dataDir, "navision");

if (!existsSync(path.join(navisionDir, "items.json"))) {
  console.error('The sample data is missing. Run "npm run seed:synthetic" once before the end-to-end tests.');
  process.exit(1);
}

rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
mkdirSync(workspace, { recursive: true });
writeFileSync(path.join(workspace, "orderflow.db"), "");
// The Navision JSON files without anything exported earlier, and the PDFs waiting in the Inbox.
const exportDir = path.join(navisionDir, "export");
cpSync(navisionDir, path.join(workspace, "navision"), { recursive: true, filter: (from) => from !== exportDir });
cpSync(path.join(dataDir, "inbox"), path.join(workspace, "inbox"), { recursive: true });
console.log("End-to-end workspace prepared in .e2e (a private copy of data/navision and data/inbox).");

// Build a private test copy. Only this copy replaces the network group check.
// The deployed application has no test flag, alternate login or account picker.
const site = path.join(workspace, "site");
mkdirSync(site);
for (const file of ["src", "public", "package.json", "tsconfig.json", "next.config.ts"]) {
  cpSync(path.join(root, file), path.join(site, file), { recursive: true, filter: src => !src.endsWith(".test.ts") });
}
cpSync(path.join(root, "tests/e2e/authenticate.fixture.ts"), path.join(site, "src/app/_lib/authenticate.ts"));
