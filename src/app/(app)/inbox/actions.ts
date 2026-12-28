// What: server actions of the Inbox and document pages: confirm a document's type, remove a document.
// Who calls it: the forms on /inbox and /documents/[id].
// To extend: keep actions thin: read the form, call one service inside runAction(), nothing else.
"use server";

import { formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { confirmDocumentType, parseDocumentType, pathForRoute, removeDocument } from "@/services/intake";

/**
 * Staff review or enter values from the PDF. They are recorded as edits
 * with the person's name, then the type is confirmed and the document routed using them. Empty boxes are left out.
 */
export async function typeValuesAction(formData: FormData): Promise<void> {
  const member = await requireArea("inbox");
  const documentId = formText(formData, "documentId");
  await runAction(`/documents/${documentId}`, async () => {
    const type = parseDocumentType(formText(formData, "type"));
    const typedValues: Record<string, string> = Object.create(null);
    for (const [name, value] of formData.entries()) {
      if (name.startsWith("field:") && typeof value === "string" && value.trim() !== "") typedValues[name.slice("field:".length)] = value.trim();
    }
    const deps = await getDeps();
    const route = await confirmDocumentType(deps, actorOf(member), documentId, type, { typedValues });
    return { goTo: pathForRoute(documentId, route, actorOf(member), deps.config.roleAccess) };
  });
}

/** A person confirms or changes the type. Only then is the document routed. */
export async function confirmTypeAction(formData: FormData): Promise<void> {
  const member = await requireArea("inbox");
  const documentId = formText(formData, "documentId");
  await runAction(`/documents/${documentId}`, async () => {
    const type = parseDocumentType(formText(formData, "type"));
    const deps = await getDeps();
    const route = await confirmDocumentType(deps, actorOf(member), documentId, type);
    return { goTo: pathForRoute(documentId, route, actorOf(member), deps.config.roleAccess) };
  });
}

/** Removes an incorrect upload. The service refuses what can no longer be undone. */
export async function removeDocumentAction(formData: FormData): Promise<void> {
  const member = await requireArea("inbox");
  await runAction("/inbox", async () => {
    const result = await removeDocument(await getDeps(), actorOf(member), formText(formData, "documentId"));
    return {
      goTo: "/inbox",
      notice: `${result.fileName} was removed${result.deletedOrderNo ? `, and with it ${result.deletedOrderNo}` : ""}. You can upload it again.`,
    };
  });
}
