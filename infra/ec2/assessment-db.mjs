// Provision only the isolated assessment schema. No customer records are copied,
// migrated, dropped or seeded from the old OrderFlow or presentation databases.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import mariadb from "mariadb";

const [configFile, destination] = process.argv.slice(2);
const { dbHost, master, runtime, signing, emailPolicy, environment } = JSON.parse(readFileSync(configFile, "utf8"));
const bundle = process.env.NODE_EXTRA_CA_CERTS;
function secret(arn) {
  return execFileSync("aws", ["secretsmanager", "get-secret-value", "--secret-id", arn, "--region", environment.AWS_REGION,
    "--query", "SecretString", "--output", "text"], { encoding: "utf8" }).trim();
}
const serviceUser = "of_assessment";
const database = "orderflowassessment";
function url(user, password) {
  return "mysql://" + encodeURIComponent(user) + ":" + encodeURIComponent(password) + "@" + dbHost + ":3306/" + database +
      "?sslaccept=strict&sslcert=" + bundle;
}

async function main() {
  const admin = JSON.parse(secret(master));
  const password = secret(runtime);
  if (!/^[A-Za-z0-9]{40}$/.test(password)) throw new Error("Unexpected runtime secret");
  const conn = await mariadb.createConnection({
    host: dbHost, port: 3306, user: admin.username, password: admin.password, connectTimeout: 15000,
    ssl: { ca: readFileSync(bundle, "utf8"), rejectUnauthorized: true },
  });
  try {
    await conn.query("CREATE DATABASE IF NOT EXISTS orderflowassessment CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await conn.query("CREATE USER IF NOT EXISTS 'of_assessment'@'%' IDENTIFIED BY ? REQUIRE SSL", [password]);
    await conn.query("GRANT SELECT, INSERT, UPDATE, DELETE ON orderflowassessment.* TO 'of_assessment'@'%'");
  } finally {
    await conn.end();
  }
  execFileSync("node_modules/.bin/prisma", ["migrate", "deploy", "--config", "prisma.mysql.config.ts"],
    { env: { ...process.env, DATABASE_URL: url(admin.username, admin.password) }, stdio: ["ignore", "inherit", "inherit"] });
  const env = { ...environment, DATABASE_URL: url(serviceUser, password), APPROVAL_LINK_SECRET: secret(signing) };
  const snapshot = execFileSync("node_modules/.bin/tsx", ["scripts/aws/import-reference.ts", "--stage", "--email-policy-stdin"], {
    env: { ...process.env, ...env }, input: JSON.stringify(emailPolicy), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  }).trim();
  if (!/^[a-f0-9]{64}$/.test(snapshot)) throw new Error("Invalid reference snapshot");
  env.ORDERFLOW_SNAPSHOT_ID = snapshot;
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z0-9_]+$/.test(key) || typeof value !== "string" || /[\n\r"\\]/.test(value)) throw new Error("Invalid release setting");
  }
  writeFileSync(destination, Object.entries(env).map(([key, value]) => key + "=" + JSON.stringify(value)).join("\n") + "\n", { mode: 0o600 });
}

main().catch(error => {
  console.error("Database provisioning failed", error.code ?? error.name);
  process.exitCode = 1;
});
