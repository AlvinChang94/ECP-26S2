// What: server actions for SPRs: create (and optionally submit), edit and submit a draft, send a new approval link, appeal a rejection once.
// Who calls it: the forms on /spr/new and /spr/[sprNo].
// To extend: approval itself does not happen here; it comes through the signed link (src/app/approve/[token]).
"use server";

import { formNumber, formText, runAction } from "@/app/_lib/forms";
import { actorOf, requireArea } from "@/app/_lib/session";
import { canOpen } from "@/domain/access";
import { getDeps } from "@/services/deps";
import { reviewPurchase } from "@/services/purchasing";
import { addApproverLeave, appealSpr, createSpr, removeApproverLeave, resendApprovalLink, setApproverAway, submitSpr, updateSprDraft } from "@/services/spr";

export async function createSprAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const partNo = formText(formData, "partNo");
  const orderNo = formText(formData, "orderNo");
  const quantityText = formText(formData, "quantity");
  // On a mistake the person comes back to the same pre-filled form.
  const back = `/spr/new?partNo=${encodeURIComponent(partNo)}&quantity=${encodeURIComponent(quantityText)}${orderNo ? `&orderNo=${encodeURIComponent(orderNo)}` : ""}`;
  await runAction(back, async () => {
    const deps = await getDeps();
    const actor = actorOf(member);
    const sprNo = await createSpr(deps, actor, { partNo, quantity: formNumber(formData, "quantity"), reason: formText(formData, "reason"), sourceOrderNo: orderNo || null });
    if (formText(formData, "intent") === "submit") {
      await submitSpr(deps, actor, sprNo);
      return { goTo: `/spr/${sprNo}`, notice: `${sprNo} was submitted. The approval link is in the Outbox.` };
    }
    return { goTo: `/spr/${sprNo}`, notice: `${sprNo} was saved as a draft.` };
  });
}

/** The product manager changes a Draft SPR's part number, quantity or reason. Vendor and price follow the part number. */
export async function updateSprDraftAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const sprNo = formText(formData, "sprNo");
  await runAction(`/spr/${sprNo}`, async () => {
    const changed = await updateSprDraft(await getDeps(), actorOf(member), sprNo, {
      partNo: formText(formData, "partNo"),
      quantity: formNumber(formData, "quantity"),
      reason: formText(formData, "reason"),
    });
    return { notice: changed === 0 ? "Nothing was changed." : `${sprNo} was saved (${changed} change${changed === 1 ? "" : "s"}, recorded in its history).` };
  });
}

export async function submitSprAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const sprNo = formText(formData, "sprNo");
  await runAction(`/spr/${sprNo}`, async () => {
    await submitSpr(await getDeps(), actorOf(member), sprNo);
    return { notice: `${sprNo} was submitted. The approval link is in the Outbox.` };
  });
}

export async function resendLinkAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const sprNo = formText(formData, "sprNo");
  await runAction(`/spr/${sprNo}`, async () => {
    await resendApprovalLink(await getDeps(), actorOf(member), sprNo);
    return { notice: "A new approval link was written to the Outbox." };
  });
}

/** The product manager appeals a rejected SPR once, with another reason. A second rejection closes the case. */
export async function appealSprAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const sprNo = formText(formData, "sprNo");
  await runAction(`/spr/${sprNo}`, async () => {
    await appealSpr(await getDeps(), actorOf(member), sprNo, formText(formData, "appealReason"));
    return { notice: `${sprNo} was appealed. The new approval link is in the Outbox.` };
  });
}

/** The approver picks her leave days (first and last day) on the SPR list. */
export async function addLeaveAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const period = { from: formText(formData, "from"), to: formText(formData, "to") };
  await runAction("/spr", async () => {
    await addApproverLeave(await getDeps(), actorOf(member), period);
    return { notice: "Your leave is planned. On those days new SPRs go to your stand-in." };
  });
}

/** The approver takes back leave she entered in the app. */
export async function removeLeaveAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const period = { from: formText(formData, "from"), to: formText(formData, "to") };
  await runAction("/spr", async () => {
    await removeApproverLeave(await getDeps(), actorOf(member), period);
    return { notice: "That leave was removed." };
  });
}

/** The approver's "I am away" / "I am back" switch on the SPR list. */
export async function setAwayAction(formData: FormData): Promise<void> {
  const member = await requireArea("spr");
  const away = formText(formData, "away") === "true";
  await runAction("/spr", async () => {
    await setApproverAway(await getDeps(), actorOf(member), away);
    return { notice: away ? "You are marked as away. New SPRs go to your stand-in." : "Welcome back. New SPRs come to you again." };
  });
}

export async function reviewPurchaseAction(form: FormData): Promise<void> {
  const member = await requireArea("spr");
  const actor = actorOf(member);
  const sprNo = formText(form, "sprNo");
  await runAction("/spr/" + encodeURIComponent(sprNo), async () => {
    const action = formText(form, "action");
    const deps = await getDeps();
    const shipment = await reviewPurchase(deps, actor, {
      sprNo, revision: formNumber(form, "revision") ?? 0, action,
      quantity: formNumber(form, "quantity") ?? 0, documentsDue: formText(form, "documentsDue"),
      paymentDue: formText(form, "paymentDue"), reason: formText(form, "reason"),
    });
    if (!shipment) return { notice: "Purchase cancelled." };
    const notice = action === "cancel_remaining" ? "Remaining units cancelled. Received units stay on the payment calendar."
      : shipment.created ? "Vendor order released to receiving." : "Vendor order amended.";
    return canOpen(member, "shipments", deps.config.roleAccess) ? { goTo: "/shipments/" + shipment.shipmentNo, notice } : { notice };
  });
}
