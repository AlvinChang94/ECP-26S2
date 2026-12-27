// What: tests for the AWS pieces without an AWS account: S3 file store and SES notifier with fake clients, the AWS settings, the jobs secret, the MySQL schema.
// Who calls it: `npm test`.
// To extend: give a new AWS adapter a client parameter (like S3FileStore and SesNotifier) so a fake can be passed here.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { GetObjectCommand, HeadObjectCommand, NotFound, PutObjectCommand } from "@aws-sdk/client-s3";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/adapters/config";
import { ACTIVE_SNAPSHOT } from "@/adapters/navision/storedGateway";
import { listApprovedExports, readApprovedExport } from "@/services/approvedExports";
import { S3FileStore, type S3Sender } from "@/adapters/s3FileStore";
import { SesNotifier, type SesSender } from "@/adapters/sesNotifier";
import { syncEmailPolicy } from "@/adapters/emailPolicy";
import { canReadSpr, documentScope } from "@/domain/access";
import type { OutgoingMessage } from "@/domain/notifications";
import { buildDeps, readClockOffsetMs } from "@/services/deps";
import { confirmDocumentType, ingestDocument } from "@/services/intake";
import { getOrderOverview } from "@/services/orderDashboard";
import { sendDraft } from "@/services/outbox";
import { draftPaymentReminder } from "@/services/payments";
import { exportedOrder } from "../helpers/flows";
import { getShipment, recordResolution } from "@/services/shipments";
import { createWorkspace, FARAH, PETER, PROJECT_ROOT, readDataFile, SAM, type TestWorkspace } from "../helpers/workspace";

describe("AWS settings", () => {
  const load = (env: Record<string, string>) => loadConfig(env, PROJECT_ROOT);

  it("uses local storage, the Outbox only and SQLite when nothing is set", () => {
    const config = load({});
    expect(config.storage).toEqual({ backend: "local" });
    expect(config.notifier).toEqual({ kind: "outbox" });
    expect(config.databaseUrl.startsWith("file:")).toBe(true);
  });

  it("reads the S3, SES and MySQL settings the server's .env contains", () => {
    const config = load({
      AWS_REGION: "ap-southeast-1",
      STORAGE_BACKEND: "s3",
      S3_BUCKET: "orderflow-docs",
      NOTIFIER: "ses",
      DATABASE_URL: "mysql://admin:p%40ss@db.example:3306/orderflow",
      DATABASE_SSL: "true",
    });
    expect(config.storage).toEqual({ backend: "s3", bucket: "orderflow-docs", region: "ap-southeast-1" });
    expect(config.notifier).toEqual({ kind: "ses", region: "ap-southeast-1" });
    expect(config.databaseUrl).toBe("mysql://admin:p%40ss@db.example:3306/orderflow");
    expect(config.databaseSsl).toBe(true);
  });

  it.each([
    ["S3 without a bucket", { STORAGE_BACKEND: "s3" }, /S3_BUCKET/],
    ["a database URL that is neither SQLite nor MySQL", { DATABASE_URL: "postgres://x@y/z" }, /file:.*mysql:\/\//],
  ])("refuses %s with a clear message", (_name, env, message) => {
    expect(() => load(env)).toThrow(message);
  });
});

describe("S3FileStore", () => {
  /** A fake S3: remembers what was put and answers get and head from it. */
  function fakeS3(): { sender: S3Sender; calls: { name: string; input: Record<string, unknown> }[] } {
    const objects = new Map<string, Uint8Array>();
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const sender = {
      send: async (command: unknown) => {
        if (command instanceof PutObjectCommand) {
          calls.push({ name: "put", input: { ...command.input } });
          objects.set(command.input.Key as string, command.input.Body as Uint8Array);
          return {};
        }
        if (command instanceof GetObjectCommand) {
          const bytes = objects.get(command.input.Key as string);
          if (!bytes) throw new Error("NoSuchKey");
          return { Body: { transformToByteArray: async () => bytes } };
        }
        if (command instanceof HeadObjectCommand) {
          if (!objects.has(command.input.Key as string)) throw new NotFound({ message: "Not Found", $metadata: {} });
          return {};
        }
        throw new Error("unexpected command");
      },
    } as unknown as S3Sender;
    return { sender, calls };
  }

  it("stores and reads back a PDF in the bucket, as a PDF", async () => {
    const { sender, calls } = fakeS3();
    const store = new S3FileStore("orderflow-docs", "ap-southeast-1", sender);
    const bytes = new TextEncoder().encode("%PDF-1.7 sample");
    expect(await store.exists("documents/abc.pdf")).toBe(false);
    await store.put("documents/abc.pdf", bytes);
    expect(calls[0].input).toMatchObject({ Bucket: "orderflow-docs", Key: "documents/abc.pdf", ContentType: "application/pdf" });
    expect(await store.exists("documents/abc.pdf")).toBe(true);
    expect(new TextDecoder().decode(await store.get("documents/abc.pdf"))).toBe("%PDF-1.7 sample");
  });

  it("reuses the existing version on a duplicate only after verifying integrity", async () => {
    const bytes = Buffer.from("%PDF-test");
    const send = vi.fn()
      .mockRejectedValueOnce({ $metadata: { httpStatusCode: 409 } })
      .mockResolvedValueOnce({ VersionId: "first" })
      .mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } })
      .mockResolvedValueOnce({ VersionId: "first" })
      .mockResolvedValueOnce({ Body: { transformToByteArray: async () => bytes } });
    const store = new S3FileStore("docs", "ap-southeast-1", { send } as unknown as S3Sender, "assessment/");
    expect(await store.put("documents/test.pdf", bytes)).toBe("first");
    const input = send.mock.calls[0][0].input;
    expect(input).toMatchObject({ Key: "assessment/documents/test.pdf", IfNoneMatch: "*", ChecksumSHA256: expect.any(String) });
    expect(await store.put("documents/test.pdf", bytes)).toBe("first");
    expect(send.mock.calls[4][0].input.VersionId).toBe("first");
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } }).mockResolvedValueOnce({ VersionId: "first", ChecksumSHA256: input.ChecksumSHA256 });
    expect(await store.put("documents/test.pdf", bytes)).toBe("first");
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } }).mockResolvedValueOnce({ VersionId: "other", ChecksumSHA256: "invalid" });
    await expect(store.put("documents/test.pdf", bytes)).rejects.toThrow(/does not match/);
    send.mockResolvedValueOnce({ VersionId: "null" });
    await expect(store.put("documents/test.pdf", bytes)).rejects.toThrow(/versioning/);
  });

  it.each(["../secret.pdf", "/documents/a.pdf", "documents/../../a.pdf", "documents\\a.pdf", ""])("refuses the key %j", async (key) => {
    const store = new S3FileStore("orderflow-docs", "ap-southeast-1", fakeS3().sender);
    await expect(store.put(key, new Uint8Array([1]))).rejects.toThrow(/valid file key/);
  });
});

describe("SesNotifier", () => {
  let workspace: TestWorkspace;
  let sent: { to: string[]; subject: string; body: string; from: string }[];
  let failNext: boolean;

  const fakeSes = {
    send: async (command: unknown) => {
      if (!(command instanceof SendEmailCommand)) throw new Error("unexpected command");
      if (failNext) {
        failNext = false;
        throw Object.assign(new Error("Email address is not verified."), { name: "MessageRejected" });
      }
      const input = command.input;
      sent.push({
        to: input.Destination?.ToAddresses ?? [],
        subject: input.Content?.Simple?.Subject?.Data ?? "",
        body: input.Content?.Simple?.Body?.Text?.Data ?? "",
        from: input.FromEmailAddress ?? "",
      });
      return { MessageId: "fake" };
    },
  } as unknown as SesSender;

  const message = (changes: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
    type: "spr_approval_request",
    channel: "email",
    toName: "Janet",
    toAddress: "janet@spectra.example",
    subject: "SPR-0007: approval needed for 10 x UPS-650",
    body: "Hello Janet, please decide: http://localhost:3000/approve/abc",
    entityType: "spr",
    entityId: "SPR-0007",
    ...changes,
  });

  beforeEach(async () => {
    workspace = createWorkspace();
    const { db } = workspace.deps;
    await syncEmailPolicy(db, { sender: "orderflow@example.org", inbox: "team-inbox@example.org" });
    await db.appSetting.update({ where: { key: "email.recipient" }, data: { value: "team-inbox@example.org" } });
    sent = [];
    failNext = false;
  });
  afterEach(async () => {
    await workspace.cleanup();
  });

  const notifier = () => new SesNotifier(workspace.deps.db, workspace.clock, "ap-southeast-1", fakeSes);

  it("writes the Outbox row and emails it; with a test recipient, the real recipient is named at the top", async () => {
    const { id } = await notifier().send(message());
    expect(sent).toEqual([
      {
        to: ["team-inbox@example.org"],
        from: "orderflow@example.org",
        subject: "[OrderFlow test] SPR-0007: approval needed for 10 x UPS-650",
        body: "Test copy. In real use this would go to Janet <janet@spectra.example>.\n\nHello Janet, please decide: http://localhost:3000/approve/abc",
      },
    ]);
    const row = await workspace.deps.db.outboxMessage.findUniqueOrThrow({ where: { id } });
    expect(row.deliveredAt?.toISOString()).toBe(workspace.clock.now().toISOString());
    expect(row.deliveryError).toBeNull();
  });

  it.each(["email.recipient", "email.sender", "email.approved.inbox"])("holds mail for review if %s is missing", async key => {
    await workspace.deps.db.appSetting.delete({ where: { key } });
    const { id } = await notifier().send(message());
    expect(sent).toHaveLength(0);
    expect(await workspace.deps.db.outboxMessage.findUnique({ where: { id } })).toMatchObject({ dispatchState: "review" });
  });

  it("never emails the same reminder twice (the Outbox dedupe key still applies)", async () => {
    await notifier().send(message({ dedupeKey: "spr-reminder:SPR-0007:24h" }));
    const again = await notifier().send(message({ dedupeKey: "spr-reminder:SPR-0007:24h" }));
    expect(again.duplicate).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("keeps a draft in the Outbox until Finance sends it, then emails the reviewed text", async () => {
    const ses = notifier();
    const orderNo = await exportedOrder(workspace.deps);
    const id = (await draftPaymentReminder({ ...workspace.deps, notifier: ses }, FARAH, orderNo))!;
    expect(sent).toHaveLength(0);
    await sendDraft({ ...workspace.deps, notifier: ses }, FARAH, id, { subject: "Payment reminder for PI-1001", body: "Reviewed text" });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("[OrderFlow test] Payment reminder for PI-1001");
    expect(sent[0].body).toContain("Reviewed text");
  });

  it("records an SES failure on the Outbox row instead of losing the message or stopping the work", async () => {
    failNext = true;
    const { id } = await notifier().send(message());
    const row = await workspace.deps.db.outboxMessage.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("sent");
    expect(row.deliveredAt).toBeNull();
    expect(row.deliveryError).toBe("SES could not send it. Review delivery before retrying.");
  });

  it("blocks an invalid destination even if the stored setting was edited manually", async () => {
    await workspace.deps.db.appSetting.update({ where: { key: "email.recipient" }, data: { value: "invalid" } });
    const { id } = await notifier().send(message());
    expect(sent).toHaveLength(0);
    const row = await workspace.deps.db.outboxMessage.findUniqueOrThrow({ where: { id } });
    expect(row.deliveryError).toContain("blocked");
  });
});

describe("the MySQL schema for Amazon RDS", () => {
  it("is up to date with prisma/schema.prisma", () => {
    expect(() => execFileSync(process.execPath, [path.join(PROJECT_ROOT, "scripts", "make-mysql-schema.mjs"), "--check"], { stdio: "pipe" })).not.toThrow();
  });
});

it("keeps staff-approved files, shipment resolution and order status across local server setup", async () => {
  const workspace = createWorkspace({ navision: "demo" });
  const env = {
    RUST_LOG: "info", // Enable migration-engine diagnostics even if the parent process uses a quieter log level.
    DATA_PACK: "synthetic",
    // Use the staff intake and approval rules. No network sign-in is needed to replay the history.
    AUTH_MODE: "cognito",
    AWS_REGION: "ap-southeast-1",
    COGNITO_POOL_ID: "ap-southeast-1_fixture",
    COGNITO_CLIENT_ID: "localtest",
    COGNITO_DOMAIN: "https://localtest.auth.ap-southeast-1.amazoncognito.com",
    APP_BASE_URL: "http://localhost:3230",
    APPROVAL_LINK_SECRET: "temporary-test-only-signing-secret",
    DATABASE_URL: `file:${path.join(workspace.dir, "server.db")}`,
    NAVISION_DIR: workspace.navisionDir,
    INBOX_DIR: workspace.deps.config.inboxDir,
    STORAGE_DIR: workspace.deps.config.storageDir,
    STORAGE_BACKEND: "local",
    NOTIFIER: "outbox",
  };
  const config = loadConfig(env, PROJECT_ROOT);
  const initialize = () => execFileSync(process.execPath, ["--import", "tsx", "scripts/seed.ts", "--initialize"], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  const deps = buildDeps(config, workspace.clock);
  const replacementDeps = buildDeps(config, workspace.clock);
  try {
    expect(initialize()).toContain("Demo history loaded");
    const { db } = deps;
    const snapshot = await db.appSetting.findUniqueOrThrow({ where: { key: ACTIVE_SNAPSHOT } });
    const approvals = await db.approvedExport.findMany({ orderBy: { path: "asc" } });
    expect(approvals).toHaveLength(12);
    expect(approvals.every(file => file.snapshotId === snapshot.value)).toBe(true);
    const cancelled = await listApprovedExports(deps, SAM, "ORD-1041");
    expect(cancelled.map(item => item.kind)).toEqual(["cancellation", "sales_order"]);
    expect(await listApprovedExports(deps, SAM, "ORD-1039")).toEqual([]);
    expect(await readApprovedExport(deps, FARAH, "ORD-1041", cancelled[0].file)).toBeNull();
    expect(await readApprovedExport(deps, SAM, "ORD-1042", cancelled[0].file)).toBeNull();
    expect(await db.auditEvent.count({ where: { action: "spr_approved", actorId: "janet" } })).toBe(2);
    expect(await db.document.count({ where: { fileName: "invoice-ord-1038.pdf", intakeRole: "purchase", confirmedType: "vendor_invoice" } })).toBe(1);
    const requests = await db.spr.findMany();
    expect(requests.filter(row => canReadSpr({ role: "product_manager", id: "priya" }, row))).toHaveLength(5);
    expect(requests.filter(row => canReadSpr({ role: "product_manager", id: "another" }, row))).toEqual([]);
    const permit = { fileName: "permit-po-8341.pdf", confirmedType: null };
    expect(await db.document.count({ where: { ...permit, ...documentScope("purchase") } })).toBe(1);
    expect(await db.document.count({ where: { ...permit, ...documentScope("sales") } })).toBe(0);
    expect((await getOrderOverview(deps, "ORD-1042")).result.status).toBe("blocked");

    const shipment = await getShipment(deps, "SHP-0004");
    const variance = shipment.flags.find((flag) => flag.code === "QTY_VARIANCE");
    if (!variance) throw new Error("Demo shipment is missing its quantity finding.");
    const reason = "Vendor confirmed a follow-up delivery for the five missing units.";
    await recordResolution(deps, PETER, { shipmentNo: "SHP-0004", fingerprint: variance.fingerprint, reason });
    const fileName = "awb-pacific-components-po-8341.pdf";
    const bytes = readDataFile(`inbox/${fileName}`);
    const { documentId } = await ingestDocument(deps, PETER, { bytes, fileName, channel: "upload", sender: PETER.name });
    await confirmDocumentType(deps, PETER, documentId, "awb_bl");
    const clockOffset = await readClockOffsetMs(deps.db);
    await deps.db.$disconnect();

    expect(initialize()).toContain("Demo already initialized");
    expect(await replacementDeps.db.approvedExport.findMany({ orderBy: { path: "asc" } })).toEqual(approvals);
    const versions = await replacementDeps.db.poVersion.findMany({ where: { exportPath: { not: null } } });
    expect(versions).toHaveLength(approvals.length);
    for (const version of versions) {
      const file = await readApprovedExport(replacementDeps, SAM, version.orderNo, path.basename(version.exportPath!));
      expect(file && Buffer.from(file.bytes).toString("utf8")).toEqual(version.exportJson);
    }
    const persisted = await getShipment(replacementDeps, "SHP-0004");
    expect(persisted.flags.find((flag) => flag.code === "QTY_VARIANCE")?.decision?.reason).toBe(reason);
    expect(persisted.checklist.find((item) => item.key === "awb_bl")?.status).toBe("present");
    const document = await replacementDeps.db.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(await replacementDeps.files.get(document.fileKey)).toEqual(bytes);
    expect(await readClockOffsetMs(replacementDeps.db)).toBe(clockOffset);
    expect((await getOrderOverview(replacementDeps, "ORD-1042")).result.status).toBe("ready_to_ship");
  } finally {
    await deps.db.$disconnect();
    await replacementDeps.db.$disconnect();
    await workspace.cleanup();
  }
  // Runs migrations and the seed twice: about 20 s alone, over 30 s while the rest of the suite runs in parallel.
}, 120_000);
