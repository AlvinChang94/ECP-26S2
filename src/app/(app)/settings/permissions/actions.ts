"use server";

import { formNumber, formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { changeRole, createRole, savePermissions } from "@/services/staffAdmin";
import { getDeps } from "@/services/deps";

const path = "/settings/permissions";

export async function updatePermissions(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction(path, async () => {
    const ids = form.getAll("roleId").map(String);
    const areas = Object.fromEntries(ids.map(id => [id, form.getAll(id)]));
    const revisions = Object.fromEntries(ids.map(id => [id, formNumber(form, "revision." + id) ?? 0]));
    await savePermissions(await getDeps(), actor, areas, revisions);
    return { notice: "Role permissions saved. Changes apply on the next request." };
  });
}

export async function addRole(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction(path, async () => {
    const workflow = formText(form, "workflow");
    const restricted = formText(form, "initial") === "restricted";
    await createRole(await getDeps(), actor, { name: formText(form, "name"), workflow,
      areas: restricted ? workflow === "admin" ? ["settings"] : ["outbox"] : undefined });
    return { notice: "Role created. Review its permissions before assigning users." };
  });
}

export async function editRole(form: FormData) {
  const actor = actorOf(await requireArea("settings"));
  await runAction(path, async () => {
    const target = { id: formText(form, "id"), revision: formNumber(form, "revision") ?? 0 };
    const remove = formText(form, "action") === "delete";
    await changeRole(await getDeps(), actor, target, remove ? "delete" : { name: formText(form, "name") });
    return { notice: remove ? "Role deleted." : "Role renamed." };
  });
}
