import { z } from "zod";
import { LOW_CONFIDENCE_THRESHOLD } from "./documents";
import { DEFAULT_CURRENCY } from "./money";
import { DEFAULT_TIME_ZONE } from "./time";
import { REMINDER_SCHEDULE, type ReminderStep } from "./spr/stateMachine";

export const timeZones = [...new Set(["UTC", ...Intl.supportedValuesOf("timeZone")])];
export const currencies = Intl.supportedValuesOf("currency");

const hours = z.number().int().min(1).max(8760);
const unique = (values: unknown[]) => new Set(values).size === values.length;
export const operationsSchema = z.strictObject({
  timeZone: z.string().refine(zone => timeZones.includes(zone), "Choose a listed time zone."),
  fallbackCurrency: z.string().refine(code => currencies.includes(code), "Choose a listed currency."),
  approvalLinkTtlHours: z.number().int().min(1).max(720),
  sprReminderHours: z.array(hours).max(12).refine(unique, "Use distinct reminder hours."),
  sprEscalationHours: hours,
  sprLapseHours: hours,
  vendorPaymentReminderDays: z.array(z.number().int().min(0).max(365)).max(12).refine(unique, "Use distinct vendor reminder days."),
  confidenceThreshold: z.number().int().min(0).max(100),
  maxUploadMiB: z.number().int().min(1).max(25),
  maxPdfPages: z.number().int().min(1).max(100),
  idleTimeoutMinutes: z.number().int().min(1).max(1440),
}).refine(s => !s.sprReminderHours.includes(s.sprEscalationHours),
  "A reminder and handover cannot run at the same hour.")
  .refine(s => s.sprLapseHours > Math.max(s.sprEscalationHours, ...s.sprReminderHours),
    "Check for expired links after the handover and all reminders.");
export type Operations = z.infer<typeof operationsSchema>;

export const operationDefaults: Operations = {
  timeZone: DEFAULT_TIME_ZONE, fallbackCurrency: DEFAULT_CURRENCY, approvalLinkTtlHours: 48,
  sprReminderHours: REMINDER_SCHEDULE.filter(s => s.kind === "reminder").map(s => s.afterHours),
  sprEscalationHours: REMINDER_SCHEDULE.find(s => s.kind === "escalate")!.afterHours,
  sprLapseHours: REMINDER_SCHEDULE.find(s => s.kind === "lapse_check")!.afterHours,
  vendorPaymentReminderDays: [3, 1], confidenceThreshold: LOW_CONFIDENCE_THRESHOLD * 100,
  maxUploadMiB: 15, maxPdfPages: 24, idleTimeoutMinutes: 15,
};

export function sprSchedule(settings: Operations): ReminderStep[] {
  const steps: ReminderStep[] = [
    ...settings.sprReminderHours.map(afterHours => ({ afterHours, kind: "reminder" as const })),
    { afterHours: settings.sprEscalationHours, kind: "escalate" },
    { afterHours: settings.sprLapseHours, kind: "lapse_check" },
  ];
  return steps.sort((a, b) => a.afterHours - b.afterHours);
}
