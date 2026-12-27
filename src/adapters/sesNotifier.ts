// SES is restricted to the approved test inbox and the simulator, even if a
// saved route has been tampered with or AWS permissions have since changed.
import { emailRouteKey, readEmailPolicy } from "./emailPolicy";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import type { Clock } from "./clock";
import type { Db } from "./db";
import { OutboxNotifier } from "./notifier";

/** The one SES call this class needs, so a test can pass a fake instead of a real client. */
export type SesSender = Pick<SESv2Client, "send">;

export class SesNotifier extends OutboxNotifier {
  private readonly client: SesSender;

  constructor(
    db: Db,
    clock: Clock,
    region: string,
    client?: SesSender,
  ) {
    super(db, clock);
    // Credentials are never passed in: the SDK finds them itself (the EC2 instance role on AWS, `aws configure` on a laptop).
    this.client = client ?? new SESv2Client({ region });
  }

  /**
   * Emails one Outbox row. A failure never loses the message or stops the work that sent it:
   * the reason is stored on the row (shown on the Outbox page) and written to the server log.
   */
  async deliver(messageId: number): Promise<void> {
    const message = await this.db.outboxMessage.findUnique({ where: { id: messageId } });
    if (!message || message.status !== "sent" || message.deliveredAt) return;

    const policy = await readEmailPolicy(this.db);
    const fromAddress = policy.sender;
    const to = policy.routes.get(emailRouteKey(message.toAddress)) ?? policy.recipient;
    const claimed = await this.db.outboxMessage.updateMany({
      where: { id: messageId, dispatchState: { in: ["pending", "legacy"] }, deliveredAt: null },
      data: { dispatchState: "sending", dispatchAt: this.clock.now() },
    });
    if (!claimed.count) return;
    if (!fromAddress || !to || !policy.allowed?.sender.includes(fromAddress) || !policy.allowed.recipient.includes(to)) {
      await this.record(messageId, null, "Email delivery blocked. Check the approved sender and receiving inbox.");
      return;
    }
    const subject = `[OrderFlow test] ${message.subject}`;
    const body = `Test copy. In real use this would go to ${message.toName} <${message.toAddress}>.\n\n${message.body}`;

    try {
      const sent = await this.client.send(
        new SendEmailCommand({
          FromEmailAddress: fromAddress,
          Destination: { ToAddresses: [to] },
          Content: { Simple: { Subject: { Data: subject, Charset: "UTF-8" }, Body: { Text: { Data: body, Charset: "UTF-8" } } } },
        }),
      );
      await this.record(messageId, this.clock.now(), null, sent?.MessageId);
    } catch {
      console.error(`SES could not send Outbox message ${messageId}`);
      await this.record(messageId, null, "SES could not send it. Review delivery before retrying.");
    }
  }

  private async record(messageId: number, deliveredAt: Date | null, deliveryError: string | null, sesId?: string): Promise<void> {
    await this.db.outboxMessage.update({ where: { id: messageId }, data: { deliveredAt, deliveryError, sesId, dispatchState: deliveredAt ? "accepted" : "review" } });
  }
}
