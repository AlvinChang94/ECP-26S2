// Deployment inputs only. Application preferences are loaded from the settings table.
// Who calls it: getDeps() in src/services/deps.ts, scripts and tests (tests pass their own values to loadConfig).
// To extend: add the variable to EnvSchema, to AppConfig, and to .env.example with a one-line explanation.
import { existsSync } from "node:fs";
import path from "node:path";
import { identityConfig, type IdentityConfig } from "./cognito";
import { z } from "zod";
import { defaultAccess, type RoleAccess } from "../domain/access";
import { operationDefaults, type Operations } from "../domain/operations";
import { aiConfig, type AiConfig } from "./aiConfig";

const EnvSchema = z.object({
  DATABASE_URL: z.string().default("file:./storage/orderflow.db"),
  // The originals workspace is selected explicitly and has its own database and file directory.
  DATA_PACK: z.enum(["auto", "spectra", "spectra-originals", "synthetic"]).default("auto"),
  NAVISION_DIR: z.string().optional(),
  INBOX_DIR: z.string().optional(),
  STORAGE_DIR: z.string().default("storage"),
  APP_BASE_URL: z.string().default("http://localhost:3000"),
  APPROVAL_LINK_SECRET: z.string().min(8).default("local-demo-secret-change-me"),
  BEDROCK_DAILY_CALLS: z.coerce.number().int().min(0).max(100).default(0),
  AI_PARAMETER_PREFIX: z.string().optional(),
  QUEUE_URL: z.string().url().optional(),
  TICK_URL: z.string().url().optional(),
  MAIL_QUEUE_URL: z.string().url().optional(),
  MAIL_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  ORDERFLOW_SNAPSHOT_ID: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  AWS_REGION: z.string().default("ap-southeast-1"),
  STORAGE_BACKEND: z.enum(["local", "s3"]).default("local"),
  S3_BUCKET: z.string().optional(),
  NOTIFIER: z.enum(["outbox", "ses"]).default("outbox"),
  DATABASE_SSL: z.enum(["true", "false"]).default("false"),
});

export const workflowDefaults = {
  showMargin: false,
  documentAlertWindowHours: 48,
  shipDateAlertDays: 2,
  latePaymentAfterDays: 7,
  suggestedShipLeadDays: 7,
};

export type AppConfig = typeof workflowDefaults & Operations & {
  roleAccess: RoleAccess;
  identity: IdentityConfig | null;
  aiParameterPrefix?: string;
  snapshotId?: string;
  queueUrl: string | null;
  tickUrl: string | null;
  mail: { bucket: string; queueUrl: string } | null;
  ai: AiConfig;
  /** The data workspace in use. Spectra files are kept outside version control. */
  dataPack: "spectra" | "spectra-originals" | "synthetic";
  /** Where PDFs are kept: a local folder (storageDir) or an Amazon S3 bucket. */
  storage: { backend: "local" } | { backend: "s3"; bucket: string; region: string };
  /** How messages leave: only the Outbox table, or the Outbox table plus email through Amazon SES. */
  notifier: { kind: "outbox" } | { kind: "ses"; region: string };
  /** True for Amazon RDS: connect to MySQL over TLS (the RDS certificate bundle is given with NODE_EXTRA_CA_CERTS). */
  databaseSsl: boolean;
  /** Absolute path of the SQLite file, or a full connection URL once the database is MySQL. */
  databaseUrl: string;
  navisionDir: string;
  inboxDir: string;
  storageDir: string;
  appBaseUrl: string;
  approvalLinkSecret: string;
};

/** Relative paths are resolved from the project root (the folder you run npm from). */
function absolute(rootDir: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(rootDir, value);
}

function resolveDatabaseUrl(rootDir: string, url: string): string {
  if (!url.startsWith("file:")) return url;
  return "file:" + absolute(rootDir, url.slice("file:".length));
}

/** Spectra's pack counts as present when its Navision data and its demo scenario are both there (see data/README.md). */
export function spectraPackPresent(rootDir: string): boolean {
  return existsSync(path.join(rootDir, "data", "spectra", "navision", "items.json")) && existsSync(path.join(rootDir, "data", "spectra", "scenario.json"));
}

export function loadConfig(env: Record<string, string | undefined> = process.env, rootDir: string = process.cwd()): AppConfig {
  // Ignore unrelated environment entries. Empty overrides use the schema defaults.
  const inputs = Object.fromEntries(Object.keys(EnvSchema.shape).map(name => [name, env[name] || undefined]));
  if (inputs.DATA_PACK === "spectra-originals") {
    inputs.DATABASE_URL ??= "file:./storage/spectra-originals/orderflow.db";
    inputs.STORAGE_DIR ??= "storage/spectra-originals";
  }
  const parsed = EnvSchema.parse(inputs);
  // Settings that only make sense together. A clear message here beats a confusing AWS error later.
  if (parsed.STORAGE_BACKEND === "s3" && !parsed.S3_BUCKET) throw new Error("STORAGE_BACKEND=s3 needs S3_BUCKET (the bucket name from the CloudFormation outputs).");
  const databaseUrl = resolveDatabaseUrl(rootDir, parsed.DATABASE_URL);
  if (!databaseUrl.startsWith("file:") && !databaseUrl.startsWith("mysql://")) {
    throw new Error('DATABASE_URL must start with "file:" (SQLite on this computer) or "mysql://" (Amazon RDS). A value set in your terminal wins over .env.');
  }
  const dataPack = parsed.DATA_PACK === "auto" ? (spectraPackPresent(rootDir) ? "spectra" : "synthetic") : parsed.DATA_PACK;
  if (parsed.MAIL_BUCKET || parsed.MAIL_QUEUE_URL) {
    if (!parsed.MAIL_QUEUE_URL || !parsed.MAIL_BUCKET || parsed.MAIL_BUCKET === parsed.S3_BUCKET ||
        dataPack !== "synthetic" || env.AUTH_MODE !== "cognito" || parsed.STORAGE_BACKEND !== "s3" ||
        !/^https:\/\/sqs\.ap-southeast-1\.amazonaws\.com\/\d{12}\/[\w-]+$/.test(parsed.MAIL_QUEUE_URL) ||
        [parsed.QUEUE_URL, parsed.TICK_URL].includes(parsed.MAIL_QUEUE_URL)) {
      throw new Error("Mail intake needs a separate staging bucket and Singapore queue in the synthetic Cognito environment.");
    }
  }
  const dataFolder = dataPack === "synthetic" ? "data" : `data/${dataPack}`;
  return {
    queueUrl: parsed.QUEUE_URL ?? null,
    tickUrl: parsed.TICK_URL ?? null,
    mail: parsed.MAIL_QUEUE_URL && parsed.MAIL_BUCKET ? { queueUrl: parsed.MAIL_QUEUE_URL, bucket: parsed.MAIL_BUCKET } : null,
    ai: aiConfig(dataPack === "synthetic", parsed.BEDROCK_DAILY_CALLS),
    aiParameterPrefix: parsed.AI_PARAMETER_PREFIX,
    identity: identityConfig(env, parsed.APP_BASE_URL.replace(/\/$/, "")),
    dataPack,
    snapshotId: parsed.ORDERFLOW_SNAPSHOT_ID,
    databaseUrl,
    navisionDir: absolute(rootDir, parsed.NAVISION_DIR ?? `${dataFolder}/navision`),
    inboxDir: absolute(rootDir, parsed.INBOX_DIR ?? `${dataFolder}/inbox`),
    storageDir: absolute(rootDir, parsed.STORAGE_DIR),
    appBaseUrl: parsed.APP_BASE_URL.replace(/\/$/, ""),
    approvalLinkSecret: parsed.APPROVAL_LINK_SECRET,
    ...workflowDefaults,
    ...structuredClone(operationDefaults),
    roleAccess: structuredClone(defaultAccess),
    storage: parsed.STORAGE_BACKEND === "s3" ? { backend: "s3", bucket: parsed.S3_BUCKET as string, region: parsed.AWS_REGION } : { backend: "local" },
    notifier: parsed.NOTIFIER === "ses" ? { kind: "ses", region: parsed.AWS_REGION } : { kind: "outbox" },
    databaseSsl: parsed.DATABASE_SSL === "true",
  };
}
