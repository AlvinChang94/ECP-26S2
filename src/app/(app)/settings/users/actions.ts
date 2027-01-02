"use server";

import { formNumber, formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { addStaff, changeStaff, resetStaffMfa, resetStaffPassword, setApprovers } from "@/services/staffAdmin";

const path = "/settings/users";

function profile(form: FormData) {
  return { name: formText(form, "name"), email: formText(form, "email"), role: formText(form, "role") };
}

export async function addUser(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction(path, async () => {
    const pw = form.get("temporaryPassword");
    await addStaff(await getDeps(), actor, { ...profile(form), username: formText(form, "username"),
      mode: formText(form, "mode"), temporaryPassword: typeof pw === "string" ? pw : undefined });
    return { notice: "User added. No invitation email was sent." };
  });
}

function validTarget(id: string, revision: number) {
  return typeof id === "string" && id.length > 0 && id.length <= 191 && Number.isSafeInteger(revision) && revision >= 1;
}

export async function resetUserMfa(id: string, revision: number, verified: boolean) {
  const actor = actorOf(await requireArea("settings"));
  if (!validTarget(id, revision)) return { error: "Reload the staff directory and try again." };
  if (verified !== true) return { error: "Verify the user's identity first." };
  try {
    const outcome = await resetStaffMfa(await getDeps(), actor, { id, revision });
    if (outcome === "unconfirmed") {
      return { error: "OrderFlow sessions ended, but Cognito did not confirm the reset. Check the account before trying again." };
    }
    return { outcome };
  } catch (error) {
    if (error instanceof UserError) return { error: error.message };
    throw error;
  }
}

// Return the credential only in the private POST response. Never put it in a notice or URL.
export async function resetUserPassword(id: string, revision: number) {
  const actor = actorOf(await requireArea("settings"));
  if (!validTarget(id, revision)) {
    return { error: "Reload the staff directory and try again." };
  }
  try {
    return await resetStaffPassword(await getDeps(), actor, { id, revision });
  } catch (error) {
    if (error instanceof UserError) return { error: error.message };
    throw error;
  }
}

export async function updateUser(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction(path, async () => {
    const target = { id: formText(form, "id"), revision: formNumber(form, "revision") ?? 0 };
    const action = formText(form, "action");
    await changeStaff(await getDeps(), actor, target,
      action === "disable" || action === "enable" || action === "remove" ? action : profile(form));
    return { notice: action === "remove" ? "User removed from OrderFlow. Their Cognito account remains." : "User updated." };
  });
}

export async function routeApprovals(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction(path, async () => {
    await setApprovers(await getDeps(), actor, formText(form, "approverId"), formText(form, "standInId"));
    return { notice: "SPR routing updated." };
  });
}
