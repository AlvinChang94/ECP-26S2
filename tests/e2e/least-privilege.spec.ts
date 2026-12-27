// What: end-to-end tests for least privilege (each role sees and opens only its own areas), the IT administrator's Email settings,
//       and the upload redirect that broke on AWS (it must be a relative address, never http://localhost).
// Who calls it: `npm run test:e2e` (Playwright), on the synthetic demo.
// To extend: when the access table in src/domain/access.ts changes, add the visible effect here.
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { PDFDocument, rgb } from "pdf-lib";
import path from "node:path";
import { errorNotice, signInAs, successNotice, uploadPdf } from "./helpers";

test.describe("Least privilege and system settings", () => {
  test("saves business settings and rejects a conflicting reminder schedule", async ({ page }) => {
    await signInAs(page, "alex");
    await page.goto("/settings/operations");
    const save = page.getByRole("button", { name: "Save business settings" });
    await page.locator("#sprReminderHours").fill("24, 72");
    await save.click();
    await expect(errorNotice(page)).toContainText(/same hour/);
    await page.locator("#timeZone").selectOption("America/New_York");
    await page.locator("#fallbackCurrency").selectOption("SGD");
    await page.locator("#sprReminderHours").fill("60, 36");
    await page.locator("#vendorPaymentReminderDays").fill("12, 0");
    await save.click();
    await expect(successNotice(page)).toContainText("Business settings saved");
    await page.reload();
    await expect(page.locator("#timeZone")).toHaveValue("America/New_York");
    await expect(page.locator("#fallbackCurrency")).toHaveValue("SGD");
    await expect(page.locator("#sprReminderHours")).toHaveValue("36, 60");
    await expect(page.locator("#vendorPaymentReminderDays")).toHaveValue("12, 0");
    await page.locator("#timeZone").selectOption("Asia/Singapore");
    await page.locator("#fallbackCurrency").selectOption("USD");
    await page.locator("#sprReminderHours").fill("24, 48, 96");
    await page.locator("#vendorPaymentReminderDays").fill("3, 1");
    await save.click();
    await expect(successNotice(page)).toContainText("Business settings saved");
    await signInAs(page, "sam");
    await page.goto("/settings/operations");
    await expect(errorNotice(page)).toBeVisible();
  });

  test("uses the confidence setting for the inbox and the document form", async ({ page }) => {
    const file = "po-dhaka-it-dh-5120.pdf";
    const threshold = async (value: string) => {
      await signInAs(page, "alex");
      await page.goto("/settings/operations");
      await page.locator("#confidenceThreshold").fill(value);
      await page.getByRole("button", { name: "Save business settings" }).click();
      await expect(successNotice(page)).toContainText("Business settings saved");
    };
    await threshold("100");
    let documentUrl: string;
    try {
      await signInAs(page, "sam");
      await uploadPdf(page, file);
      documentUrl = page.url();
      await expect(page.getByLabel("Document type", { exact: true })).toHaveValue("");
      await page.goto("/inbox");
      await expect(page.getByRole("row").filter({ hasText: file }).getByRole("link", { name: "Choose type" })).toBeVisible();
    } finally {
      await threshold("60");
    }
    await signInAs(page, "sam");
    await expect(page.getByRole("row").filter({ hasText: file }).getByRole("button", { name: "Confirm type" })).toBeVisible();
    await page.goto(documentUrl);
    await expect(page.getByLabel("Document type", { exact: true })).toHaveValue("customer_po");
  });

  test("applies permissions to the sidebar, start page, direct visits and uploads", async ({ page }) => {
    const setSalesAccess = async (standard: boolean) => {
      await signInAs(page, "alex");
      await page.goto("/settings/permissions");
      await page.locator('input[name="sales"][value="inbox"]').setChecked(standard);
      await page.locator('input[name="sales"][value="audit"]').setChecked(!standard);
      await page.getByRole("button", { name: "Save permissions" }).click();
      await expect(successNotice(page)).toContainText("Role permissions saved");
    };
    await setSalesAccess(false);
    try {
      await signInAs(page, "sam");
      await expect(page).toHaveURL(/\/dashboard$/);
      await expect(page.locator('aside nav a[href="/inbox"]')).toHaveCount(0);
      await page.locator('aside nav a[href="/audit"]').click();
      await expect(page).toHaveURL(/\/audit$/);
      await page.goto("/inbox");
      await expect(errorNotice(page)).toBeVisible();
      const response = await page.request.post("/api/documents/upload", { maxRedirects: 0 });
      expect(response.status()).toBe(303);
      expect(response.headers().location).toMatch(/^\/dashboard\?error=/);
      await page.goto("/settings/permissions");
      await expect(errorNotice(page)).toBeVisible();
    } finally {
      await setSalesAccess(true);
    }
    await signInAs(page, "sam");
    await expect(page).toHaveURL(/\/inbox$/);
    await page.goto("/audit");
    await expect(errorNotice(page)).toBeVisible();
  });

  test("only the administrator can change AI and workflow settings", async ({ page }) => {
    await signInAs(page, "alex");
    await page.getByRole("link", { name: "AI and workflow" }).click();
    await expect(page.getByRole("heading", { name: "AI and workflow" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Test provider" })).toBeDisabled();
    await expect(page.getByText(/Bedrock is paused on this deployment/)).toBeVisible();
    await expect(page.locator('option[value="openai"]')).toBeDisabled();
    await expect(page.locator('option[value="anthropic"]')).toBeDisabled();
    await page.locator("#provider").selectOption("off");
    await page.locator("#dailyCalls").fill("4");
    await page.locator("#latePaymentAfterDays").fill("9");
    await page.locator('input[name="documents"]').uncheck();
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(successNotice(page)).toContainText("Settings saved");
    await page.reload();
    await expect(page.locator("#provider")).toHaveValue("off");
    await expect(page.getByText(/Select a provider and save settings/)).toBeVisible();
    await expect(page.locator("#dailyCalls")).toHaveValue("4");
    await expect(page.locator('input[name="documents"]')).not.toBeChecked();
    await signInAs(page, "farah");
    await expect(page.getByText(/no payment or proof after 9 days/)).toBeVisible();
    await expect(page.getByRole("link", { name: "AI and workflow" })).toHaveCount(0);
    await page.goto("/settings/ai");
    await expect(errorNotice(page)).toBeVisible();
    await signInAs(page, "alex");
    await page.goto("/settings/ai");
    await page.locator("#provider").selectOption("auto");
    await page.locator("#dailyCalls").fill("10");
    await page.locator("#latePaymentAfterDays").fill("7");
    await page.locator('input[name="documents"]').check();
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(successNotice(page)).toContainText("Settings saved");
  });

  test("happy path: each staff member's sidebar shows only its own areas; the IT administrator changes the email addresses", async ({ page }) => {
    await signInAs(page, "farah");
    const sidebar = page.locator("aside nav");
    await expect(sidebar.getByRole("link", { name: "Payments" })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "Inbox and upload" })).toBeVisible();
    for (const hidden of ["SPRs", "Alias memory", "Receipts and shipments", "Audit log", "Email settings"]) {
      await expect(sidebar.getByRole("link", { name: hidden })).toHaveCount(0);
    }

    await signInAs(page, "alex");
    await expect(page).toHaveURL(/\/settings/);
    await expect(page.getByTestId("email-sender")).toBeVisible();
    await page.locator("input[name=sender]").fill("demo-sender@example.org");
    await page.locator("input[name=recipient]").fill("demo-inbox@example.org");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(successNotice(page)).toContainText("Saved");
    await expect(page.getByTestId("email-sender")).toContainText("demo-sender@example.org");
    await expect(page.getByRole("button", { name: "Reset email defaults" })).toBeVisible();

    // Each person's email can go to its own inbox; the stand-in is listed, and blank means the receiving inbox.
    await expect(page.getByTestId("route-marcus.lee@spectra.example")).toContainText("stand-in");

    // The change is in the restricted audit log, which only the IT administrator can open.
    await page.goto("/audit");
    await expect(page.getByText("email_settings_changed").first()).toBeVisible();
    await expect(page.getByText("demo-sender@example.org", { exact: false })).toHaveCount(0);
    await page.getByRole("link", { name: "Email settings" }).click();
    await page.getByRole("button", { name: "Reset email defaults" }).click();
    await expect(successNotice(page)).toContainText("Email defaults restored");

    await expect(sidebar.getByRole("link", { name: "Mock Navision" })).toHaveCount(0);
    expect((await page.request.get("/navision")).status()).toBe(404);
  });

  test("failure path: a page outside the role is refused with a reason, and so is a download, even when typed in directly", async ({ page }) => {
    await signInAs(page, "sam");
    await page.goto("/payments");
    await expect(page).toHaveURL(/\/inbox/);
    await expect(errorNotice(page)).toContainText("Payments is not part of the Sales team member role");
    await page.goto("/settings");
    await expect(errorNotice(page)).toContainText("Administration is not part of the Sales team member role");

    await signInAs(page, "alex");
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/settings/);
    await expect(errorNotice(page)).toContainText("Order dashboard and order pages is not part of the IT administrator role");
    const download = await page.request.get("/api/orders/ORD-1042/pi");
    expect(download.status()).toBe(403);

    // Janet decides SPRs; she has no Inbox, so she cannot upload documents either.
    await signInAs(page, "janet");
    await page.goto("/inbox");
    await expect(page).toHaveURL(/\/spr/);
  });

  test("an upload answers with a relative address, so the browser stays on the server it used (it sent AWS users to localhost)", async ({ page }) => {
    await signInAs(page, "sam");
    const pdf = readFileSync(path.join(process.cwd(), "data", "golden", "files", "doc-unknown.pdf"));
    const response = await page.request.post("/api/documents/upload", {
      headers: { Origin: new URL(page.url()).origin },
      multipart: { file: { name: "upload-redirect-test.pdf", mimeType: "application/pdf", buffer: pdf }, type: "" },
      maxRedirects: 0,
    });
    expect(response.status()).toBe(303);
    expect(response.headers()["location"]).toMatch(/^\/documents\//);
  });

  test("a scan (no text) is typed in by hand: choose the type, type the values, confirm; the values are kept with the person's name", async ({ page }) => {
    // A PDF with only a shape on it: like a scan, nothing can be read from it.
    const scan = await PDFDocument.create();
    scan.addPage([595, 842]).drawRectangle({ x: 60, y: 600, width: 300, height: 120, color: rgb(0.85, 0.85, 0.85) });
    await signInAs(page, "peter");
    const upload = await page.request.post("/api/documents/upload", {
      headers: { Origin: new URL(page.url()).origin },
      multipart: { file: { name: "scanned-vendor-po.pdf", mimeType: "application/pdf", buffer: Buffer.from(await scan.save()) }, type: "" },
      maxRedirects: 0,
    });
    await page.goto(upload.headers()["location"] as string);

    await page.getByTestId("scan-type").locator("select").selectOption("vendor_po");
    await page.getByRole("button", { name: "Type its values" }).click();
    const form = page.getByTestId("scan-typing");
    await form.getByLabel("PO number *").fill("PO-SCAN-1");
    await form.getByLabel("Vendor").fill("Pacific Components");
    await form.getByLabel("Line 1: Part no.").fill("PC-4402");
    await form.getByRole("button", { name: "Confirm as Vendor PO" }).click();

    await expect(page.getByText("Peter Goh typed PO number from scanned-vendor-po.pdf").first()).toBeVisible();
    await expect(page.locator("td", { hasText: "PO-SCAN-1" }).first()).toBeVisible();
  });
});
