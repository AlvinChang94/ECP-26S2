import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import type { Deps } from "./deps";
import { getOperations, withApplicationSettings } from "./applicationSettings";
import { retirePendingNotices } from "./outbox";
import { staleVendorReminders } from "./payments";
import { runDueJobs } from "./jobs";
import { MANUAL_REVIEW, readReceipt } from "./processing";
import { mailConsumer } from "./mail";

const work = z.strictObject({ id: z.string().min(1).max(100) });
const tick = z.strictObject({ kind: z.literal("due") });

// A committed receipt is also the durable work record. A crash between commit,
// publication and acknowledgement can only duplicate a signal, never a decision.
export async function publishReceipts(deps: Deps, publish: (id: string) => Promise<void>) {
  const now = deps.clock.now();
  const rows = await deps.db.document.findMany({
    where: { processing: { in: ["pending", "queued", "reading"] }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
    select: { id: true, processing: true, leaseUntil: true, attempts: true },
    orderBy: { receivedAt: "asc" }, take: 8,
  });
  for (const row of rows) {
    if (row.attempts >= 3) {
      await deps.db.document.updateMany({ where: row, data: { processing: "ready", leaseUntil: null, extractorName: MANUAL_REVIEW, readerNote: "Reader timed out. Please enter values from the PDF." } });
      continue;
    }
    const claimed = await deps.db.document.updateMany({ where: row, data: { processing: "queued", leaseUntil: new Date(now.getTime() + 180000) } });
    if (claimed.count) await publish(row.id);
  }
}

export async function dispatchNotices(deps: Deps) {
  if (deps.config.notifier.kind !== "ses") return;
  const { db, clock } = deps;
  await db.outboxMessage.updateMany({
    where: { dispatchState: "sending", dispatchAt: { lt: new Date(clock.now().getTime() - 300000) } },
    data: { dispatchState: "review", deliveryError: "Unknown SES result. Review delivery before retrying." },
  });
  const notices = await db.outboxMessage.findMany({ where: { dispatchState: "pending", status: "sent" },
    select: { id: true, type: true, entityId: true, createdAt: true, dedupeKey: true, subject: true },
    orderBy: { id: "asc" }, take: 10 });
  const vendor = notices.filter(notice => notice.type === "vendor_payment_due");
  const stale = vendor.length
    ? await staleVendorReminders({ ...deps, config: { ...deps.config, ...await getOperations(db) } }, vendor) : [];
  if (stale.length) await retirePendingNotices(db, { id: { in: stale } }, "The payment or reminder schedule changed before dispatch.");
  for (const notice of notices) if (!stale.includes(notice.id)) await deps.notifier.deliver(notice.id);
}

export function createWorker(deps: Deps, clients: { sqs?: Pick<SQSClient, "send">; s3?: Pick<S3Client, "send"> } = {}) {
  const { queueUrl, tickUrl, mail, identity } = deps.config;
  if (!queueUrl || !tickUrl || !identity) throw new Error("The worker needs SQS and Cognito.");
  const client = clients.sqs ?? new SQSClient({ region: identity.region, maxAttempts: 2 });
  async function consume(QueueUrl: string, processBody: (payload: unknown) => Promise<unknown>, wait = 0) {
    const result = await client.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: wait }));
    for (const message of result.Messages ?? []) {
      const body = JSON.parse(message.Body ?? "{}");
      await processBody(body);
      await client.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message.ReceiptHandle }));
    }
  }
  let lastTick = -Infinity, lastMail = -Infinity;
  return async function step(checkAllQueues = false) {
    const now = deps.clock.now().getTime();
    // Leave failed messages unacknowledged for redrive. A broken secondary
    // queue must not prevent work already committed in the document inbox.
    const errors: unknown[] = [];
    if (checkAllQueues || now - lastTick >= 30000) {
      lastTick = now;
      try {
        await consume(tickUrl, async body => { tick.parse(body); await runDueJobs(await withApplicationSettings(deps)); });
      } catch (error) { errors.push(error); }
    }
    if (mail && (checkAllQueues || now - lastMail >= 15000)) {
      lastMail = now;
      try {
        await consume(mail.queueUrl, async body => mailConsumer(await withApplicationSettings(deps), clients.s3)(body));
      } catch (error) { errors.push(error); }
    }
    await dispatchNotices(deps);
    await publishReceipts(deps, async id => {
      await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify({ id }) }));
    });
    await consume(queueUrl, async body => readReceipt(await withApplicationSettings(deps), work.parse(body).id), 5);
    if (errors.length) throw new AggregateError(errors, "Secondary queue processing failed.");
  };
}
