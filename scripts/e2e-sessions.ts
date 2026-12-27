import { randomBytes, createHash } from "node:crypto";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { getDeps } from "../src/services/deps";

async function main() {
  const { auth, config, db, navision } = await getDeps();
  try {
    if (auth || config.databaseUrl !== "file:" + path.resolve(".e2e/orderflow.db") || config.dataPack !== "synthetic") {
      throw new Error("Browser fixtures require the isolated Playwright workspace.");
    }
    const sessions: Record<string, string> = {};
    for (const staff of (await navision.getStaffDirectory()).staff) {
      const session = randomBytes(32).toString("base64url");
      await db.staffBinding.create({ data: {
        issuer: "urn:orderflow:playwright", subject: staff.id, username: staff.id, staffId: staff.id,
        name: staff.name, role: staff.role, email: staff.email, validFrom: new Date(),
        sessions: { create: { digest: createHash("sha256").update(session).digest("base64url"),
          revision: 1, lastSeen: new Date(), expiresAt: new Date(Date.now() + 15 * 60_000) } },
      } });
      sessions[staff.id] = session;
    }
    writeFileSync(".e2e/sessions.json", JSON.stringify(sessions), { flag: "wx", mode: 0o600 });
  } finally { await db.$disconnect(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
