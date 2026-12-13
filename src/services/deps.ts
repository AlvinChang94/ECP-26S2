// What: builds the set of adapters ("deps") that every service function receives as its first argument.
// Who calls it: pages, server actions and route handlers call getDeps(); tests build their own Deps with fakes.
// To extend: to swap an adapter (a real Navision API, for example), change what is created here. Services do not change.
import { type EmailIdentities, NoEmailIdentities, SesEmailIdentities } from "@/adapters/emailIdentities";
import { type Clock, OffsetClock, SystemClock } from "@/adapters/clock";
import { type AppConfig, loadConfig } from "@/adapters/config";
import { createDb, type Db } from "@/adapters/db";
import { createExtractor } from "@/adapters/extractor";
import { createAnthropicReader, type LlmReader } from "@/adapters/extractor/llm";
import type { DocumentExtractor } from "@/adapters/extractor/types";
import { type FileStore, LocalFileStore } from "@/adapters/fileStore";
import { FolderInboxSource, type InboxSource } from "@/adapters/inbox";
import { FileNavisionGateway } from "@/adapters/navision/fileGateway";
import type { NavisionGateway } from "@/adapters/navision/gateway";
import { type Notifier, OutboxNotifier } from "@/adapters/notifier";
import { S3FileStore } from "@/adapters/s3FileStore";
import { SesNotifier } from "@/adapters/sesNotifier";

/** Everything a service needs from the outside world. Services never import an adapter directly. */
export type Deps = {
  db: Db;
  navision: NavisionGateway;
  extractor: DocumentExtractor;
  notifier: Notifier;
  clock: Clock;
  files: FileStore;
  /** Where forwarded PDFs wait (simulated email and WhatsApp). */
  inbox: InboxSource;
  /** Only set when EXTRACTOR=llm. Used to reword a reminder draft; never to decide anything. */
  llm: LlmReader | null;
  config: AppConfig;
  /** Checks and requests SES verification of email addresses (Email settings page). Does nothing on a laptop. */
  emailIdentities: EmailIdentities;
};

/**
 * Builds a full set of local adapters for a given configuration and clock.
 * Scripts (seed, replay) and tests use this with a FakeClock and their own folders.
 */
export function buildDeps(config: AppConfig, clock: Clock, overrides: Partial<Deps> = {}): Deps {
  const db = overrides.db ?? createDb(config.databaseUrl, { ssl: config.databaseSsl });
  return {
    config,
    clock,
    db,
    navision: new FileNavisionGateway(config.navisionDir),
    extractor: createExtractor(config),
    files: createFileStore(config),
    inbox: new FolderInboxSource(config.inboxDir),
    llm: config.extractor === "llm" ? createAnthropicReader(config) : null,
    notifier: createNotifier(config, db, clock),
    emailIdentities: createEmailIdentities(config),
    ...overrides,
  };
}

/** A local folder, or the S3 bucket when STORAGE_BACKEND=s3. */
function createFileStore(config: AppConfig): FileStore {
  return config.storage.backend === "s3" ? new S3FileStore(config.storage.bucket, config.storage.region) : new LocalFileStore(config.storageDir);
}

/** The Outbox only, or the Outbox plus email through Amazon SES when NOTIFIER=ses. */
function createNotifier(config: AppConfig, db: Db, clock: Clock): Notifier {
  if (config.notifier.kind === "ses") {
    const { region, fromAddress, testRecipient } = config.notifier;
    return new SesNotifier(db, clock, { region, fromAddress, testRecipient });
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
    globalStore.orderflowLongLived = {
      config,
      db: createDb(config.databaseUrl, { ssl: config.databaseSsl }),
      navision: new FileNavisionGateway(config.navisionDir),
      extractor: createExtractor(config),
      files: createFileStore(config),
      inbox: new FolderInboxSource(config.inboxDir),
      llm: config.extractor === "llm" ? createAnthropicReader(config) : null,
      emailIdentities: createEmailIdentities(config),
    };
  }
  return globalStore.orderflowLongLived;
}

export const CLOCK_OFFSET_SETTING = "clockOffsetMs";
export const SPECTRA_ORIGINALS_SETTING = "spectraOriginals";
/** Set by `npm run seed -- --focus=N` (and `aws:reset-demo -- story3`): the user story the demo was reset for. A full reset clears it. */
export const DEMO_FOCUS_SETTING = "demoFocusStory";

/** The user story the demo was last reset for, or null after a full reset. Pages use it to hide demo tools a story does not use. */
export async function readDemoFocusStory(db: Db): Promise<number | null> {
  const setting = await db.appSetting.findUnique({ where: { key: DEMO_FOCUS_SETTING } });
  const story = setting ? Number.parseInt(setting.value, 10) : Number.NaN;
  return Number.isInteger(story) ? story : null;
}

/** The demo clock is real time plus an offset stored in the database (set by the seed, moved by the demo buttons). */
export async function readClockOffsetMs(db: Db): Promise<number> {
  const setting = await db.appSetting.findUnique({ where: { key: CLOCK_OFFSET_SETTING } });
  const offset = setting ? Number.parseInt(setting.value, 10) : 0;
  return Number.isFinite(offset) ? offset : 0;
}

export async function getDeps(): Promise<Deps> {
  const base = longLived();
  if (base.config.dataPack === "spectra-originals") {
    const state = await base.db.appSetting.findUnique({ where: { key: SPECTRA_ORIGINALS_SETTING } });
    if (state?.value !== "ready") throw new Error("Load the reviewed original documents before opening the presentation workspace.");
    const clock = new SystemClock();
    return { ...base, clock, notifier: createNotifier(base.config, base.db, clock) };
  }
  const clock = new OffsetClock(await readClockOffsetMs(base.db));
  return { ...base, clock, notifier: createNotifier(base.config, base.db, clock) };
}
