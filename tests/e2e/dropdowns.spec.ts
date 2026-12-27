import { expect, test } from "@playwright/test";
import { signInAs } from "./helpers";

test("the audit dropdown aligns with Filter and submits the selected record type", async ({ page }) => {
  await signInAs(page, "alex");
  await page.goto("/audit");
  const records = page.getByRole("combobox", { name: "Kind of record" });
  const filter = page.getByRole("button", { name: "Filter", exact: true });
  await expect(records).toBeVisible();
  // WebKit's native popup styling used to ignore padding and shrink this control to 22px.
  const fieldHeight = await records.evaluate(element => element.getBoundingClientRect().height);
  const buttonHeight = await filter.evaluate(element => element.getBoundingClientRect().height);
  expect(Math.abs(fieldHeight - buttonHeight)).toBeLessThanOrEqual(1);
  await records.selectOption("system");
  await filter.click();
  await expect(page).toHaveURL(/\/audit\?entityType=system$/);
  await expect(records).toHaveValue("system");
});
