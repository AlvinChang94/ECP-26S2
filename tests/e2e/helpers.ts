// What: small helpers shared by the end-to-end tests: open a staff session, upload a PDF, wait for the PDF viewer.
// Who calls it: the spec files in tests/e2e.
// To extend: keep helpers to things a person does on screen; assertions belong in the tests themselves.
import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

export type StaffId = "sam" | "priya" | "janet" | "farah" | "peter" | "alex";

/** Use the short-lived fixture issued for this test database. */
export async function signInAs(page: Page, staff: StaffId): Promise<void> {
  const sessions = JSON.parse(readFileSync(".e2e/sessions.json", "utf8"));
  await page.context().addCookies([{ name: "orderflow_session", value: sessions[staff], url: "http://localhost:3217", httpOnly: true, sameSite: "Lax" }]);
  await page.goto("/");
}

/** Use the same upload form and role checks as a signed-in staff member. */
export async function uploadPdf(page: Page, fileName: string): Promise<void> {
  await page.goto("/inbox");
  await page.getByLabel("PDF file").setInputFiles("data/inbox/" + fileName);
  await page.getByRole("button", { name: "Upload and read" }).click();
  await page.waitForURL("**/documents/**");
}

/** Waits until the PDF on the left has been drawn, so highlights can be checked. */
export async function waitForPdf(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="pdf-viewer"][data-status="ready"]');
}

/** The red message at the top of a page when an action was refused. (Next.js has an "alert" element of its own, so we also ask for our class.) */
export function errorNotice(page: Page): Locator {
  return page.locator('.notice-error[role="alert"]');
}

/** The green message at the top of a page when an action went through. */
export function successNotice(page: Page): Locator {
  return page.locator('.notice-success[role="status"]');
}
