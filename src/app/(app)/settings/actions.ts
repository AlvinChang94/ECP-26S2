// What: server actions for the Email settings page: save the two addresses, go back to the stack's, ask SES to verify an address.
// Who calls it: the forms on /settings. Only the IT administrator reaches them (requireArea("settings") and the service checks the role again).
// To extend: the rules are in src/services/emailSettings.ts; keep this file to reading the form and calling the service.
"use server";

import { formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { requestEmailVerification, revertToStackAddresses, saveEmailSettings, savePersonRoutes } from "@/services/emailSettings";

export async function saveEmailSettingsAction(formData: FormData): Promise<void> {
  const persona = await requireArea("settings");
  await runAction("/settings", async () => {
    const { changed } = await saveEmailSettings(await getDeps(), actorOf(persona), {
      sender: formText(formData, "sender"),
      recipient: formText(formData, "recipient"),
    });
    return { notice: changed === 0 ? "Nothing changed." : "Saved. The next email uses the new address. Check below that SES has verified it." };
  });
}

export async function revertToStackAddressesAction(): Promise<void> {
  const persona = await requireArea("settings");
  await runAction("/settings", async () => {
    await revertToStackAddresses(await getDeps(), actorOf(persona));
    return { notice: "The stack's addresses apply again." };
  });
}

export async function requestVerificationAction(formData: FormData): Promise<void> {
  const persona = await requireArea("settings");
  await runAction("/settings", async () => ({
    notice: await requestEmailVerification(await getDeps(), actorOf(persona), formText(formData, "address")),
  }));
}

/** Saves the "Deliver to" column: one row per person, blank for the receiving inbox. */
export async function savePersonRoutesAction(formData: FormData): Promise<void> {
  const persona = await requireArea("settings");
  const staffAddresses = formData.getAll("staffAddress").map(String);
  const deliverTo = formData.getAll("deliverTo").map(String);
  await runAction("/settings", async () => {
    const { changed } = await savePersonRoutes(
      await getDeps(),
      actorOf(persona),
      staffAddresses.map((staffAddress, index) => ({ staffAddress, deliverTo: deliverTo[index] ?? "" })),
    );
    return { notice: changed === 0 ? "Nothing changed." : `Saved ${changed} change${changed === 1 ? "" : "s"}. Verify any new inbox below before it can receive email.` };
  });
}
