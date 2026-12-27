// What: end-to-end tests for story 3 (raise an SPR from a part number, approve it through a signed link): one happy path and one failure path.
// Who calls it: `npm run test:e2e`.
// The approver needs a signed link and a separate authenticated staff session.
import { expect, test } from "@playwright/test";
import { successNotice, signInAs } from "./helpers";

test.describe("Story 3: SPR from a part number, approved through a signed link", () => {
  test("happy path: Navision fills in vendor and price, Janet approves from the link, the requester sees the decision", async ({ page, browser }) => {
    await signInAs(page, "priya");
    await page.goto("/spr/new?partNo=NAS-2B");
    await expect(page.getByTestId("part-found")).toBeVisible();
    await expect(page.getByTestId("prefill-vendor")).toContainText("Pacific Components");
    await page.locator("input[name=quantity]").fill("6");
    await page.locator("textarea[name=reason]").fill("Open orders need 18 NAS enclosures and 12 are in stock");
    await page.getByRole("button", { name: /Submit to Janet/ }).click();
    await page.waitForURL(/\/spr\/SPR-\d+/);
    const sprNo = /SPR-\d+/.exec(page.url())?.[0] as string;
    await expect(page.getByTestId("spr-status")).toContainText("Submitted");
    await expect(page.getByTestId("spr-assignee")).toContainText("Janet");

    // The approval request with its link is in Janet's Outbox (the stand-in for her email). Priya cannot read it.
    await page.goto("/outbox?type=spr_approval_request");
    await expect(page.locator("details", { hasText: sprNo })).toHaveCount(0);
    await signInAs(page, "janet");
    await page.goto("/outbox?type=spr_approval_request");
    const message = page.locator("details", { hasText: sprNo }).first();
    await message.locator("summary").click();
    const link = await message.locator("a[href*='/approve/']").first().getAttribute("href");
    expect(link).toContain("/approve/");

    // An anonymous visit must go to login before Janet can view any evidence.
    const anonymous = await browser.newContext({ baseURL: "http://localhost:3217" });
    const approver = await anonymous.newPage();
    await approver.goto(link as string);
    await expect(approver).toHaveURL(/\/auth\/login\?/);
    await signInAs(approver, "janet");
    await approver.goto(link as string);
    await expect(approver.getByTestId("evidence-stock")).toBeVisible();
    await approver.locator("textarea[name=remarks]").fill("Approved, please confirm the delivery date");
    await approver.getByTestId("approve-spr").click();
    await expect(approver.getByTestId("link-closed")).toBeVisible();

    // The link works once: opening it again shows that it is closed, with no way to decide twice.
    await approver.goto(link as string);
    await expect(approver.getByTestId("link-closed")).toBeVisible();
    await expect(approver.getByTestId("approve-spr")).toHaveCount(0);
    await anonymous.close();

    await page.goto(`/spr/${sprNo}`);
    await expect(page.getByTestId("spr-status")).toContainText("Approved");
    await expect(page.getByTestId("spr-jobs")).toContainText("Cancelled by the decision");
  });

  test("failure path: an unknown part fills nothing in, and a link that was tampered with is rejected", async ({ page, browser }) => {
    await signInAs(page, "priya");
    // The customer's spelling is not a Navision part number: nothing is guessed.
    await page.goto("/spr/new?partNo=AB-1234X");
    await expect(page.getByTestId("part-not-found")).toBeVisible();
    await expect(page.getByTestId("prefill-vendor")).toHaveCount(0);

    // SPR-0004 from the seed is still waiting for Janet. Take its real link from her Outbox and change one character.
    await signInAs(page, "janet");
    await page.goto("/outbox?type=spr_reminder");
    const message = page.locator("details", { hasText: "SPR-0004" }).first();
    await message.locator("summary").click();
    const link = (await message.locator("a[href*='/approve/']").first().getAttribute("href")) as string;
    const tampered = link.slice(0, -1) + (link.endsWith("A") ? "B" : "A");

    const anonymous = await browser.newContext({ baseURL: "http://localhost:3217" });
    const visitor = await anonymous.newPage();
    await signInAs(visitor, "janet");
    await visitor.goto(tampered);
    await expect(visitor.getByTestId("link-closed")).toBeVisible();
    await expect(visitor.getByTestId("approve-spr")).toHaveCount(0);
    await anonymous.close();

    await page.goto("/spr/SPR-0004");
    await expect(page.getByTestId("spr-status")).toContainText("Submitted");
  });

  test("Janet picks her leave days; Priya sees them; Janet removes them again", async ({ page }) => {
    await signInAs(page, "janet");
    await page.goto("/spr");
    const leave = page.getByTestId("approver-leave");
    // Dates far after the demo clock, so the test holds whatever the clock buttons did before it.
    await leave.locator("input[name=from]").fill("2027-01-04");
    await leave.locator("input[name=to]").fill("2027-01-05");
    await leave.getByRole("button", { name: "Add leave" }).click();
    await expect(successNotice(page)).toContainText("Your leave is planned");
    await expect(leave).toContainText("4 Jan 2027");

    await signInAs(page, "priya");
    await page.goto("/spr");
    await expect(page.getByTestId("approver-leave")).toContainText("4 Jan 2027");

    await signInAs(page, "janet");
    await page.goto("/spr");
    await page.getByTestId("approver-leave").getByRole("row", { name: /4 Jan 2027/ }).getByRole("button", { name: "Remove" }).click();
    await expect(successNotice(page)).toContainText("That leave was removed");
    await expect(page.getByTestId("approver-leave")).not.toContainText("4 Jan 2027");
  });
});
