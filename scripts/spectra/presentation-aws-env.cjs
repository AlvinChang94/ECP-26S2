/* eslint-disable @typescript-eslint/no-require-imports -- Standalone CommonJS entry point for the EC2 service. */
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { parseEnv } = require("node:util");

const [, , originalEnvironment, target, port] = process.argv;
const stack = parseEnv(readFileSync("/etc/orderflow/stack.env", "utf8"));
const original = parseEnv(readFileSync(originalEnvironment, "utf8"));
const database = new URL(original.DATABASE_URL);
if (database.protocol !== "mysql:" || database.pathname !== "/orderflow" || !original.S3_BUCKET || !stack.DB_SECRET_ARN || !stack.AWS_REGION) {
  throw new Error("The OrderFlow stack database or document bucket could not be identified.");
}

const secret = JSON.parse(execFileSync("aws", [
  "secretsmanager", "get-secret-value", "--secret-id", stack.DB_SECRET_ARN,
  "--region", stack.AWS_REGION, "--query", "SecretString", "--output", "text", "--no-cli-pager",
], { encoding: "utf8" }));
if (typeof secret.username !== "string" || typeof secret.password !== "string") {
  throw new Error("The stack database secret is missing a username or password.");
}
database.username = encodeURIComponent(secret.username);
database.password = encodeURIComponent(secret.password);
database.pathname = "/orderflow_presentation";

const existing = existsSync(target) ? parseEnv(readFileSync(target, "utf8")) : {};
const settings = {
  DATA_PACK: "spectra-originals",
  DATABASE_URL: database.href,
  DATABASE_SSL: "true",
  STORAGE_BACKEND: "s3",
  S3_BUCKET: original.S3_BUCKET,
  AWS_REGION: stack.AWS_REGION,
  NOTIFIER: "outbox",
  EXTRACTOR: "default",
  APP_BASE_URL: `http://127.0.0.1:${port}`,
  JOBS_SECRET: existing.JOBS_SECRET ?? randomBytes(32).toString("hex"),
  APPROVAL_LINK_SECRET: existing.APPROVAL_LINK_SECRET ?? randomBytes(32).toString("hex"),
};
const temporary = `${target}.${process.pid}`;
writeFileSync(temporary, Object.entries(settings).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n", { flag: "wx", mode: 0o600 });
renameSync(temporary, target);
