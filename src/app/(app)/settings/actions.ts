"use server";

import { formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { resetEmailSettings, saveEmailSettings, savePersonRoutes } from "@/services/emailSettings";

export async function saveEmailSettingsAction(formData: FormData): Promise<void> {
  const member = await requireArea("settings");
  await runAction("/settings", async () => {
    const { changed } = await saveEmailSettings(await getDeps(), actorOf(member), {
      sender: formText(formData, "sender"),
      recipient: formText(formData, "recipient"),
    });
    return { notice: changed === 0 ? "Nothing changed." : "Saved. The next email uses the new address." };
  });
}

export async function resetEmailSettingsAction(): Promise<void> {
  const member = await requireArea("settings");
  await runAction("/settings", async () => {
    await resetEmailSettings(await getDeps(), actorOf(member));
    return { notice: "Email defaults restored. Staff routes are unchanged." };
  });
}

/** Saves the "Deliver to" column: one row per person, blank for the receiving inbox. */
export async function savePersonRoutesAction(formData: FormData): Promise<void> {
  const member = await requireArea("settings");
  const staffAddresses = formData.getAll("staffAddress").map(String);
  const deliverTo = formData.getAll("deliverTo").map(String);
  await runAction("/settings", async () => {
    const { changed } = await savePersonRoutes(
      await getDeps(),
      actorOf(member),
      staffAddresses.map((staffAddress, index) => ({ staffAddress, deliverTo: deliverTo[index] ?? "" })),
    );
    return { notice: changed === 0 ? "Nothing changed." : `Saved ${changed} change${changed === 1 ? "" : "s"}. New messages use the updated routes.` };
  });
}
