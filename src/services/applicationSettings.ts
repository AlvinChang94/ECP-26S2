import { z } from "zod";
import { operationDefaults, operationsSchema } from "@/domain/operations";
import { checkedAreas } from "./roleAccess";
import { aiDefaults, aiPreferences, resolveAi } from "@/adapters/aiConfig";
import { workflowDefaults, type AppConfig } from "@/adapters/config";
import type { Db } from "@/adapters/db";
import { createAiReader } from "@/adapters/extractor/llm/providers";
import type { Actor } from "@/domain/audit";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { KEY_PREFIX, resolveCredentials } from "./credentials";
import { requireThat, UserError } from "./errors";

export const SETTINGS_PREFIX = "application.";
export const settingsSchema = aiPreferences.extend({
  showMargin: z.boolean(),
  documentAlertWindowHours: z.number().int().min(1).max(720),
  shipDateAlertDays: z.number().int().min(0).max(60),
  latePaymentAfterDays: z.number().int().min(1).max(90),
  suggestedShipLeadDays: z.number().int().min(0).max(90),
});
export type ApplicationSettings = z.infer<typeof settingsSchema>;

export function settingsOf(config: AppConfig): ApplicationSettings {
  const { showMargin, documentAlertWindowHours, shipDateAlertDays, latePaymentAfterDays, suggestedShipLeadDays } = config;
  return { ...config.ai.preferences, showMargin, documentAlertWindowHours, shipDateAlertDays, latePaymentAfterDays, suggestedShipLeadDays };
}

async function load(db: Pick<Db, "appSetting">) {
  const rows = await db.appSetting.findMany({ where: { key: { startsWith: SETTINGS_PREFIX } } });
  const saved = Object.fromEntries(rows.filter(row => !row.key.startsWith(KEY_PREFIX)).map(row => [row.key.slice(SETTINGS_PREFIX.length), JSON.parse(row.value)]));
  const values = { ...aiDefaults, ...workflowDefaults, ...operationDefaults, ...saved };
  const pick = (defaults: object) => Object.fromEntries(Object.keys(defaults).map(key => [key, values[key as keyof typeof values]]));
  const application = settingsSchema.parse(pick({ ...aiDefaults, ...workflowDefaults }));
  const operations = operationsSchema.parse(pick(operationDefaults));
  return { application, operations, rows };
}

// Background delivery needs the current business schedule without resolving provider credentials.
export async function getOperations(db: Pick<Db, "appSetting">) {
  return (await load(db)).operations;
}

// Apply a snapshot to one request or queue message, never to the shared DB pool.
export async function withApplicationSettings(deps: Deps): Promise<Deps> {
  const [{ application: values, operations, rows }, roles] = await Promise.all([
    load(deps.db), deps.db.accessRole.findMany({ select: { id: true, workflow: true, areas: true } }),
  ]);
  const roleAccess = Object.fromEntries(roles.map(role => [role.id, checkedAreas(role.workflow, JSON.parse(role.areas))]));
  const { showMargin, documentAlertWindowHours, shipDateAlertDays, latePaymentAfterDays, suggestedShipLeadDays, ...preferences } = values;
  const ai = { ...deps.config.ai, ...await resolveCredentials(deps, rows), preferences };
  const config = { ...deps.config, ...operations, roleAccess, ai, showMargin, documentAlertWindowHours, shipDateAlertDays, latePaymentAfterDays, suggestedShipLeadDays };
  return { ...deps, config, llm: resolveAi(ai).ready && preferences.reminders ? createAiReader(deps.db, ai) : null };
}

export async function saveApplicationSettings(deps: Deps, actor: Actor, input: unknown) {
  requireThat(actor.role === "admin", "Only an IT administrator can change application settings.");
  const parsed = settingsSchema.safeParse(input);
  requireThat(parsed.success, "Check the model IDs and the allowed ranges for each setting.");
  const next = parsed.data;
  if (next.provider === "anthropic" || next.provider === "openai") {
    requireThat(deps.config.ai.key(next.provider), "Configure the selected provider’s API key in Settings first.");
  }
  return persist(deps, actor, next);
}

export async function saveOperations(deps: Deps, actor: Actor, input: unknown) {
  requireThat(actor.role === "admin", "Only an IT administrator can change business settings.");
  const parsed = operationsSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UserError(issue.code === "custom" ? issue.message : "Check the values and limits for each business setting.");
  }
  const next = parsed.data;
  next.sprReminderHours.sort((a, b) => a - b);
  next.vendorPaymentReminderDays.sort((a, b) => b - a);
  return persist(deps, actor, next);
}

export { savePermissions } from "./staffAdmin";

// Separate fields fit the MySQL setting column and prevent one form from overwriting another.
async function persist(deps: Deps, actor: Actor, next: Record<string, unknown>) {
  await deps.db.$transaction(async db => {
    const { application, operations, rows } = await load(db);
    const previous: Record<string, unknown> = { ...application, ...operations };
    for (const field of Object.keys(next)) {
      const key = SETTINGS_PREFIX + field;
      // Save the entire form, including choices equal to today's defaults.
      const changed = JSON.stringify(previous[field]) !== JSON.stringify(next[field]);
      if (!changed && rows.some(row => row.key === key)) continue;
      const value = JSON.stringify(next[field]);
      await db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
      if (!changed) continue;
      await recordAudit({ db, clock: deps.clock }, {
        actor, action: "application_settings_changed", entityType: "system", entityId: key, field,
        oldValue: String(previous[field]), newValue: String(next[field]),
        summary: actor.name + " changed " + field + " from " + previous[field] + " to " + next[field] + ".",
      });
    }
  });
}
