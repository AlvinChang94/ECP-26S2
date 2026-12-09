// What: the sender and receiving (demo inbox) email addresses, and which inbox receives each person's email: read, change, revert, and ask SES to verify.
// Who calls it: the Email settings page (/settings), used by the IT administrator only. SesNotifier reads the same settings for every email.
// To extend: another system setting would follow the same pattern: an AppSetting key, an admin-only save with an audit entry, a page section.
import { z } from "zod";
import type { IdentityStatus } from "@/adapters/emailIdentities";
import { EMAIL_ROUTE_PREFIX, EMAIL_SETTING_KEYS, emailRouteKey } from "@/adapters/sesNotifier";
import { ROLE_LABELS } from "@/domain/audit";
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

// ------------------------------------------------------------------------------------- one inbox per person

export type PersonRoute = {
  /** The person's address in the staff file (made up), which identifies them in every message. */
  staffAddress: string;
  name: string;
  roleLabel: string;
  /** The real inbox that receives their email, or null: then it goes to the receiving inbox. */
  deliverTo: string | null;
  status: IdentityStatus | "unknown" | null;
};

/** Every staff member plus the warehouse, with where their email really goes. Customers and vendors always use the receiving inbox. */
export async function listPersonRoutes(deps: Pick<Deps, "db" | "navision" | "emailIdentities">): Promise<PersonRoute[]> {
  const directory = await deps.navision.getStaffDirectory();
  const people = [
    ...directory.staff.map((member) => ({
      staffAddress: member.email,
      name: member.name,
      roleLabel: member.id === directory.standInId ? `${ROLE_LABELS[member.role]} (stand-in)` : ROLE_LABELS[member.role],
    })),
    { staffAddress: directory.warehouseContact.email, name: directory.warehouseContact.name, roleLabel: "Warehouse" },
  ];
  const rows = await deps.db.appSetting.findMany({ where: { key: { startsWith: EMAIL_ROUTE_PREFIX } } });
  const statusOf = new Map<string, PersonRoute["status"]>();
  const routes: PersonRoute[] = [];
  for (const person of people) {
    const deliverTo = rows.find((row) => row.key === emailRouteKey(person.staffAddress))?.value ?? null;
    if (deliverTo && !statusOf.has(deliverTo)) {
      try {
        statusOf.set(deliverTo, await deps.emailIdentities.status(deliverTo));
      } catch {
        statusOf.set(deliverTo, "unknown");
      }
    }
    routes.push({ ...person, deliverTo, status: deliverTo ? (statusOf.get(deliverTo) ?? null) : null });
  }
  return routes;
}

/**
 * Sets where each person's email goes. Blank means "the receiving inbox". Several people may share one inbox (duplicates allowed).
 * Only staff-file addresses can be routed, and every change is audited with the old and new inbox.
 */
export async function savePersonRoutes(
  deps: Pick<Deps, "db" | "clock" | "navision">,
  actor: Actor,
  entries: { staffAddress: string; deliverTo: string }[],
): Promise<{ changed: number }> {
  requireAdmin(actor);
  const directory = await deps.navision.getStaffDirectory();
  const known = new Map([...directory.staff.map((member) => [member.email.toLowerCase(), member.name] as const), [directory.warehouseContact.email.toLowerCase(), directory.warehouseContact.name] as const]);
  const problems: string[] = [];
  const cleaned = entries.map((entry) => {
    const staffAddress = entry.staffAddress.trim().toLowerCase();
    const deliverTo = entry.deliverTo.trim().toLowerCase();
    if (!known.has(staffAddress)) problems.push(`${entry.staffAddress} is not in the staff file.`);
    if (deliverTo && !z.email().safeParse(deliverTo).success) problems.push(`"${entry.deliverTo}" (for ${known.get(staffAddress) ?? staffAddress}) is not an email address.`);
    return { staffAddress, deliverTo: deliverTo || null };
  });
  if (problems.length > 0) throw new UserError(problems.join(" "));

  let changed = 0;
  for (const entry of cleaned) {
    const key = emailRouteKey(entry.staffAddress);
    const before = (await deps.db.appSetting.findUnique({ where: { key } }))?.value ?? null;
    if (before === entry.deliverTo) continue;
    if (entry.deliverTo) await deps.db.appSetting.upsert({ where: { key }, create: { key, value: entry.deliverTo }, update: { value: entry.deliverTo } });
    else await deps.db.appSetting.delete({ where: { key } });
    const name = known.get(entry.staffAddress) ?? entry.staffAddress;
    await recordAudit(deps, {
      actor,
      action: "email_settings_changed",
      entityType: "system",
      entityId: key,
      field: `deliverTo:${entry.staffAddress}`,
      oldValue: before,
      newValue: entry.deliverTo,
      summary: `${actor.name} set ${name}'s email to go to ${entry.deliverTo ?? "the receiving inbox"} (was ${before ?? "the receiving inbox"}).`,
    });
    changed++;
  }
  return { changed };
}
