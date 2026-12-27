"use server";

import { formNumber, formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { saveOperations } from "@/services/applicationSettings";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";

function intervals(form: FormData, key: string) {
  if (!form.has(key)) throw new UserError("The form is incomplete. Reload this page.");
  const text = formText(form, key);
  if (!text) return [];
  if (!/^\d+(?:\s*,\s*\d+)*$/.test(text)) throw new UserError("Enter whole numbers separated by commas.");
  return text.split(",").map(Number);
}

export async function updateOperations(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction("/settings/operations", async () => {
    await saveOperations(await getDeps(), actor, {
      timeZone: formText(form, "timeZone"),
      fallbackCurrency: formText(form, "fallbackCurrency"),
      approvalLinkTtlHours: formNumber(form, "approvalLinkTtlHours"),
      sprReminderHours: intervals(form, "sprReminderHours"),
      sprEscalationHours: formNumber(form, "sprEscalationHours"),
      sprLapseHours: formNumber(form, "sprLapseHours"),
      vendorPaymentReminderDays: intervals(form, "vendorPaymentReminderDays"),
      confidenceThreshold: formNumber(form, "confidenceThreshold"),
      maxUploadMiB: formNumber(form, "maxUploadMiB"),
      maxPdfPages: formNumber(form, "maxPdfPages"),
      idleTimeoutMinutes: formNumber(form, "idleTimeoutMinutes"),
    });
    return { notice: "Business settings saved. Existing approval deadlines are unchanged." };
  });
}
