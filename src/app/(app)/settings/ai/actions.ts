"use server";

import { formNumber, formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { changeProviderKey } from "@/services/credentials";
import { saveApplicationSettings } from "@/services/applicationSettings";
import { checkProvider } from "@/services/providerCheck";
import { getDeps } from "@/services/deps";

export async function runProviderCheck(revision: string, token: string) {
  const actor = actorOf(await requireArea("settings"));
  await runAction("/settings/ai", async () => {
    await checkProvider(await getDeps(), actor, revision, token);
  });
}

export async function saveSettings(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction("/settings/ai", async () => {
    await saveApplicationSettings(await getDeps(), actor, {
      provider: formText(form, "provider"),
      openaiModel: formText(form, "openaiModel"),
      anthropicModel: formText(form, "anthropicModel"),
      bedrockModel: formText(form, "bedrockModel"),
      dailyCalls: formNumber(form, "dailyCalls"),
      documents: form.has("documents"),
      payments: form.has("payments"),
      mailPdfs: form.has("mailPdfs"),
      reminders: form.has("reminders"),
      showMargin: form.has("showMargin"),
      documentAlertWindowHours: formNumber(form, "documentAlertWindowHours"),
      latePaymentAfterDays: formNumber(form, "latePaymentAfterDays"),
      shipDateAlertDays: formNumber(form, "shipDateAlertDays"),
      suggestedShipLeadDays: formNumber(form, "suggestedShipLeadDays"),
    });
    return { notice: "Settings saved. New requests and queued jobs will use these preferences." };
  });
}

export async function updateKey(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction("/settings/ai", async () => {
    const operation = formText(form, "operation");
    await changeProviderKey(await getDeps(), actor, formText(form, "provider"), operation, formText(form, "secret"));
    return { notice: operation === "save" ? "API key saved in Parameter Store. Test the selected provider to verify access." : "Dashboard key removed." };
  });
}
