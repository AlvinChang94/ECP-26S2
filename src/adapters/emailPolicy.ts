import { z } from "zod";
import type { Db } from "./db";

export const SES_SIMULATOR = "success@simulator.amazonses.com";
export const EMAIL_SETTINGS_PREFIX = "email.";
export const EMAIL_SETTING_KEYS = { sender: "email.sender", recipient: "email.recipient" } as const;
export const EMAIL_ROUTE_PREFIX = "email.route.";
export const emailRouteKey = (address: string) => EMAIL_ROUTE_PREFIX + address.trim().toLowerCase();

const approvedSender = "email.approved.sender";
const approvedInbox = "email.approved.inbox";
const identity = z.string().trim().toLowerCase().max(191).pipe(z.email()).refine(value => value !== SES_SIMULATOR);
const policySchema = z.strictObject({ sender: identity, inbox: identity });

// The release supplies the two identities covered by the IAM policy. Only
// initialize missing preferences. Never reset an administrator's saved choices.
export async function syncEmailPolicy(db: Db, input: unknown) {
  const { sender, inbox } = policySchema.parse(input);
  await db.$transaction([
    db.appSetting.upsert({ where: { key: approvedSender }, create: { key: approvedSender, value: sender }, update: { value: sender } }),
    db.appSetting.upsert({ where: { key: approvedInbox }, create: { key: approvedInbox, value: inbox }, update: { value: inbox } }),
    db.appSetting.upsert({ where: { key: EMAIL_SETTING_KEYS.sender }, create: { key: EMAIL_SETTING_KEYS.sender, value: sender }, update: {} }),
    db.appSetting.upsert({ where: { key: EMAIL_SETTING_KEYS.recipient }, create: { key: EMAIL_SETTING_KEYS.recipient, value: SES_SIMULATOR }, update: {} }),
  ]);
}

// One consistent snapshot for the settings page, worker and preflight checks.
export async function readEmailPolicy(db: Pick<Db, "appSetting">) {
  const rows = await db.appSetting.findMany({ where: { key: { startsWith: EMAIL_SETTINGS_PREFIX } } });
  const values = new Map(rows.map(row => [row.key, row.value]));
  const parsed = policySchema.safeParse({ sender: values.get(approvedSender), inbox: values.get(approvedInbox) });
  const allowed = parsed.success ? {
    sender: [...new Set([parsed.data.sender, parsed.data.inbox])],
    recipient: [SES_SIMULATOR, parsed.data.inbox],
  } : null;
  const routes = new Map(rows.filter(row => row.key.startsWith(EMAIL_ROUTE_PREFIX)).map(row => [row.key, row.value]));
  return {
    allowed, routes,
    sender: values.get(EMAIL_SETTING_KEYS.sender) ?? null,
    recipient: values.get(EMAIL_SETTING_KEYS.recipient) ?? null,
  };
}

export async function usesSimulatorOnly(db: Pick<Db, "appSetting">) {
  const policy = await readEmailPolicy(db);
  return !!policy.allowed && policy.recipient === SES_SIMULATOR &&
    [...policy.routes.values()].every(address => address === SES_SIMULATOR);
}
