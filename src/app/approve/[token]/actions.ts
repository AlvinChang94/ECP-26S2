// What: the server action behind the Approve and Reject buttons on the approval link page.
// Both the signed link and the assigned identity are required in the deployed application.
// To extend: all checks (signature, expiry, single use, SPR still waiting) are in decideSpr() in src/services/spr.ts.
"use server";

import { actorOf, requireArea } from "@/app/_lib/session";
import { formText, runAction } from "@/app/_lib/forms";
import { getDeps } from "@/services/deps";
import { UserError } from "@/services/errors";
import { decideSpr } from "@/services/spr";

export async function decideSprAction(formData: FormData): Promise<void> {
  const deps = await getDeps();
  const approver = actorOf(await requireArea("spr"));
  const token = formText(formData, "token");
  await runAction(`/approve/${token}`, async () => {
    const decision = formText(formData, "decision");
    if (decision !== "approve" && decision !== "reject") throw new UserError("Choose Approve or Reject.");
    const spr = await decideSpr(deps, token, { decision, remarks: formText(formData, "remarks") }, approver);
    return { notice: `Thank you. ${spr.sprNo} is now ${spr.status.toLowerCase()}, and ${spr.requestedBy} has been told.` };
  });
}
