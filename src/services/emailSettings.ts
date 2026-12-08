// What: the sender and receiving (demo inbox) email addresses: read them, change them, go back to the stack's, and ask SES to verify a new one.
// Who calls it: the Email settings page (/settings), used by the IT administrator only. SesNotifier reads the same settings for every email.
// To extend: another system setting would follow the same pattern: an AppSetting key, an admin-only save with an audit entry, a page section.
import { z } from "zod";
import type { IdentityStatus } from "@/adapters/emailIdentities";
import { EMAIL_SETTING_KEYS } from "@/adapters/sesNotifier";
import type { Actor } from "@/domain/audit";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { UserError } from "./errors";

export type AddressSetting = {
  /** The address in use now: the one changed in the app, else the stack's. Null on a laptop with no address set. */
  address: string | null;
  /** The address the AWS stack set (SenderEmail / DemoInbox), or null on a laptop. */
  fromStack: string | null;
  changedInApp: boolean;
  status: IdentityStatus | "unknown";
  /** Why the status could not be read, when it could not. */
  statusProblem: string | null;
};

export type EmailSettingsView = {
  /** "ses": emails really go out through Amazon SES. "outbox": this computer only writes the Outbox. */
  sending: "ses" | "outbox";
  sender: AddressSetting;
  recipient: AddressSetting;
};

const EmailInput = z.object({
  sender: z.string().trim().toLowerCase().pipe(z.email({ message: "The sender must be an email address, for example name@example.com." })),
  recipient: z.string().trim().toLowerCase().pipe(z.email({ message: "The receiving inbox must be an email address, for example name@example.com." })),
});

function requireAdmin(actor: Actor): void {
  if (actor.role !== "admin") throw new UserError("Only the IT administrator can change the email settings.");
}

async function readOverrides(deps: Pick<Deps, "db">): Promise<{ sender: string | null; recipient: string | null }> {
  const rows = await deps.db.appSetting.findMany({ where: { key: { in: [EMAIL_SETTING_KEYS.sender, EMAIL_SETTING_KEYS.recipient] } } });
  const value = (key: string): string | null => rows.find((row) => row.key === key)?.value ?? null;
  return { sender: value(EMAIL_SETTING_KEYS.sender), recipient: value(EMAIL_SETTING_KEYS.recipient) };
}

async function describe(deps: Pick<Deps, "emailIdentities">, override: string | null, fromStack: string | null): Promise<AddressSetting> {
  const address = override ?? fromStack;
  let status: AddressSetting["status"] = "not_checked";
  let statusProblem: string | null = null;
  if (address) {
    try {
      status = await deps.emailIdentities.status(address);
    } catch (error) {
      status = "unknown";
      statusProblem = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
  }
  return { address, fromStack, changedInApp: override !== null, status, statusProblem };
}

export async function getEmailSettings(deps: Pick<Deps, "db" | "config" | "emailIdentities">): Promise<EmailSettingsView> {
  const overrides = await readOverrides(deps);
  const notifier = deps.config.notifier;
  const stackSender = notifier.kind === "ses" ? notifier.fromAddress : null;
  const stackRecipient = notifier.kind === "ses" ? notifier.testRecipient : null;
  return {
    sending: notifier.kind === "ses" ? "ses" : "outbox",
    sender: await describe(deps, overrides.sender, stackSender),
    recipient: await describe(deps, overrides.recipient, stackRecipient),
  };
}

/**
 * Changes the sender and the receiving inbox. Takes effect for the next email; no redeploy. An address SES has not verified
 * is still saved (the page then says emails will fail until it is verified), because verification is a separate click.
 * Every change is in the audit log with the old and the new address.
 */
export async function saveEmailSettings(deps: Pick<Deps, "db" | "clock" | "config">, actor: Actor, input: { sender: string; recipient: string }): Promise<{ changed: number }> {
  requireAdmin(actor);
  const parsed = EmailInput.safeParse(input);
  if (!parsed.success) throw new UserError(parsed.error.issues.map((issue) => issue.message).join(" "));
  const notifier = deps.config.notifier;
  const current = await readOverrides(deps);
  const before = {
    sender: current.sender ?? (notifier.kind === "ses" ? notifier.fromAddress : null),
    recipient: current.recipient ?? (notifier.kind === "ses" ? notifier.testRecipient : null),
  };

  let changed = 0;
  for (const field of ["sender", "recipient"] as const) {
    const value = parsed.data[field];
    if (value === before[field]) continue;
    await deps.db.appSetting.upsert({ where: { key: EMAIL_SETTING_KEYS[field] }, create: { key: EMAIL_SETTING_KEYS[field], value }, update: { value } });
    await recordAudit(deps, {
      actor,
      action: "email_settings_changed",
      entityType: "system",
      entityId: EMAIL_SETTING_KEYS[field],
      field,
      oldValue: before[field],
      newValue: value,
      summary: `${actor.name} changed the ${field === "sender" ? "sender" : "receiving inbox"} address from ${before[field] ?? "(none)"} to ${value}.`,
    });
    changed++;
  }
  return { changed };
}

/** Forgets the addresses changed in the app, so the stack's SenderEmail and DemoInbox apply again. */
export async function revertToStackAddresses(deps: Pick<Deps, "db" | "clock" | "config">, actor: Actor): Promise<void> {
  requireAdmin(actor);
  const current = await readOverrides(deps);
  const notifier = deps.config.notifier;
  for (const field of ["sender", "recipient"] as const) {
    if (current[field] === null) continue;
    await deps.db.appSetting.delete({ where: { key: EMAIL_SETTING_KEYS[field] } });
    const stack = notifier.kind === "ses" ? (field === "sender" ? notifier.fromAddress : notifier.testRecipient) : null;
    await recordAudit(deps, {
      actor,
      action: "email_settings_changed",
      entityType: "system",
      entityId: EMAIL_SETTING_KEYS[field],
      field,
      oldValue: current[field],
      newValue: stack,
      summary: `${actor.name} went back to the stack's ${field === "sender" ? "sender" : "receiving inbox"} address (${stack ?? "none on this computer"}).`,
    });
  }
}

/** Asks Amazon SES to email the verification link to an address. Nothing is sent from or to it until someone clicks the link. */
export async function requestEmailVerification(deps: Pick<Deps, "db" | "clock" | "emailIdentities">, actor: Actor, address: string): Promise<string> {
  requireAdmin(actor);
  const parsed = z.email().safeParse(address.trim().toLowerCase());
  if (!parsed.success) throw new UserError("That is not an email address.");
  if (deps.emailIdentities.kind === "none") throw new UserError("This computer does not send email (Outbox only), so there is nothing to verify here. Do this on the AWS app.");
  let result: Awaited<ReturnType<Deps["emailIdentities"]["requestVerification"]>>;
  try {
    result = await deps.emailIdentities.requestVerification(parsed.data);
  } catch (error) {
    throw new UserError(error instanceof Error ? error.message : String(error));
  }
  if (result === "sent") {
    await recordAudit(deps, {
      actor,
      action: "email_verification_requested",
      entityType: "system",
      entityId: parsed.data,
      summary: `${actor.name} asked Amazon SES to send a verification email to ${parsed.data}.`,
    });
    return `Amazon SES sent a verification email to ${parsed.data}. Click the link in it (check spam), then refresh this page.`;
  }
  return result === "already_verified"
    ? `${parsed.data} is already verified: SES can use it.`
    : `SES already sent a verification email to ${parsed.data}. Click the link in it (check spam). It expires after 24 hours.`;
}
