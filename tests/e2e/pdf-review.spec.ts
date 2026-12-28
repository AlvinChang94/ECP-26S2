import Database from "better-sqlite3";
import { expect, test } from "@playwright/test";
import { signInAs, waitForPdf } from "./helpers";

test("a PDF draft can be corrected and filed only after review", async ({ page }) => {
  await signInAs(page, "peter");
  await page.goto("/inbox");
  await expect(page.getByLabel("Read locally without AI")).toHaveCount(0);
  await page.getByLabel("PDF file").setInputFiles("data/golden/files/doc-vendor-po.pdf");
  await page.getByRole("button", { name: "Upload and read" }).click();
  await page.waitForURL("**/documents/**");
  // Supply a draft in the isolated browser database. No model credentials or network calls.
  const db = new Database(".e2e/orderflow.db");
  try {
    const id = new URL(page.url()).pathname.split("/").at(-1);
    const draft = { poNumber: { value: "PO-1038", page: 1 }, "lines[0].partNo": { value: "ABC-45", page: 1 } };
    expect(db.prepare(`UPDATE Document SET wholePdf=1, pdfDraftJson=?, fieldsJson='[]', detectedType='vendor_po',
      detectedConfidence=0, reference=NULL, extractorName='OpenAI · full PDF', intakeRole='purchase'
      WHERE id=? AND typeStatus='detected'`).run(JSON.stringify(draft), id).changes).toBe(1);
    await page.reload();
    await waitForPdf(page);
    await expect(page.locator("#typed-poNumber")).toHaveValue("PO-1038");
    await expect(page.getByLabel("Line 1: Part no.")).toHaveValue("ABC-45");
    await page.getByRole("button", { name: "Add line", exact: true }).click();
    await page.getByLabel("Line 6: Part no.").fill("XYZ-10");
    await page.locator("#typed-poNumber").fill("PO-1039");
    await page.getByRole("button", { name: "Confirm as Vendor PO" }).click();
    await expect(page.getByRole("heading", { name: "Reviewed values" })).toBeVisible();
    await expect(page.getByText("PO-1039", { exact: true })).toBeVisible();
    await expect(page.getByText("XYZ-10", { exact: true })).toBeVisible();
    expect(db.prepare("SELECT reference, confirmedType FROM Document WHERE id=?").get(id))
      .toEqual({ reference: "PO-1039", confirmedType: "vendor_po" });
  } finally {
    db.close();
  }
});
