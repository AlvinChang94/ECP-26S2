// What: builds the set of adapters ("deps") that every service function receives as its first argument.
// Who calls it: pages, server actions and route handlers call getDeps(); tests build their own Deps with fakes.
// To extend: to swap an adapter (a real Navision API, for example), change what is created here. Services do not change.
import { ParameterStoreKeys, type ProviderKeys } from "@/adapters/providerKeys";
import { createCognito, type Cognito } from "@/adapters/cognito";
import { type EmailIdentities, NoEmailIdentities, SesEmailIdentities } from "@/adapters/emailIdentities";
import { type Clock, OffsetClock, SystemClock } from "@/adapters/clock";
import { type AppConfig, loadConfig } from "@/adapters/config";
import { withApplicationSettings } from "./applicationSettings";
import { createDb, type Db } from "@/adapters/db";
import { DefaultExtractor } from "@/adapters/extractor/default";
import type { LlmReader } from "@/adapters/extractor/llm";
import type { DocumentExtractor } from "@/adapters/extractor/types";
import { type FileStore, LocalFileStore } from "@/adapters/fileStore";
import { FolderInboxSource, type InboxSource } from "@/adapters/inbox";
import { StoredGateway } from "@/adapters/navision/storedGateway";
import { FileNavisionGateway } from "@/adapters/navision/fileGateway";
import type { NavisionGateway } from "@/adapters/navision/gateway";
import { type Notifier, OutboxNotifier } from "@/adapters/notifier";
import { S3FileStore } from "@/adapters/s3FileStore";
import { SesNotifier } from "@/adapters/sesNotifier";

/** Everything a service needs from the outside world. Services never import an adapter directly. */
export type Deps = {
  auth: Cognito | null;
  keys?: ProviderKeys;
  db: Db;
  navision: NavisionGateway;
  extractor: DocumentExtractor;
  notifier: Notifier;
  clock: Clock;
  files: FileStore;
  /** Where forwarded PDFs wait (simulated email and WhatsApp). */
  inbox: InboxSource;
  /** Only enabled for assisted reminder drafts. Used to reword a reminder draft; never to decide anything. */
  llm: LlmReader | null;
  config: AppConfig;
  /** Read-only SES status for the identities approved by infrastructure. */
  emailIdentities: EmailIdentities;
};

/**
 * Builds a full set of local adapters for a given configuration and clock.
 * Scripts (seed, replay) and tests use this with a FakeClock and their own folders.
 */
export function buildDeps(config: AppConfig, clock: Clock, overrides: Partial<Deps> = {}): Deps {
  const db = overrides.db ?? createDb(config.databaseUrl, { ssl: config.databaseSsl });
  const files = overrides.files ?? createFileStore(config);
  return {
    config,
    auth: config.identity ? createCognito(config.identity) : null,
    keys: config.identity && config.aiParameterPrefix && config.dataPack === "synthetic"
      ? new ParameterStoreKeys(config.aiParameterPrefix, config.identity.region) : undefined,
    clock,
    db,
    navision: config.identity ? new StoredGateway(db, files, config.snapshotId) : new FileNavisionGateway(config.navisionDir),
    extractor: new DefaultExtractor(),
    files,
    inbox: config.identity ? { list: async () => [], read: async () => { throw new Error("Folder imports disabled"); } } : new FolderInboxSource(config.inboxDir),
    llm: null, // Set from the dashboard per request or worker job.
    notifier: createNotifier(config, db, clock),
    emailIdentities: createEmailIdentities(config),
    ...overrides,
  };
}

/** A local folder, or the S3 bucket when STORAGE_BACKEND=s3. */
function createFileStore(config: AppConfig): FileStore {
  return config.storage.backend === "s3" ? new S3FileStore(config.storage.bucket, config.storage.region, undefined, config.identity ? "assessment/" : "") : new LocalFileStore(config.storageDir);
}

/** The Outbox only, or the Outbox plus email through Amazon SES when NOTIFIER=ses. */
function createNotifier(config: AppConfig, db: Db, clock: Clock): Notifier {
  if (config.notifier.kind === "ses") {
    return new SesNotifier(db, clock, config.notifier.region);
  }
  return new OutboxNotifier(db, clock);
}

/** Amazon SES when emails really go out (NOTIFIER=ses); otherwise nothing to verify. */
function createEmailIdentities(config: AppConfig): EmailIdentities {
  return config.notifier.kind === "ses" ? new SesEmailIdentities(config.notifier.region) : new NoEmailIdentities();
}

type LongLived = Omit<Deps, "clock" | "notifier">;

// Next.js reloads modules while you edit in development. Keeping these on globalThis avoids opening
// a new database connection on every reload.
const globalStore = globalThis as unknown as { orderflowLongLived?: LongLived };

function longLived(): LongLived {
  if (!globalStore.orderflowLongLived) {
    const config = loadConfig();
    if ((config.databaseUrl.startsWith("mysql:") || config.storage.backend === "s3" || config.notifier.kind === "ses" || process.env.ORDERFLOW_ENV === "aws") &&
        (!config.identity || config.storage.backend !== "s3" || !config.databaseUrl.startsWith("mysql:") || !config.databaseSsl ||
          config.approvalLinkSecret.length < 32 || !config.queueUrl || !config.tickUrl || config.dataPack !== "synthetic")) {
      throw new Error("AWS requires Cognito, S3, MySQL TLS, SQS queues, synthetic data and a strong approval secret.");
    }
    const { db, auth, keys, navision, extractor, files, inbox, llm, emailIdentities } = buildDeps(config, new SystemClock());
    globalStore.orderflowLongLived = { config, db, auth, keys, navision, extractor, files, inbox, llm, emailIdentities };
  }
  return globalStore.orderflowLongLived;
}

export const CLOCK_OFFSET_SETTING = "clockOffsetMs";
export const SPECTRA_ORIGINALS_SETTING = "spectraOriginals";
/** The offline seed stores an offset to align its fixtures with the scenario date. */
export async function readClockOffsetMs(db: Db): Promise<number> {
  const setting = await db.appSetting.findUnique({ where: { key: CLOCK_OFFSET_SETTING } });
  const offset = setting ? Number.parseInt(setting.value, 10) : 0;
  return Number.isFinite(offset) ? offset : 0;
}

export async function getDeps(): Promise<Deps> {
  const base = longLived();
  const { config } = base;
  if (config.dataPack === "spectra-originals") {
    const state = await base.db.appSetting.findUnique({ where: { key: SPECTRA_ORIGINALS_SETTING } });
    if (state?.value !== "ready") throw new Error("Load the reviewed original documents before opening the presentation workspace.");
  }
  const clock = base.auth || config.dataPack === "spectra-originals"
    ? new SystemClock() : new OffsetClock(await readClockOffsetMs(base.db));
  return withApplicationSettings({ ...base, config, clock, notifier: createNotifier(config, base.db, clock) });
}
