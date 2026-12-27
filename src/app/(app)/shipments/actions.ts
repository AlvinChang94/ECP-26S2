// What: server actions for story 5: track a shipment, link a document, request a document, assign, record or reopen a resolution, correct a value.
// Who calls it: the forms on /shipments and /shipments/[shipmentNo].
// To extend: keep each action to "read the form, call one service function". The rules are in src/services/shipments.ts.
"use server";

import { recordArrival } from "@/services/purchasing";
import { formNumber, formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { getDeps } from "@/services/deps";
import { assignShipment, editShipmentDocument, linkDocumentToShipment, recordResolution, reopenFinding, requestDocument, trackShipment } from "@/services/shipments";

export async function trackShipmentAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  await runAction("/shipments", async () => {
    const { shipmentNo, created } = await trackShipment(await getDeps(), actorOf(member), formText(formData, "reference"));
    return { goTo: `/shipments/${shipmentNo}`, notice: created ? `${shipmentNo} is now tracked.` : `${shipmentNo} already tracks this reference.` };
  });
}

export async function linkDocumentAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  await runAction("/shipments", async () => {
    const shipmentNo = await linkDocumentToShipment(await getDeps(), actorOf(member), {
      documentId: formText(formData, "documentId"),
      reference: formText(formData, "reference"),
    });
    return { goTo: `/shipments/${shipmentNo}`, notice: `Document linked to ${shipmentNo}.` };
  });
}

export async function requestDocumentAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  const shipmentNo = formText(formData, "shipmentNo");
  await runAction(`/shipments/${shipmentNo}`, async () => {
    await requestDocument(await getDeps(), actorOf(member), { shipmentNo, reviewVersion: formText(formData, "reviewVersion"), documentKey: formText(formData, "documentKey") });
    return { notice: "Request written to the Outbox and recorded on this shipment." };
  });
}

export async function assignShipmentAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  const shipmentNo = formText(formData, "shipmentNo");
  await runAction(`/shipments/${shipmentNo}`, async () => {
    await assignShipment(await getDeps(), actorOf(member), { shipmentNo, reviewVersion: formText(formData, "reviewVersion"), staffId: formText(formData, "staffId") });
    return { notice: "Assigned. The team member was told through the Outbox." };
  });
}

export async function recordResolutionAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  const shipmentNo = formText(formData, "shipmentNo");
  await runAction(`/shipments/${shipmentNo}`, async () => {
    await recordResolution(await getDeps(), actorOf(member), { shipmentNo, reviewVersion: formText(formData, "reviewVersion"), fingerprint: formText(formData, "fingerprint"), reason: formText(formData, "reason") });
    return { notice: `Resolution recorded by ${member.name}.` };
  });
}

export async function reopenFindingAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  const shipmentNo = formText(formData, "shipmentNo");
  await runAction(`/shipments/${shipmentNo}`, async () => {
    await reopenFinding(await getDeps(), actorOf(member), { shipmentNo, reviewVersion: formText(formData, "reviewVersion"), fingerprint: formText(formData, "fingerprint") });
    return { notice: "The finding is open again." };
  });
}

/** Saves every input named "field:<key>" for one document of the shipment. */
export async function editShipmentDocumentAction(formData: FormData): Promise<void> {
  const member = await requireArea("shipments");
  const shipmentNo = formText(formData, "shipmentNo");
  await runAction(`/shipments/${shipmentNo}`, async () => {
    const changes: { field: string; value: string | null }[] = [];
    for (const [name, value] of formData.entries()) {
      if (name.startsWith("field:") && typeof value === "string") changes.push({ field: name.slice("field:".length), value });
    }
    const changed = await editShipmentDocument(await getDeps(), actorOf(member), { shipmentNo, reviewVersion: formText(formData, "reviewVersion"), documentId: formText(formData, "documentId"), changes });
    return { notice: changed === 0 ? "Nothing was changed." : `Saved ${changed} correction${changed === 1 ? "" : "s"} and checked the shipment again.` };
  });
}

export async function recordArrivalAction(form: FormData): Promise<void> {
  const actor = actorOf(await requireArea("shipments"));
  const shipmentNo = formText(form, "shipmentNo");
  await runAction("/shipments/" + encodeURIComponent(shipmentNo), async () => {
    await recordArrival(await getDeps(), actor, { shipmentNo, itemNo: formText(form, "itemNo"),
      quantity: formNumber(form, "quantity") ?? 0, id: formText(form, "id") });
    return { notice: "Delivery recorded. Quantities have been checked again." };
  });
}
