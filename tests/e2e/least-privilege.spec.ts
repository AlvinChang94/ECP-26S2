// What: end-to-end tests for least privilege (each persona sees and opens only its own areas), the IT administrator's Email settings,
//       and the upload redirect that broke on AWS (it must be a relative address, never http://localhost).
// Who calls it: `npm run test:e2e` (Playwright), on the synthetic demo.
// To extend: when the access table in src/domain/access.ts changes, add the visible effect here.
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { PDFDocument, rgb } from "pdf-lib";
import path from "node:path";
import { errorNotice, signInAs, successNotice } from "./helpers";

test.describe("Least privilege and system settings", () => {
  test("happy path: each persona's sidebar shows only its own areas; the IT administrator changes the email addresses", async ({ page }) => {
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
    await expect(page.getByRole("button", { name: "Use the stack's addresses again" })).toBeVisible();

    // Each person's email can go to its own inbox; the stand-in is listed, and blank means the receiving inbox.
    await expect(page.getByTestId("route-marcus.lee@spectra.example")).toContainText("stand-in");

    // The change is in the full audit log, which only the IT administrator can open.
    await page.goto("/audit");
    await expect(page.getByText("Alex Wong changed the sender address").first()).toBeVisible();
    await page.getByRole("link", { name: "Email settings" }).click();
    await page.getByRole("button", { name: "Use the stack's addresses again" }).click();
    await expect(successNotice(page)).toContainText("The stack's addresses apply again");

    // Mock Navision shows its files after server actions have run (it once compared classes, which differ between Next.js layers).
    await page.getByRole("link", { name: "Mock Navision" }).click();
    await expect(page.getByRole("heading", { name: /Export folder/ })).toBeVisible();
    await expect(page.getByText("different Navision gateway")).toHaveCount(0);
  });

  test("failure path: a page outside the role is refused with a reason, and so is a download, even when typed in directly", async ({ page }) => {
    await signInAs(page, "sam");
    await page.goto("/payments");
    await expect(page).toHaveURL(/\/inbox/);
    await expect(errorNotice(page)).toContainText("Payments is not part of the Sales team member role");
    await page.goto("/settings");
    await expect(errorNotice(page)).toContainText("Email settings is not part of the Sales team member role");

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
