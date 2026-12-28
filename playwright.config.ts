// What: settings for the end-to-end tests (Playwright): where the tests are, which browser, and how the app is started for them.
// Who calls it: `npm run test:e2e`.
// To extend: add a spec file to tests/e2e. The tests share one seeded database and run one after another, so keep each test to its own order or document.
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

/** A port of its own, so the tests can run while `npm run dev` is open on port 3000. */
const PORT = 3217;

// Each invocation seeds one private database. Finance tests change the same
// invoice, so run browser profiles separately instead of sharing their data.
const profile = process.env.PLAYWRIGHT_PROFILE ?? "chromium";
if (profile !== "chromium" && profile !== "safari" && profile !== "iphone") {
  throw new Error("PLAYWRIGHT_PROFILE must be chromium, safari or iphone.");
}

export default defineConfig({
  testDir: "tests/e2e",
  // One worker, in file order: every test works on the same seeded demo scenario.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [profile === "chromium"
    ? { name: profile, use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }
    : { name: profile, use: devices[profile === "safari" ? "Desktop Safari" : "iPhone 15"],
        testMatch: ["**/dropdowns.spec.ts", "**/pdf-review.spec.ts", "**/staff-admin.spec.ts", "**/story-4-payments.spec.ts", "**/story-5-shipments.spec.ts"] }],
  webServer: {
    // Copies the sample data to .e2e, seeds a database there, builds the app and starts it. Takes about a minute.
    command: "npm run e2e:server",
    url: `http://localhost:${PORT}/sign-in`,
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: "pipe",
    env: {
      BEDROCK_DAILY_CALLS: "0",
      DATA_PACK: "synthetic", // the end-to-end tests are written for the synthetic demo, which is in the repository
      DATABASE_URL: "file:" + path.resolve(".e2e/orderflow.db"),
      NAVISION_DIR: path.resolve(".e2e/navision"),
      INBOX_DIR: path.resolve(".e2e/inbox"),
      STORAGE_DIR: path.resolve(".e2e/storage"),
      APP_BASE_URL: `http://localhost:${PORT}`,
    },
  },
});
