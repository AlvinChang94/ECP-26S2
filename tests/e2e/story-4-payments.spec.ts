// What: end-to-end tests for story 4 (payment tracking and Confirm paid): one happy path and one failure path.
// Who calls it: `npm run test:e2e`.
// To extend: ORD-1034 (exact proof) is confirmed by the happy path; ORD-1035 (short proof) stays unpaid in the failure path.
import Database from "better-sqlite3";
import { expect, test } from "@playwright/test";
import { errorNotice, signInAs, successNotice, uploadPdf } from "./helpers";

test.describe("Story 4: payment tracking and Confirm paid", () => {
  test("happy path: Finance confirms a matching payment and queues the warehouse notice", async ({ page }) => {
    await signInAs(page, "farah");
    await page.goto("/payments");
    const row = page.getByTestId("payment-row-ORD-1034");
    await expect(row).toContainText("Proof received");
    await row.getByRole("link", { name: "Review and confirm" }).click();
    await page.waitForURL("**/payments/ORD-1034");
    await expect(page.getByTestId("match-result")).toContainText("Exact match");

    await page.getByTestId("confirm-paid").click();
    await expect(successNotice(page)).toContainText("The warehouse notice is in the Outbox");
    await expect(page.getByTestId("payment-status")).toContainText("Paid");

    // Check delivery independently. An administrator cannot open the warehouse's mail.
    const db = new Database(".e2e/orderflow.db", { readonly: true });
    try {
      const messages = db.prepare("SELECT subject FROM OutboxMessage WHERE orderNo = ? AND type = ?")
        .all("ORD-1034", "warehouse_payment_confirmed");
      expect(messages).toEqual([{ subject: "ORD-1034: payment confirmed, ready to pack" }]);
    } finally {
      db.close();
    }
    await signInAs(page, "alex");
    await page.goto("/outbox?type=warehouse_payment_confirmed");
    await expect(page.getByText("No messages yet.")).toBeVisible();
    await expect(page.getByText("ORD-1034: payment confirmed, ready to pack")).toHaveCount(0);
  });

  test("failure path: a short payment needs a reason, and only Finance can confirm at all", async ({ page }) => {
    await signInAs(page, "farah");
    await page.goto("/payments/ORD-1035");
    await expect(page.getByTestId("match-result")).toContainText("Short by 38.40");
    await page.getByTestId("confirm-paid").click();
    await expect(errorNotice(page)).toContainText("does not match the proforma invoice exactly");
    await expect(page.getByTestId("payment-status")).not.toContainText("Paid");

    // Least privilege: payments are Finance's. A sales team member cannot even open the page; the order dashboard shows him the status.
    await signInAs(page, "sam");
    await page.goto("/payments/ORD-1035");
    await expect(page).toHaveURL(/\/inbox/);
    await expect(errorNotice(page)).toContainText("Payments is not part of the Sales team member role");
  });

  test("Sales revises a paid order and Finance reconciles it without chasing the customer", async ({ page }) => {
    await signInAs(page, "sam");
    await uploadPdf(page, "po-dubai-dist-dd-7802-amendment-1.pdf");
    await page.getByRole("button", { name: "Confirm type" }).click();
    await page.waitForURL(/\/orders\/ORD-1032\/review/);
    await page.getByTestId("use-suggested-ship-date").click();
    await expect(page.getByTestId("findings-summary")).toContainText("Nothing blocks the export");
    await page.getByTestId("open-preview").click();
    await expect(page.getByText(/Approving this revision will pause packing/)).toBeVisible();
    await page.getByTestId("approve-button").click();
    await expect(page.getByTestId("next-action")).toContainText("Reconcile the earlier payment");

    await signInAs(page, "farah");
    await page.goto("/payments/ORD-1032");
    await expect(page.getByTestId("payment-status")).toContainText("Finance review");
    await expect(page.getByTestId("reminders-card")).toHaveCount(0);
    await expect(page.getByTestId("match-result")).toContainText("Evidence from the earlier payment");
    await expect(page.getByText("Correct what was read from this proof")).toHaveCount(0);
    await page.getByTestId("confirm-paid").click();
    await expect(errorNotice(page)).toContainText("revised invoice");
    await page.getByLabel("Reason (required)").fill("Reconciled the original payment and the additional transfer on the statement");
    await page.getByTestId("confirm-paid").click();
    await expect(page.getByTestId("payment-status")).toContainText("Paid");
  });

  test("a reason entered in another tab cannot approve a corrected proof", async ({ page, context }) => {
    await signInAs(page, "farah");
    const url = "/payments/ORD-1035";
    await page.goto(url);
    await page.getByLabel("Reason (required)").fill("Checked the original bank charges");
    const editor = await context.newPage();
    await editor.goto(url);
    await editor.getByText("Correct what was read from this proof").click();
    await editor.locator('input[name="field:amount"]').fill("15.00");
    await editor.getByRole("button", { name: "Save corrections" }).click();
    await expect(successNotice(editor)).toContainText("Saved 1 correction");
    await editor.close();
    await page.getByTestId("confirm-paid").click();
    await expect(errorNotice(page)).toContainText("evidence changed");
    await expect(page.getByTestId("payment-status")).toContainText("Proof received");
    const db = new Database(".e2e/orderflow.db", { readonly: true });
    try {
      const messages = db.prepare("SELECT id FROM OutboxMessage WHERE orderNo = ? AND type = ?")
        .all("ORD-1035", "warehouse_payment_confirmed");
      expect(messages).toEqual([]);
    } finally {
      db.close();
    }
  });
});
