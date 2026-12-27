import { z } from "zod";
import type { IdentityStatus } from "@/adapters/emailIdentities";
import { EMAIL_SETTING_KEYS, emailRouteKey, readEmailPolicy, SES_SIMULATOR } from "@/adapters/emailPolicy";
import { ROLE_LABELS, type Actor } from "@/domain/audit";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat, UserError } from "./errors";

type EmailDeps = Pick<Deps, "db" | "config" | "emailIdentities">;
type EditDeps = EmailDeps & Pick<Deps, "clock">;
type Addresses = { sender: string; recipient: string };
type Status = IdentityStatus | "simulator" | "unknown";
export type AddressSetting = { address: string | null; changedInApp: boolean; status: Status };

const address = z.string().trim().toLowerCase().max(191).pipe(z.email());
const fields = ["sender", "recipient"] as const;

function requireAdmin(actor: Actor) {
  requireThat(actor.role === "admin", "Only the IT administrator can change the email settings.");
}

async function status(deps: EmailDeps, value: string | null): Promise<Status> {
  if (!value) return "not_checked";
  if (value === SES_SIMULATOR) return "simulator";
  return deps.emailIdentities.status(value).catch(() => "unknown" as const);
}

async function checkVerified(deps: EmailDeps, addresses: string[]) {
  for (const value of new Set(addresses)) {
    const state = await status(deps, value);
    requireThat(state === "verified" || state === "simulator", "SES could not confirm this address. Check the verified identities and try again.");
  }
}

async function snapshot(deps: EmailDeps) {
  const policy = await readEmailPolicy(deps.db);
  const ses = deps.config.notifier.kind === "ses";
  requireThat(!ses || policy.allowed, "No approved SES identities are available. Check the deployment.");
  const allowed = ses ? policy.allowed : null;
  const defaults = { sender: allowed?.sender[0] ?? null, recipient: allowed ? SES_SIMULATOR : null };
  return { ...policy, allowed, defaults };
}

export async function getEmailSettings(deps: EmailDeps) {
  const policy = await snapshot(deps);
  async function describe(field: keyof Addresses): Promise<AddressSetting> {
    const value = policy[field];
    return { address: value, changedInApp: value !== policy.defaults[field], status: await status(deps, value) };
  }
  const [sender, recipient] = await Promise.all(fields.map(describe));
  return { sending: deps.config.notifier.kind, allowed: policy.allowed, sender, recipient };
}

export async function saveEmailSettings(deps: EditDeps, actor: Actor, input: Addresses) {
  return updateAddresses(deps, actor, input);
}

export async function resetEmailSettings(deps: EditDeps, actor: Actor) {
  return updateAddresses(deps, actor, null);
}

async function updateAddresses(deps: EditDeps, actor: Actor, input: Addresses | null) {
  requireAdmin(actor);
  const { allowed, defaults } = await snapshot(deps);
  const next = { ...defaults };
  if (input) {
    for (const field of fields) {
      const parsed = address.safeParse(input[field]);
      requireThat(parsed.success, field === "sender" ? "The sender must be an email address." : "The receiving inbox must be an email address.");
      requireThat(!allowed || allowed[field].includes(parsed.data), "Choose an approved SES sender and receiving inbox.");
      next[field] = parsed.data;
    }
  }
  if (allowed) await checkVerified(deps, [next.sender!, next.recipient!]);
  return deps.db.$transaction(async db => {
    const before = await readEmailPolicy(db);
    let changed = 0;
    for (const field of fields) {
      const value = next[field];
      if (value === before[field]) continue;
      const key = EMAIL_SETTING_KEYS[field];
      if (value) await db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
      else await db.appSetting.deleteMany({ where: { key } });
      const label = field === "sender" ? "sender" : "receiving inbox";
      await recordAudit({ db, clock: deps.clock }, {
        actor, action: "email_settings_changed", entityType: "system", entityId: key, field,
        oldValue: before[field], newValue: value,
        summary: actor.name + " changed the " + label + " address from " + (before[field] ?? "(none)") + " to " + (value ?? "(none)") + ".",
      });
      changed++;
    }
    return { changed };
  });
}

async function contacts(deps: Pick<Deps, "navision">) {
  const directory = await deps.navision.getStaffDirectory();
  return [
    ...directory.staff.map(member => ({
      staffAddress: member.email.toLowerCase(), name: member.name,
      roleLabel: (member.roleName ?? ROLE_LABELS[member.role]) + (member.id === directory.standInId ? " (stand-in)" : ""),
    })),
    { staffAddress: directory.warehouseContact.email.toLowerCase(), name: directory.warehouseContact.name, roleLabel: "Warehouse" },
  ];
}

export async function listPersonRoutes(deps: EmailDeps & Pick<Deps, "navision">) {
  const [people, { routes }] = await Promise.all([contacts(deps), readEmailPolicy(deps.db)]);
  const statuses = new Map<string, Promise<Status>>();
  return Promise.all(people.map(async person => {
    const deliverTo = routes.get(emailRouteKey(person.staffAddress)) ?? null;
    if (deliverTo && !statuses.has(deliverTo)) statuses.set(deliverTo, status(deps, deliverTo));
    return { ...person, deliverTo, status: deliverTo ? await statuses.get(deliverTo) : null };
  }));
}

export async function savePersonRoutes(deps: EditDeps & Pick<Deps, "navision">, actor: Actor,
  entries: { staffAddress: string; deliverTo: string }[]) {
  requireAdmin(actor);
  const [people, { allowed }] = await Promise.all([contacts(deps), snapshot(deps)]);
  const known = new Map(people.map(person => [person.staffAddress, person.name]));
  const cleaned = new Map<string, string | null>();
  for (const entry of entries) {
    const staff = entry.staffAddress.trim().toLowerCase();
    if (!known.has(staff)) throw new UserError("An address is not in the staff file.");
    requireThat(!cleaned.has(staff), "A staff address was submitted more than once.");
    const value = entry.deliverTo.trim().toLowerCase();
    requireThat(!value || address.safeParse(value).success, "A delivery address is not an email address.");
    requireThat(!value || !allowed || allowed.recipient.includes(value), "Choose only approved SES inboxes.");
    cleaned.set(staff, value || null);
  }
  if (allowed) await checkVerified(deps, [...cleaned.values()].filter((value): value is string => !!value));

  return deps.db.$transaction(async db => {
    const { routes } = await readEmailPolicy(db);
    let changed = 0;
    for (const [staff, value] of cleaned) {
      const key = emailRouteKey(staff);
      const before = routes.get(key) ?? null;
      if (before === value) continue;
      if (value) await db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
      else await db.appSetting.deleteMany({ where: { key } });
      await recordAudit({ db, clock: deps.clock }, {
        actor, action: "email_settings_changed", entityType: "system", entityId: key, field: "deliverTo:" + staff,
        oldValue: before, newValue: value,
        summary: actor.name + " set " + known.get(staff) + "'s email to go to " + (value ?? "the receiving inbox") + " (was " + (before ?? "the receiving inbox") + ").",
      });
      changed++;
    }
    return { changed };
  });
}
