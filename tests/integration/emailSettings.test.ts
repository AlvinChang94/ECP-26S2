// Verify admin changes, audit history and delivery routing against a fake SES client.
import { SES_SIMULATOR, syncEmailPolicy, usesSimulatorOnly } from "@/adapters/emailPolicy";
import path from "node:path";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EmailIdentities, IdentityStatus } from "@/adapters/emailIdentities";
import { SesNotifier, type SesSender } from "@/adapters/sesNotifier";
import type { Actor } from "@/domain/audit";
import { getEmailSettings, listPersonRoutes, resetEmailSettings, saveEmailSettings, savePersonRoutes } from "@/services/emailSettings";
import { UserError } from "@/services/errors";
import { listOutbox } from "@/services/outbox";
import { createTempWorkspace, type TempWorkspace } from "../../scripts/temp-workspace";
import { DATA_DIR, SAM, TEST_NOW } from "../helpers/workspace";

const ALEX: Actor = { name: "Alex Wong", role: "admin" };
const policy = { sender: "stack-sender@example.org", inbox: "stack-inbox@example.org" };

class FakeIdentities implements EmailIdentities {
  readonly kind = "ses" as const;
  constructor(private readonly statuses: Record<string, IdentityStatus>) {}
  async status(address: string): Promise<IdentityStatus> {
    return this.statuses[address] ?? "not_requested";
  }
}

describe("email settings (IT administrator)", () => {
  let workspace: TempWorkspace;

  beforeEach(async () => {
    workspace = createTempWorkspace({ navisionSource: path.join(DATA_DIR, "golden", "navision"), now: TEST_NOW, env: { NOTIFIER: "ses" } });
    await syncEmailPolicy(workspace.deps.db, policy);
    workspace.deps.emailIdentities = new FakeIdentities({ "stack-sender@example.org": "verified", "stack-inbox@example.org": "verified" });
  });
  afterEach(async () => {
    await workspace.cleanup();
  });

  it("starts with the approved sender and simulator and shows their SES status", async () => {
    const view = await getEmailSettings(workspace.deps);
    expect(view.sending).toBe("ses");
    expect([view.sender.address, view.sender.changedInApp, view.sender.status]).toEqual(["stack-sender@example.org", false, "verified"]);
    expect([view.recipient.address, view.recipient.status]).toEqual([SES_SIMULATOR, "simulator"]);
  });

  it("refuses anyone but the IT administrator, and addresses that are not email addresses", async () => {
    await expect(saveEmailSettings(workspace.deps, SAM, { sender: "a@example.org", recipient: "b@example.org" })).rejects.toThrow(UserError);
    await expect(saveEmailSettings(workspace.deps, ALEX, { sender: "not-an-address", recipient: "b@example.org" })).rejects.toThrow("The sender must be an email address");
    expect(await workspace.deps.db.auditEvent.count()).toBe(0);
    expect(await usesSimulatorOnly(workspace.deps.db)).toBe(true);
  });

  it("saves new addresses with an audit entry each, and the next email uses them at once", async () => {
    const { changed } = await saveEmailSettings(workspace.deps, ALEX, { sender: " Stack-Inbox@Example.org ", recipient: policy.inbox });
    expect(changed).toBe(2);
    const audit = await workspace.deps.db.auditEvent.findMany({ where: { action: "email_settings_changed" }, orderBy: { id: "asc" } });
    expect(audit.map((event) => [event.actorName, event.field, event.oldValue, event.newValue])).toEqual([
      ["Alex Wong", "sender", "stack-sender@example.org", policy.inbox],
      ["Alex Wong", "recipient", SES_SIMULATOR, policy.inbox],
    ]);
    const view = await getEmailSettings(workspace.deps);
    expect(view.sender).toEqual({ address: policy.inbox, changedInApp: true, status: "verified" });

    const sent: { from: string; to: string[] }[] = [];
    const fakeSes = {
      send: async (command: unknown) => {
        if (!(command instanceof SendEmailCommand)) throw new Error("unexpected command");
        sent.push({ from: command.input.FromEmailAddress ?? "", to: command.input.Destination?.ToAddresses ?? [] });
        return { MessageId: "fake" };
      },
    } as unknown as SesSender;
    const notifier = new SesNotifier(workspace.deps.db, workspace.clock, "ap-southeast-1", fakeSes);
    await notifier.send({ type: "spr_reminder", channel: "email", toName: "Janet", toAddress: "janet@spectra.example", subject: "Reminder", body: "Please decide." });
    expect(sent).toEqual([{ from: policy.inbox, to: [policy.inbox] }]);

    // Saving the same addresses again changes nothing and adds no audit entry.
    expect((await saveEmailSettings(workspace.deps, ALEX, { sender: policy.inbox, recipient: policy.inbox })).changed).toBe(0);
  });

  it("resets to the approved sender and simulator on request, and says so in the audit log", async () => {
    await saveEmailSettings(workspace.deps, ALEX, { sender: policy.inbox, recipient: SES_SIMULATOR });
    await resetEmailSettings(workspace.deps, ALEX);
    const view = await getEmailSettings(workspace.deps);
    expect([view.sender.address, view.sender.changedInApp]).toEqual(["stack-sender@example.org", false]);
    const last = await workspace.deps.db.auditEvent.findFirstOrThrow({ where: { action: "email_settings_changed" }, orderBy: { id: "desc" } });
    expect([last.oldValue, last.newValue]).toEqual([policy.inbox, "stack-sender@example.org"]);
  });

  it("preserves dashboard choices across releases and checks every route for live delivery", async () => {
    const { deps } = workspace;
    await saveEmailSettings(deps, ALEX, { sender: policy.inbox, recipient: policy.inbox });
    await syncEmailPolicy(deps.db, policy);
    const view = await getEmailSettings(deps);
    expect([view.sender.address, view.recipient.address]).toEqual([policy.inbox, policy.inbox]);
    expect(await usesSimulatorOnly(deps.db)).toBe(false);
    await resetEmailSettings(deps, ALEX);
    expect(await usesSimulatorOnly(deps.db)).toBe(true);
    await savePersonRoutes(deps, ALEX, [{ staffAddress: "janet@spectra.example", deliverTo: policy.inbox }]);
    await syncEmailPolicy(deps.db, policy);
    expect(await usesSimulatorOnly(deps.db)).toBe(false);
  });
});

describe("who receives each person's email (IT administrator)", () => {
  let workspace: TempWorkspace;
  let sent: { to: string[]; body: string }[];
  const fakeSes = {
    send: async (command: unknown) => {
      if (!(command instanceof SendEmailCommand)) throw new Error("unexpected command");
      sent.push({ to: command.input.Destination?.ToAddresses ?? [], body: command.input.Content?.Simple?.Body?.Text?.Data ?? "" });
      return { MessageId: "fake" };
    },
  } as unknown as SesSender;

  beforeEach(async () => {
    workspace = createTempWorkspace({ navisionSource: path.join(DATA_DIR, "golden", "navision"), now: TEST_NOW, env: { NOTIFIER: "ses" } });
    await syncEmailPolicy(workspace.deps.db, { ...policy, inbox: "stand-in@example.org" });
    workspace.deps.emailIdentities = new FakeIdentities({ "stand-in@example.org": "verified" });
    sent = [];
  });
  afterEach(async () => {
    await workspace.cleanup();
  });

  const notifier = () =>
    new SesNotifier(workspace.deps.db, workspace.clock, "ap-southeast-1", fakeSes);
  const email = (toName: string, toAddress: string) => ({ type: "spr_escalation" as const, channel: "email" as const, toName, toAddress, subject: "S", body: "B" });

  it("lists every staff member and the warehouse; by default all of them use the receiving inbox", async () => {
    const routes = await listPersonRoutes(workspace.deps);
    expect(routes.map((route) => [route.name, route.deliverTo])).toEqual(expect.arrayContaining([["Marcus Lee", null], ["Janet", null], ["Warehouse team", null]]));
    expect(routes.find((route) => route.name === "Marcus Lee")?.roleLabel).toBe("Approver (stand-in)");
  });

  it("sends the stand-in's email to his own inbox; several people may share one inbox; blank goes back to the receiving inbox", async () => {
    await expect(savePersonRoutes(workspace.deps, SAM, [{ staffAddress: "marcus.lee@spectra.example", deliverTo: "x@example.org" }])).rejects.toThrow("Only the IT administrator");
    await expect(savePersonRoutes(workspace.deps, ALEX, [{ staffAddress: "marcus.lee@spectra.example", deliverTo: "not an address" }])).rejects.toThrow("is not an email address");
    await expect(savePersonRoutes(workspace.deps, ALEX, [{ staffAddress: "stranger@example.org", deliverTo: "x@example.org" }])).rejects.toThrow("is not in the staff file");

    const { changed } = await savePersonRoutes(workspace.deps, ALEX, [
      { staffAddress: "marcus.lee@spectra.example", deliverTo: " Stand-In@Example.org " },
      { staffAddress: "janet@spectra.example", deliverTo: "stand-in@example.org" }, // the same inbox twice: allowed
      { staffAddress: "priya.nair@spectra.example", deliverTo: "" },
    ]);
    expect(changed).toBe(2);
    const routes = await listPersonRoutes(workspace.deps);
    expect(routes.find((route) => route.name === "Marcus Lee")).toMatchObject({ deliverTo: "stand-in@example.org", status: "verified" });

    await notifier().send(email("Marcus Lee", "marcus.lee@spectra.example"));
    await notifier().send(email("Priya Nair", "priya.nair@spectra.example"));
    expect(sent.map((message) => message.to)).toEqual([["stand-in@example.org"], [SES_SIMULATOR]]);
    expect(sent[0].body).toContain("In real use this would go to Marcus Lee <marcus.lee@spectra.example>");

    await savePersonRoutes(workspace.deps, ALEX, [{ staffAddress: "marcus.lee@spectra.example", deliverTo: "" }]);
    await notifier().send(email("Marcus Lee", "marcus.lee@spectra.example"));
    expect(sent.at(-1)?.to).toEqual([SES_SIMULATOR]);
    const audit = await workspace.deps.db.auditEvent.findMany({ where: { action: "email_settings_changed" }, orderBy: { id: "asc" } });
    expect(audit.map((event) => event.summary)).toEqual([
      "Alex Wong set Marcus Lee's email to go to stand-in@example.org (was the receiving inbox).",
      "Alex Wong set Janet's email to go to stand-in@example.org (was the receiving inbox).",
      "Alex Wong set Marcus Lee's email to go to the receiving inbox (was stand-in@example.org).",
    ]);
  });
});

describe("Outbox: each user reads only its own mail", () => {
  let workspace: TempWorkspace;
  beforeEach(() => {
    workspace = createTempWorkspace({ navisionSource: path.join(DATA_DIR, "golden", "navision"), now: TEST_NOW });
  });
  afterEach(async () => {
    await workspace.cleanup();
  });

  it("keeps personal messages with the original user when the display name or email is reused", async () => {
    const send = (toName: string, toAddress: string, subject: string, recipientStaffId?: string) =>
      workspace.deps.notifier.send({ type: "task_assigned", channel: "email", recipientStaffId, toName, toAddress, subject, body: "..." });
    await send("Janet", "janet@spectra.example", "For Janet", "janet");
    await send("Warehouse team", "warehouse@spectra.example", "For the warehouse");
    await send("Approver", "janet@spectra.example", "For new user", "different");

    const janets = await listOutbox(workspace.deps, { recipient: { id: "janet" } });
    expect(janets.map((message) => message.subject).sort()).toEqual(["For Janet"]);
    expect(await listOutbox(workspace.deps, { recipient: { id: "farah" } })).toEqual([]);
    expect((await listOutbox(workspace.deps)).length).toBe(3);
  });
});
