// What: integration tests for the Email settings page's rules: only the IT administrator changes the addresses, every change is audited,
//       the next email uses the new addresses, verification requests reach SES, and each persona's Outbox shows only its own mail.
// Who calls it: `npm test` (Vitest). SES is replaced by fakes; nothing is sent.
// To extend: add a case when a new system setting joins the page.
import path from "node:path";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EmailIdentities, IdentityStatus } from "@/adapters/emailIdentities";
import { SesNotifier, type SesSender } from "@/adapters/sesNotifier";
import type { Actor } from "@/domain/audit";
import { getEmailSettings, requestEmailVerification, revertToStackAddresses, saveEmailSettings } from "@/services/emailSettings";
import { UserError } from "@/services/errors";
import { listOutbox } from "@/services/outbox";
import { createTempWorkspace, type TempWorkspace } from "../../scripts/temp-workspace";
import { DATA_DIR, SAM, TEST_NOW } from "../helpers/workspace";

const ALEX: Actor = { name: "Alex Wong", role: "admin" };
const STACK = { SES_FROM_ADDRESS: "stack-sender@example.org", SES_TEST_RECIPIENT: "stack-inbox@example.org" };

/** A stand-in for Amazon SES identities: remembers which addresses were verified or asked for. */
class FakeIdentities implements EmailIdentities {
  readonly kind = "ses" as const;
  requested: string[] = [];
  constructor(private readonly statuses: Record<string, IdentityStatus>) {}
  async status(address: string): Promise<IdentityStatus> {
    return this.statuses[address] ?? "not_requested";
  }
  async requestVerification(address: string) {
    const current = await this.status(address);
    if (current === "verified") return "already_verified" as const;
    if (current === "pending") return "already_pending" as const;
    this.requested.push(address);
    this.statuses[address] = "pending";
    return "sent" as const;
  }
}

describe("email settings (IT administrator)", () => {
  let workspace: TempWorkspace;
  let identities: FakeIdentities;

  beforeEach(() => {
    workspace = createTempWorkspace({ navisionSource: path.join(DATA_DIR, "golden", "navision"), now: TEST_NOW, env: { NOTIFIER: "ses", ...STACK } });
    identities = new FakeIdentities({ "stack-sender@example.org": "verified", "stack-inbox@example.org": "verified" });
    workspace.deps.emailIdentities = identities;
  });
  afterEach(async () => {
    await workspace.cleanup();
  });

  it("starts from the stack's addresses and shows their SES status", async () => {
    const view = await getEmailSettings(workspace.deps);
    expect(view.sending).toBe("ses");
    expect([view.sender.address, view.sender.changedInApp, view.sender.status]).toEqual(["stack-sender@example.org", false, "verified"]);
    expect([view.recipient.address, view.recipient.status]).toEqual(["stack-inbox@example.org", "verified"]);
  });

  it("refuses anyone but the IT administrator, and addresses that are not email addresses", async () => {
    await expect(saveEmailSettings(workspace.deps, SAM, { sender: "a@example.org", recipient: "b@example.org" })).rejects.toThrow(UserError);
    await expect(saveEmailSettings(workspace.deps, ALEX, { sender: "not-an-address", recipient: "b@example.org" })).rejects.toThrow("The sender must be an email address");
    expect(await workspace.deps.db.appSetting.count()).toBe(0);
  });

  it("saves new addresses with an audit entry each, and the next email uses them at once", async () => {
    const { changed } = await saveEmailSettings(workspace.deps, ALEX, { sender: " New-Sender@Example.org ", recipient: "new-inbox@example.org" });
    expect(changed).toBe(2);
    const audit = await workspace.deps.db.auditEvent.findMany({ where: { action: "email_settings_changed" }, orderBy: { id: "asc" } });
    expect(audit.map((event) => [event.actorName, event.field, event.oldValue, event.newValue])).toEqual([
      ["Alex Wong", "sender", "stack-sender@example.org", "new-sender@example.org"],
      ["Alex Wong", "recipient", "stack-inbox@example.org", "new-inbox@example.org"],
    ]);
    const view = await getEmailSettings(workspace.deps);
    expect([view.sender.address, view.sender.changedInApp, view.sender.fromStack, view.sender.status]).toEqual([
      "new-sender@example.org",
      true,
      "stack-sender@example.org",
      "not_requested",
    ]);

    const sent: { from: string; to: string[] }[] = [];
    const fakeSes = {
      send: async (command: unknown) => {
        if (!(command instanceof SendEmailCommand)) throw new Error("unexpected command");
        sent.push({ from: command.input.FromEmailAddress ?? "", to: command.input.Destination?.ToAddresses ?? [] });
        return { MessageId: "fake" };
      },
    } as unknown as SesSender;
    const notifier = new SesNotifier(workspace.deps.db, workspace.clock, { region: "ap-southeast-1", fromAddress: STACK.SES_FROM_ADDRESS, testRecipient: STACK.SES_TEST_RECIPIENT }, fakeSes);
    await notifier.send({ type: "spr_reminder", channel: "email", toName: "Janet", toAddress: "janet@spectra.example", subject: "Reminder", body: "Please decide." });
    expect(sent).toEqual([{ from: "new-sender@example.org", to: ["new-inbox@example.org"] }]);

    // Saving the same addresses again changes nothing and adds no audit entry.
    expect((await saveEmailSettings(workspace.deps, ALEX, { sender: "new-sender@example.org", recipient: "new-inbox@example.org" })).changed).toBe(0);
  });

  it("goes back to the stack's addresses on request, and says so in the audit log", async () => {
    await saveEmailSettings(workspace.deps, ALEX, { sender: "new-sender@example.org", recipient: "stack-inbox@example.org" });
    await revertToStackAddresses(workspace.deps, ALEX);
    const view = await getEmailSettings(workspace.deps);
    expect([view.sender.address, view.sender.changedInApp]).toEqual(["stack-sender@example.org", false]);
    const last = await workspace.deps.db.auditEvent.findFirstOrThrow({ where: { action: "email_settings_changed" }, orderBy: { id: "desc" } });
    expect([last.oldValue, last.newValue]).toEqual(["new-sender@example.org", "stack-sender@example.org"]);
  });

  it("asks SES to verify a new address once, and explains an address that is already verified or waiting", async () => {
    expect(await requestEmailVerification(workspace.deps, ALEX, "new-inbox@example.org")).toContain("sent a verification email");
    expect(identities.requested).toEqual(["new-inbox@example.org"]);
    expect(await requestEmailVerification(workspace.deps, ALEX, "new-inbox@example.org")).toContain("already sent a verification email");
    expect(await requestEmailVerification(workspace.deps, ALEX, "stack-sender@example.org")).toContain("already verified");
    expect(identities.requested).toEqual(["new-inbox@example.org"]);
    await expect(requestEmailVerification(workspace.deps, SAM, "x@example.org")).rejects.toThrow("Only the IT administrator");
    expect(await workspace.deps.db.auditEvent.count({ where: { action: "email_verification_requested" } })).toBe(1);
  });
});

describe("Outbox: each persona reads only its own mail", () => {
  let workspace: TempWorkspace;
  beforeEach(() => {
    workspace = createTempWorkspace({ navisionSource: path.join(DATA_DIR, "golden", "navision"), now: TEST_NOW });
  });
  afterEach(async () => {
    await workspace.cleanup();
  });

  it("lists messages addressed to the person by name or address; without a recipient filter, everything (the IT administrator)", async () => {
    const send = (toName: string, toAddress: string, subject: string) =>
      workspace.deps.notifier.send({ type: "task_assigned", channel: "email", toName, toAddress, subject, body: "..." });
    await send("Janet", "janet@spectra.example", "For Janet");
    await send("Warehouse team", "warehouse@spectra.example", "For the warehouse");
    await send("Approver", "janet@spectra.example", "For Janet by address");

    const janets = await listOutbox(workspace.deps, { recipient: { name: "Janet", email: "janet@spectra.example" } });
    expect(janets.map((message) => message.subject).sort()).toEqual(["For Janet", "For Janet by address"]);
    expect(await listOutbox(workspace.deps, { recipient: { name: "Farah Lim", email: "farah.lim@spectra.example" } })).toEqual([]);
    expect((await listOutbox(workspace.deps)).length).toBe(3);
  });
});
