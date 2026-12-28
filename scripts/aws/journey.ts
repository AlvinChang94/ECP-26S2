// Synthetic, stateful AWS rehearsal. Runs only through normal authenticated HTTP requests.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { sha256OfBytes } from "../../src/domain/hash";
import { addDays, businessDate } from "../../src/domain/time";
import { renderCustomerPo } from "../sample-data/pdfs";
import { PDFDocument } from "pdf-lib";
import { mixedProof } from "./scan-fixture";

type Api = (path: string, init?: RequestInit) => Promise<Response>;
const today = () => businessDate(new Date());

export async function historicalShipment(api: Api, role: string) {
  const access = role === "purchase" || role === "sales";
  const response = await api("shipments/SHP-0004");
  assert.equal(response.status, access ? 200 : 403);
  if (!access) return;
  const detail = await response.json();
  const order = await (await api("orders/ORD-1042")).json();
  assert(order.shipments.some((row: { shipmentNo: string }) => row.shipmentNo === detail.shipmentNo));
  assert.equal(detail.reference, "PO-8341");
  assert.equal(detail.assignee, "Peter Goh");
  assert.equal(detail.rows[0].note, "5 units short");
  assert.equal(detail.canRecordArrival, role === "purchase");
  if (role === "purchase") {
    assert.deepEqual(detail.receiptSources.receiptNumbers, ["GR-2048"]);
    assert.equal(detail.receiptSources.lines[0].importedQty, 95);
    assert.equal(detail.receiptSources.lines[0].recordedQty, 0);
    const permit = detail.documents.find((doc: { detectedType: string }) => doc.detectedType === "import_permit");
    assert(permit && permit.confirmedType === null);
    assert.equal((await api("documents/" + permit.id)).status, 200);

    const finding = detail.findings.find((f: { code: string }) => f.code === "QTY_VARIANCE");
    assert(finding?.id && !finding.resolved);
    const submit = (change: object) => api("shipments/SHP-0004/review", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
    const resolve = { action: "resolve", version: detail.review.version, findingId: finding.id, reason: "Five units due next week" };
    assert.equal((await submit(resolve)).status, 200);
    assert.equal((await submit(resolve)).status, 409);
    const updated = await (await api("shipments/SHP-0004")).json();
    assert(updated.findings.some((f: { id: string; resolved: boolean }) => f.id === finding.id && f.resolved));
    assert.equal((await submit({ action: "reopen", version: updated.review.version, findingId: finding.id })).status, 200);
    assert.equal((await submit(resolve)).status, 409);
    console.log("Purchase verified resolution, reopening and stale review protection");
  } else {
    assert.deepEqual(detail.documents, []);
    assert.equal(detail.receiptSources, null);
  }
  console.log(role, "verified restricted shipment details from the customer order");
}

/** Only the disposable local history contains these orders. */
export async function historicalHandoff(page: Page, origin: string, api: Api) {
  const order = "ORD-1041";
  await page.goto(origin + "/orders/" + order);
  const links = page.getByTestId("navision-exports").getByRole("link");
  await expect(links).toHaveCount(2);
  const { items } = await (await api("orders/" + order + "/exports")).json();
  assert.equal(items.length, 2);
  for (const [index, kind] of ["cancellation", "sales_order"].entries()) {
    const { file, sha256 } = items[index];
    assert.equal(items[index].kind, kind);
    const href = await links.nth(index).getAttribute("href");
    assert.equal(href, "/api/orders/" + order + "/exports?file=" + encodeURIComponent(file));
    const web = await page.request.get(origin + href);
    const mobile = await api("orders/" + order + "/exports?file=" + encodeURIComponent(file));
    assert.equal(web.status(), 200);
    assert.equal(mobile.status, 200);
    const bytes = await web.body();
    assert.equal(sha256OfBytes(bytes), sha256);
    assert(bytes.equals(Buffer.from(await mobile.arrayBuffer())));
    const record = JSON.parse(bytes.toString("utf8"));
    assert.equal(record.orderNo, order);
    assert.equal(record.status, kind === "cancellation" ? "cancelled" : "open");
    assert.equal(record.revision, kind === "cancellation" ? 2 : 1);
    assert.equal((await api("orders/ORD-1042/exports?file=" + encodeURIComponent(file))).status, 404);
  }
  assert.deepEqual((await (await api("orders/ORD-1039/exports")).json()).items, []);
  console.log("Sales verified both historical revisions on web and mobile, draft exclusion and wrong-order denial");
}

export async function salesOrder(page: Page, origin: string, api: Api) {
  const poNumber = "AW-" + Date.now();
  const pdf = await renderCustomerPo({ layout: "A", poNumber, poDate: today(),
    customer: { name: "Lanka Tech Pte Ltd", address: "Unit 4, 21 Sample Street, Colombo" },
    currency: "USD", paymentTerms: "Advance",
    lines: [{ partNo: "AB1234X", description: "USB-C docking station 11-in-1", quantity: "5", unitPrice: "12.40" }] });
  const form = new FormData();
  form.set("localOnly", "true"); // The walkthrough checks local evidence and must not use provider credits.
  form.set("type", "customer_po");
  form.set("file", new Blob([new Uint8Array(pdf.bytes)], { type: "application/pdf" }), poNumber + ".pdf");
  const key = randomUUID();
  const post = () => api("documents", { method: "POST", body: form, headers: { "Idempotency-Key": key } });
  const result = await post();
  assert.equal(result.status, 202);
  const { id } = await result.json();
  assert.equal((await (await post()).json()).id, id);
  await page.goto(origin + "/documents/" + id);
  const confirm = page.getByRole("button", { name: "Confirm type" });
  await confirm.waitFor({ timeout: 70000 });
  const receipt = await (await api("documents/" + id)).json();
  assert.equal(receipt.processing, "ready");
  assert.equal(receipt.confirmedType, null);
  const confirmMobile = () => api("documents/" + id + "/confirmation", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "customer_po" }),
  });
  const first = await confirmMobile();
  assert.equal(first.status, 200);
  const { orderNo: order } = await first.json();
  assert.match(order, /^ORD-\d+$/);
  assert.equal((await (await confirmMobile()).json()).orderNo, order);
  await page.goto(origin + "/orders/" + order + "/review");
  await page.getByTestId("use-suggested-ship-date").click();
  await expect(page.getByTestId("findings-summary")).toContainText("Nothing blocks the export", { timeout: 15000 });
  const source = (await (await api("me")).json()).navision;
  assert(source.synthetic && source.importedAt && source.ageDays >= 0);
  assert.match(source.version, /^[a-f0-9]{12}$/);
  await expect(page.getByTestId("navision-reference")).toContainText(source.version);
  await page.getByTestId("open-preview").click();
  await expect(page.getByTestId("navision-reference")).toContainText(source.version);
  const preview = await page.getByTestId("preview-sales_order").textContent();
  assert(preview);
  await page.getByTestId("approve-button").click();
  const pi = page.getByTestId("download-pi");
  await pi.waitFor();
  const invoice = await page.request.get(origin + await pi.getAttribute("href"));
  assert.equal(invoice.status(), 200);
  assert.equal((await invoice.body()).subarray(0, 5).toString(), "%PDF-");
  const nativePi = await api("orders/" + order + "/pi");
  assert.equal(nativePi.status, 200);
  assert.equal(Buffer.from(await nativePi.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
  const detail = await (await api("orders/" + order)).json();
  assert(detail.canDownloadPi && detail.canDownloadExports && !detail.paid);
  await expect(page.getByTestId("next-action")).toHaveText(detail.nextAction);
  await expect(page.getByTestId("customer-update")).toHaveText(detail.customerUpdate);
  const link = page.getByTestId("navision-exports").getByRole("link", { name: /Sales order/ });
  const href = await link.getAttribute("href");
  assert(href && href.startsWith("/api/orders/" + order + "/exports?file="));
  const web = await page.request.get(origin + href);
  assert.equal(web.status(), 200);
  assert((await web.text()) === preview, "The web download differs from the approved preview");
  const { items } = await (await api("orders/" + order + "/exports")).json();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "sales_order");
  assert.equal(items[0].referenceVersion, source.version);
  await expect(page.getByTestId("navision-exports")).toContainText(source.version);
  const download = await api("orders/" + order + "/exports?file=" + encodeURIComponent(items[0].file));
  assert.equal(download.status, 200);
  assert((await download.text()) === preview, "The mobile download differs from the approved preview");
  assert.equal((await (await api("orders?search=" + poNumber)).json()).items[0].orderNo, order);
  console.log("Sales verified native upload, confirmation retries, review, identical web and native Navision exports, PI PDF and dashboard", order);
  return order;
}

// Only called with the disposable local database. No synthetic extras enter the shared AWS account.
export async function reviewScans(api: Api) {
  async function upload(bytes: Uint8Array) {
    const form = new FormData();
    form.set("localOnly", "true");
    form.set("file", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), "scan.pdf");
    const result = await api("documents", { method: "POST", body: form, headers: { "Idempotency-Key": randomUUID() } });
    assert.equal(result.status, 202);
    const path = "documents/" + (await result.json()).id;
    const read = async () => (await api(path)).json();
    const confirm = (typedValues?: Record<string, string>) => api(path + "/confirmation", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "proof_of_payment", typedValues }),
    });
    return { read, confirm };
  }
  const slip = await upload(await mixedProof());
  const initial = await slip.read();
  assert.match(initial.readerNote, /OCR on page 2/);
  assert.equal(initial.manualEntryRequired, false);
  assert.equal(initial.confirmedType, null);
  assert.equal((await slip.confirm()).status, 200);
  const read = await slip.read();
  assert.equal(read.values.amount, "1240.00");
  assert.equal(read.values.currency, "USD");
  assert.equal(read.highlights.find((h: { key: string }) => h.key === "amount")?.page, 2);

  const long = await PDFDocument.create();
  for (let i = 0; i < 6; i++) long.addPage();
  const manual = await upload(await long.save());
  assert.equal((await manual.read()).manualEntryRequired, true);
  assert.equal((await manual.confirm()).status, 422);
  const values = { amount: "71.00", currency: "USD" };
  assert.equal((await manual.confirm(values)).status, 200);
  assert.equal((await manual.confirm(values)).status, 200);
  assert.equal((await manual.confirm({ ...values, amount: "99" })).status, 422);
  assert.equal((await manual.read()).values.amount, values.amount);
  console.log("Finance verified mixed PDF OCR, page 2 highlights, manual entry and retries with a Cognito access token");
}

export async function settle(page: Page, origin: string, proofId: string, order: string, api: Api) {
  const paymentStatus = async (status: string) => {
    const response = await api("payments");
    assert.equal(response.status, 200);
    const { items } = await response.json();
    const item = items.find((row: { orderNo: string }) => row.orderNo === order);
    assert.equal(item?.status, status);
    assert.equal(item.daysWaiting, 0);
    assert.deepEqual(Object.keys(item).sort(), ["daysWaiting", "late", "orderNo", "piNumber", "status"]);
  };
  await paymentStatus("awaiting");
  await page.goto(origin + "/documents/" + proofId);
  await page.getByRole("button", { name: "Confirm type" }).click();
  await page.waitForURL(url => url.pathname === "/payments/" + order);
  await expect(page.getByTestId("match-result")).toContainText("Exact match");
  await paymentStatus("proof_received");
  await page.locator("textarea[name=reason]").fill("Synthetic bank statement checked for the AWS assessment");
  await page.getByTestId("confirm-paid").click();
  await expect(page.getByTestId("payment-status")).toContainText("Paid", { timeout: 15000 });
  assert.equal((await (await api("orders?search=" + order)).json()).items[0].paid, true);
  await paymentStatus("paid");
  console.log("Finance verified all three payment states, human confirmation and dashboard update");
}

export async function requestStock(page: Page, origin: string) {
  await page.goto(origin + "/spr/new?partNo=AB1234X");
  await expect(page.getByTestId("navision-reference")).toContainText("Synthetic Navision snapshot");
  await page.locator("input#quantity").fill("5");
  await page.locator("textarea#reason").fill("Synthetic replenishment for the AWS assessment");
  await page.locator("button[value=submit]").click();
  await page.waitForURL(/\/spr\/SPR-\d+/);
  await expect(page.getByTestId("spr-assignee")).toContainText("Janet");
  const spr = /SPR-\d+/.exec(page.url())![0];
  console.log("Product manager submitted", spr);
  return spr;
}

export async function approveStock(page: Page, origin: string, spr: string) {
  await page.goto(origin + "/outbox?type=spr_approval_request");
  const message = page.locator("details", { hasText: spr }).first();
  await message.locator("summary").click();
  const link = await message.locator("a[href*='/approve/']").first().getAttribute("href");
  assert(link && new URL(link).origin === origin);
  await page.goto(link);
  await page.locator("textarea[name=remarks]").fill("Synthetic purchase request checked");
  await page.getByTestId("approve-spr").click();
  await page.getByTestId("link-closed").waitFor();
  console.log("Assigned approver verified the signed link and closed the request");
}

export async function receive(page: Page, origin: string, spr: string, order: string, api: Api, isolated = false) {
  const purchasePath = "sprs/" + spr + "/purchase";
  const readPurchase = async () => {
    const response = await api(purchasePath);
    assert.equal(response.status, 200);
    return response.json();
  };
  if (isolated) assert.equal((await readPurchase()).status, "draft");
  await page.goto(origin + "/spr/" + spr);
  await page.locator("input[name=documentsDue]").fill(businessDate(addDays(new Date(), 2)));
  await page.locator("input[name=paymentDue]").fill(businessDate(addDays(new Date(), 5)));
  await page.locator("button[value=release]").click();
  await page.waitForURL(/\/shipments\/SHP-\d+/);
  const shipment = /SHP-\d+/.exec(page.url())![0];
  const detail = async () => {
    const response = await api("shipments/" + shipment);
    assert.equal(response.status, 200);
    const state = await response.json();
    assert(state.canRecordArrival);
    assert.deepEqual(state.arrivalItems, ["AB1234X"]);
    assert.equal(state.rows[0].ordered, 5);
    return state;
  };
  const initial = await detail();
  assert.equal(initial.rows[0].received, null);
  const arrive = (id: string, quantity: number) => api("shipments/" + shipment + "/arrivals", { method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": id }, body: JSON.stringify({ itemNo: initial.arrivalItems[0], quantity }) });
  const first = randomUUID();
  assert.equal((await arrive(first, 2)).status, 200);
  assert.equal((await arrive(first, 2)).status, 200);
  assert.equal((await detail()).rows[0].received, 2);
  await page.reload();
  await expect(page.getByTestId("qty-row-AB1234X").locator("td").nth(4)).toHaveText("2");
  if (isolated) {
    const sources = (await detail()).receiptSources;
    assert.deepEqual(sources.receiptNumbers, []);
    assert.deepEqual(sources.lines, [{ itemNo: "AB1234X", importedQty: 0, recordedQty: 2, receivedQty: 2 }]);
    const breakdown = page.getByTestId("receipt-sources");
    await breakdown.locator("summary").click();
    await expect(breakdown.getByRole("cell")).toHaveText(["0", "2", "2"]);
    const partial = await readPurchase();
    assert.equal(partial.received, 2);
    assert.equal(partial.remaining, 3);
    await page.goto(origin + "/spr/" + spr);
    await expect(page.getByTestId("purchase-receipts")).toContainText("2 of 5");
    const cancel = page.locator("button[value=cancel_remaining]");
    await page.locator("form").filter({ has: cancel }).locator("input[name=reason]").fill("Synthetic supplier shortfall");
    await cancel.click();
    await page.waitForURL(origin + "/shipments/" + shipment + "**");
    const closed = await readPurchase();
    assert.equal(closed.quantity, 2);
    assert.equal(closed.total, "20.20");
    assert.equal(closed.remaining, 0);
    assert.equal(closed.documentsDue, partial.documentsDue);
    assert.equal(closed.paymentDue, partial.paymentDue);
    const restore = (revision: number) => api(purchasePath, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "release", revision, quantity: 5, documentsDue: closed.documentsDue,
        paymentDue: closed.paymentDue, reason: "Synthetic supplier confirmed the original balance" }),
    });
    assert.equal((await restore(partial.revision)).status, 409);
    assert.equal((await restore(closed.revision)).status, 200);
    assert.equal((await readPurchase()).remaining, 3);
    console.log("Purchase verified partial cancellation on web, stale revision refusal and mobile amendment");
  }
  assert.equal((await arrive(randomUUID(), 3)).status, 200);
  assert.equal((await detail()).rows[0].received, 5);
  await page.reload();
  await expect(page.getByTestId("qty-row-AB1234X").locator("td").nth(4)).toHaveText("5");
  console.log("Purchase verified release, two partial arrivals and replay", shipment);
  const path = "orders/" + order + "/deliveries";
  const delivery = (key: string, quantity: number) => api(path, { method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ partNo: "AB1234X", quantity }) });
  const key = randomUUID();
  assert.equal((await delivery(key, 2)).status, 200);
  assert.equal((await delivery(key, 2)).status, 200);
  assert.equal((await delivery(key, 3)).status, 422);
  assert.equal((await delivery(randomUUID(), 4)).status, 422);
  const current = await (await api(path)).json();
  assert.equal(current.fulfilment.totalDelivered, 2);
  assert.equal(current.fulfilment.lines[0].remaining, 3);
  await page.goto(origin + "/orders/" + order);
  const mobile = await (await api("orders/" + order)).json();
  assert.equal(mobile.fulfilment.totalDelivered, 2);
  assert.equal(mobile.paid, true);
  assert(!mobile.canDownloadPi && !mobile.canDownloadExports);
  assert(!mobile.activity.some((event: { action: string }) => event.action.startsWith("proof_")));
  await expect(page.getByTestId("next-action")).toHaveText(mobile.nextAction);
  const row = page.getByTestId("fulfilment").getByRole("row").filter({ hasText: "AB1234X" });
  await expect(row.locator("td").nth(2)).toHaveText("2");
  await expect(row.locator("td").nth(3)).toHaveText("3");
  console.log("Outbound delivery verified across native API and web, including duplicate and excess requests", order);
}
