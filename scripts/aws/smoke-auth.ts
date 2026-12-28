// Opt-in test against the real assessment pool, with a local test DB or a synthetic host via SSM.
// No invitations, passwords, TOTP secrets or tokens are sent to logs or written to disk.
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { chromium, type Page } from "@playwright/test";
import { TOTP } from "otpauth";
import { AdminAddUserToGroupCommand, AdminCreateUserCommand, AdminDeleteUserCommand,
  AdminSetUserPasswordCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { businessDate } from "../../src/domain/time";
import { getDeps } from "../../src/services/deps";
import { renderProofOfPayment } from "../sample-data/pdfs";
import { approveStock, historicalHandoff, historicalShipment, receive, requestStock, reviewScans, salesOrder, settle } from "./journey";
import { bindStaff } from "./bind-staff";

// Obtain a second authorization code using the existing synthetic browser session.
// The API request intentionally sends no session cookie.
async function testBearer(page: Page, origin: string, domain: string, clientId: string, role: string, restricted = false) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const redirect_uri = origin + "/auth/callback";
  const query = new URLSearchParams({ client_id: clientId, redirect_uri, response_type: "code", scope: "openid", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const redirect = await page.request.get(domain + "/oauth2/authorize?" + query, { maxRedirects: 0 });
  const result = new URL(redirect.headers().location, domain).searchParams;
  assert(result.has("code"));
  assert(result.get("state") === state);
  const response = await fetch(domain + "/oauth2/token", { method: "POST", body: new URLSearchParams({
    client_id: clientId, redirect_uri, grant_type: "authorization_code", code_verifier: verifier, code: result.get("code") ?? "",
  }) });
  assert(response.ok);
  const tokens = await response.json();
  const api = (path: string, token: string) => fetch(origin + "/api/v1/" + path, { headers: { Authorization: "Bearer " + token } });
  assert.equal((await api("me", tokens.id_token)).status, 401);
  const profile = await (await api("me", tokens.access_token)).json();
  assert.equal(profile.role, role);
  assert(profile.timeZone && profile.fallbackCurrency);
  if (restricted) {
    assert.equal(profile.roleName, "Regional support");
    assert.deepEqual(profile.areas, ["outbox"]);
  }
  assert.equal(!!profile.uploads, !restricted && ["sales", "purchase", "finance"].includes(role));
  const matrix: Record<string, string[]> = {
    orders: ["sales", "finance", "product_manager", "purchase"],
    payments: ["finance"], sprs: ["approver", "product_manager", "purchase"],
    documents: ["finance", "sales", "purchase"], shipments: ["sales", "purchase"],
  };
  for (const [route, allowed] of Object.entries(matrix)) {
    const response = await api(route, tokens.access_token);
    assert.equal(response.status, !restricted && allowed.includes(role) ? 200 : 403, route + " " + role + " " + response.status);
  }
  return (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", "Bearer " + tokens.access_token);
    return fetch(origin + "/api/v1/" + path, { ...init, headers });
  };

}

async function login(page: Page, origin: string, domain: string, Username: string, Password: string) {
  await page.goto(origin + "/sign-in");
  await page.getByRole("link", { name: "Sign in with Amazon Cognito" }).click();
  await page.waitForURL(domain + "/login**");
  await page.getByLabel("Username", { exact: true }).fill(Username);
  await page.getByLabel("Password", { exact: true }).fill(Password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(url => url.origin === domain && url.pathname !== "/login");
  await page.getByRole("button", { name: "Show secret key" }).click();
  const secret = (await page.locator("body").innerText()).match(/\b[A-Z2-7]{24,}\b/)?.[0];
  assert(secret, "No authenticator setup key visible");
  await page.locator("input:visible").first().fill(new TOTP({ secret }).generate());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(url => url.origin === origin);
}

async function run() {
  const isolated = process.argv.includes("--isolated");
  const relative = path.relative(path.resolve("storage/identity-test"), (process.env.DATABASE_URL ?? "").slice(5));
  const validDatabase = isolated ? /^journey\.[a-zA-Z0-9]{8}\/orderflow\.db$/.test(relative)
    : process.env.DATABASE_URL === "file:./storage/identity-test/orderflow.db";
  if (!process.env.DATABASE_URL?.startsWith("file:") || !validDatabase || process.env.DATA_PACK !== "synthetic") throw new Error("Use an isolated smoke database");
  const { auth, db } = await getDeps();
  const remote = process.argv.includes("--remote");
  async function sync(staffId: string, username: string, remove = false) {
    if (!remote) {
      if (remove) await db.staffBinding.deleteMany({ where: { staffId, username } });
      else await bindStaff(staffId, username);
      return;
    }
    execFileSync(process.env.PYTHON ?? "python3", ["infra/staff.py", "--stack", process.env.STACK_NAME ?? "orderflow",
      remove ? "remove-smoke" : "bind", staffId, username], { stdio: ["ignore", "ignore", "inherit"], timeout: 150000 });
  }
  assert(auth && auth.config.origin === "http://localhost:3230");
  const idp = new CognitoIdentityProviderClient({ region: auth.config.region });
  const { poolId: UserPoolId, origin, domain } = auth.config;
  const journey = (remote || isolated) && process.argv.includes("--journey");
  if (isolated) {
    const health = await (await fetch(origin + "/api/health")).json();
    assert(!remote && process.env.ORDERFLOW_ACTIVATION_ID && health.activation === process.env.ORDERFLOW_ACTIVATION_ID);
    assert.equal(await db.staffBinding.count(), 0);
  }
  if (journey && remote) execFileSync(process.env.PYTHON ?? "python3", ["infra/staff.py", "--stack", process.env.STACK_NAME ?? "orderflow", "check-simulator", "sam"]);
  const browser = await chromium.launch();
  const created: { Username: string; staffId: string }[] = [];
  let proofId = "", order = "", spr = "";
  try {
    for (const [staffId, role, path] of [
      ...(journey ? [["sam", "sales", "/inbox"], ["farah", "finance", "/payments"]]
        : [["farah", "finance", "/payments"], ["sam", "sales", "/inbox"]]), ["priya", "product_manager", "/spr"],
      ["janet", "approver", "/spr"], ["marcus", "approver", "/spr"], ["peter", "purchase", "/shipments"], ["alex", "admin", "/settings"],
    ]) {
      const Username = "smoke-" + randomBytes(12).toString("hex");
      const Password = randomBytes(24).toString("base64url") + "Z5@a";
      const input = { UserPoolId, Username };
      await idp.send(new AdminCreateUserCommand({ ...input, MessageAction: "SUPPRESS" }));
      created.push({ Username, staffId });
      await idp.send(new AdminSetUserPasswordCommand({ ...input, Permanent: true, Password }));
      await idp.send(new AdminAddUserToGroupCommand({ ...input, GroupName: role }));
      await sync(staffId, Username);
      const page = await browser.newPage();
      page.setDefaultTimeout(15000);
      await page.context().addCookies([{ name: "orderflow_persona", value: "alex", url: origin }]);
      await login(page, origin, domain, Username, Password);
      assert.equal(new URL(page.url()).pathname, path);
      await page.getByRole("button", { name: "Sign out" }).waitFor();
      assert.equal(await page.getByText("Switch persona").count(), 0);
      const api = await testBearer(page, origin, domain, auth.config.clientId, role);
      if (journey) {
        if (isolated) await historicalShipment(api, role);
        if (role === "sales") {
          if (isolated) await historicalHandoff(page, origin, api);
          order = await salesOrder(page, origin, api);
        } else if (order) {
          assert.equal((await api("orders/" + order + "/exports")).status, 403);
          assert.equal((await api("orders/" + order + "/pi")).status, role === "finance" ? 200 : 403);
          assert.equal((await api("orders/" + order)).status, ["finance", "purchase", "product_manager"].includes(role) ? 200 : 403);
          assert.equal((await page.request.get(origin + "/api/orders/" + order + "/exports")).status(), 403);
        }
        if (role === "product_manager") spr = await requestStock(page, origin);
        if (staffId === "janet") await approveStock(page, origin, spr);
        if (role === "purchase") await receive(page, origin, spr, order, api, isolated);
        else if (isolated && spr) assert.equal((await api("sprs/" + spr + "/purchase")).status, 403);
      }
      if (role === "finance") {
        const { bytes } = await renderProofOfPayment({ layout: "A", payerName: journey ? "Lanka Tech Pte Ltd" : "Synthetic", amount: journey ? "62.00" : "1,234.00",
          currency: "USD", paymentDate: businessDate(new Date()), reference: journey ? order.replace("ORD-", "PI-") : "PI-9101", bankReference: "SMOKE" });
        const upload = await page.request.post(origin + "/api/documents/upload", { headers: { Origin: origin }, maxRedirects: 0,
          multipart: { localOnly: "yes", file: { name: Username + ".pdf", mimeType: "application/pdf", buffer: Buffer.from(bytes) } } });
        assert.equal(upload.status(), 303);
        proofId = /^\/documents\/([a-z0-9-]+)/.exec(upload.headers().location)?.[1] ?? "";
        assert(proofId, "Upload did not return a document");
      }
      if (proofId) {
        const allowed = role === "finance" ? 200 : ["sales", "purchase"].includes(role) ? 404 : 403;
        assert.equal((await api("documents/" + proofId + "/file")).status, allowed);
        const detail = await api("documents/" + proofId);
        assert.equal(detail.status, allowed);
        if ((remote || isolated) && role === "finance") {
          let receipt = await detail.json();
          for (let retry = 0; retry < 40 && receipt.processing !== "ready"; retry++) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            receipt = await (await api("documents/" + proofId)).json();
          }
          assert.equal(receipt.processing, "ready");
          assert.equal(receipt.detectedType, "proof_of_payment");
          assert(!receipt.confirmedType && receipt.values?.amount);
          console.log(remote ? "S3 version, queued PDF reading and manual confirmation boundary verified" : "Local PDF reading and manual confirmation boundary verified");
        }
        if (journey && role === "finance") await settle(page, origin, proofId, order, api);
        if (journey && isolated && role === "finance") await reviewScans(api);
        const pdf = origin + "/api/documents/" + proofId + "/file";
        const status = (await page.request.get(pdf)).status();
        assert.equal(status, allowed);
      }
      assert.equal((await page.request.get(origin + "/api/v1/me")).status(), 401);
      if (isolated && role === "admin") {
        const username = "smoke-" + randomBytes(12).toString("hex");
        const temporary = randomBytes(24).toString("base64url") + "Z5@a";
        const permanent = randomBytes(24).toString("base64url") + "Z5@a";
        await page.goto(origin + "/settings/permissions");
        await page.getByText("Add role", { exact: true }).click();
        await page.locator("#name").fill("Regional support");
        await page.locator("#workflow").selectOption("sales");
        await page.getByRole("button", { name: "Create role" }).click();
        await page.getByText(/Role created/).waitFor();
        await page.goto(origin + "/settings/users");
        await page.locator("summary").filter({ hasText: "Add user" }).click();
        await page.locator("#new-name").fill("Temporary support");
        await page.locator("#new-email").fill(username + "@example.org");
        await page.locator("#new-role").selectOption({ label: "Regional support · Sales team member" });
        await page.locator("#username").fill(username);
        await page.locator("#temporaryPassword").fill(temporary);
        try {
          await page.getByRole("button", { name: "Add user", exact: true }).click();
          await page.getByText(/User added/).waitFor();
          const account = await db.staffBinding.findFirstOrThrow({ where: { username } });
          assert.equal(account.cognitoGroup, "sales");
          assert(account.role.startsWith("role_"));
          await idp.send(new AdminSetUserPasswordCommand({ UserPoolId, Username: username, Permanent: true, Password: permanent }));
          const viewer = await browser.newPage();
          viewer.setDefaultTimeout(15000);
          await login(viewer, origin, domain, username, permanent);
          assert.equal(new URL(viewer.url()).pathname, "/outbox");
          const mobile = await testBearer(viewer, origin, domain, auth.config.clientId, "sales", true);
          const user = page.locator("details").filter({ hasText: "Temporary support" });
          await user.locator("summary").click();
          await user.locator('select[name="role"]').selectOption("finance");
          await user.getByRole("button", { name: "Save user" }).click();
          await page.getByText("User updated.").waitFor();
          assert.equal((await mobile("me")).status, 401);
          await viewer.goto(origin + "/payments");
          assert.equal(new URL(viewer.url()).pathname, "/sign-in");
          await viewer.close();
          await user.locator("summary").click();
          page.on("dialog", dialog => dialog.accept());
          await user.getByRole("button", { name: "Disable access" }).click();
          await user.getByText("Disabled", { exact: true }).waitFor();
          await user.locator("summary").click();
          await user.getByRole("button", { name: "Remove user" }).click();
          await page.getByText(/User removed from OrderFlow/).waitFor();
          assert.equal(await db.staffBinding.count({ where: { username } }), 0);
          console.log("Dashboard enrollment, custom permissions, MFA, reassignment, web and API revocation and removal verified");
        } finally {
          await idp.send(new AdminDeleteUserCommand({ UserPoolId, Username: username })).catch(error => {
            if (error.name !== "UserNotFoundException") throw error;
          });
        }
      }
      if (remote) await sync(staffId, Username, true);
      else await bindStaff(staffId, Username, true);
      if (proofId) assert.equal((await page.request.get(origin + "/api/documents/" + proofId + "/file")).status(), 401);
      assert.equal((await api("me")).status, 401);
      console.log(role, "verified MFA, bearer API, proof isolation and disabled session");
      await page.close();
      await idp.send(new AdminDeleteUserCommand(input));
      created.pop();
      if (!remote) await sync(staffId, Username, true);
    }
  } finally {
    await browser.close();
    for (const { Username, staffId } of created) {
      await idp.send(new AdminDeleteUserCommand({ UserPoolId, Username }));
      await sync(staffId, Username, true);
    }
    if (proofId && !remote) await db.document.deleteMany({ where: { id: proofId } });
    await db.$disconnect();
  }
}
run().catch(error => {
  console.error("Smoke failed", error.name, error.name === "AssertionError" && /^[a-z_ ]+ [0-9]{3}$/.test(error.message) ? error.message : "", error.stack?.split("\n").filter((line: string) => /smoke-auth\.ts:|journey\.ts:/.test(line) && line.trim().startsWith("at ")).slice(0, 2) ?? "setup");
  process.exitCode = 1;
});
