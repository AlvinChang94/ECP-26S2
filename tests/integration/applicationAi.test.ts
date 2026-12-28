import { DOCUMENT_SPECS } from "@/domain/documents";
import { loadDocument } from "@/services/documents";
import { suggestedDocumentType } from "@/domain/access";
import { PDFDocument } from "pdf-lib";
import { createCognito, identityConfig } from "@/adapters/cognito";
import { createAiReader } from "@/adapters/extractor/llm/providers";
import { readWholePdf } from "@/adapters/extractor/llm/wholePdf";
import { randomUUID } from "node:crypto";
import { checkProvider, providerCheckState } from "@/services/providerCheck";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { aiConfig, resolveAi, type AiConfig } from "@/adapters/aiConfig";
import { invokeModel } from "@/adapters/extractor/llm/providers";
import { pdfResponse } from "@/app/api/documents/pdf";
import { readLocalUpload } from "@/services/processing";
import { saveApplicationSettings, settingsOf, withApplicationSettings } from "@/services/applicationSettings";
import { confirmDocumentType, ingestDocument, needsTyping, receiveMailPdf, pathForRoute, parseDocumentType } from "@/services/intake";
import { readReceipt } from "@/services/processing";
import { renderProofOfPayment } from "../../scripts/sample-data/pdfs";
import { createWorkspace, FARAH, PETER, SAM, readDataFile, type TestWorkspace } from "../helpers/workspace";

const auth = createCognito(identityConfig({ AUTH_MODE: "cognito", COGNITO_CLIENT_ID: "web", COGNITO_POOL_ID: "ap-southeast-1_abc",
    COGNITO_DOMAIN: "https://test.auth.ap-southeast-1.amazoncognito.com" }, "http://localhost:3230")!);
const admin = { id: "alex", name: "Alex", role: "admin" as const };
const keys = { openai: "fake-oai", anthropic: "fake-ant" };
const reminder = { task: "reminder" as const, system: "Rephrase", user: "Example", schema: z.object({ text: z.string() }) };
let workspace: TestWorkspace;
let ai: AiConfig;
beforeEach(async () => {
  workspace = createWorkspace();
  const { deps } = workspace;
  deps.keys = { load: async name => keys[name], save: vi.fn(), remove: vi.fn() };
  await deps.db.appSetting.createMany({ data: Object.keys(keys).map(name => ({ key: "application.key." + name, value: "v1" })) });
  deps.config.ai = aiConfig(true, 3);
  ai = deps.config.ai = (await withApplicationSettings(deps)).config.ai;
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
});
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await workspace.cleanup(); });

function response(answer: unknown, status = "completed") {
  return Response.json({ id: "resp-1", status, usage: { input_tokens: 20, output_tokens: 10 },
    output: [{ type: "reasoning" }, { type: "message", role: "assistant",
      content: [{ type: "output_text", text: JSON.stringify(answer) }] }] }, { headers: { "x-request-id": "req-1" } });
}

describe("administrator provider checks", () => {
  const answer = { item: "OF-482", quantity: 7 };
  const probe = async () => {
    const { active } = await providerCheckState(workspace.deps);
    return checkProvider(workspace.deps, admin, active.revision, randomUUID());
  };

  it("charges a repeated form once and shares the daily allowance with normal requests", async () => {
    const { deps } = workspace;
    ai.preferences.dailyCalls = 2;
    const { active, last } = await providerCheckState(deps);
    expect(last).toBeNull();
    vi.mocked(fetch).mockResolvedValueOnce(response(answer)).mockResolvedValueOnce(response({ text: "Updated" }));
    const submit = checkProvider.bind(null, deps, admin, active.revision, randomUUID());
    const attempts = await Promise.allSettled([submit(), submit()]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.input).toBe("Synthetic test order for 7 units of item OF-482.");
    expect(body.text.format).toMatchObject({ name: "check", strict: true });
    expect(body.store).toBe(false);
    expect(await providerCheckState(deps)).toMatchObject({ used: 1, last: { passed: true }, blocked: null });
    expect(await deps.db.aiReading.findFirstOrThrow()).toMatchObject({ inputTokens: 20, outputTokens: 10, proposals: null });
    expect(await (await withApplicationSettings(deps)).llm?.readStructured(reminder)).toEqual({ text: "Updated" });
    expect((await providerCheckState(deps)).blocked).toMatch(/limit reached/);
    await expect(probe()).rejects.toThrow(/not sent/);
    expect(fetch).toHaveBeenCalledTimes(2);
    const audit = await deps.db.auditEvent.findMany({ where: { action: "ai_provider_checked" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: "alex", actorRole: "admin" });
    expect(JSON.stringify(audit)).not.toMatch(/OF-482|fake-|req-1/);
  });

  it("rejects a stale page and hides old checks after key rotation or model changes", async () => {
    const { deps } = workspace;
    const { active } = await providerCheckState(deps);
    vi.mocked(fetch).mockResolvedValueOnce(response(answer));
    await probe();
    expect((await providerCheckState(deps)).last?.passed).toBe(true);
    const model = ai.preferences.openaiModel;
    ai.preferences.openaiModel = "gpt-test";
    expect((await providerCheckState(deps)).last).toBeNull();
    await expect(checkProvider(deps, admin, active.revision, randomUUID())).rejects.toThrow(/changed/);
    ai.preferences.openaiModel = model;
    await deps.db.appSetting.update({ where: { key: "application.key.openai" }, data: { value: "v2" } });
    const rotated = await withApplicationSettings(deps);
    expect((await providerCheckState(rotated)).last).toBeNull();
    await expect(checkProvider(rotated, admin, active.revision, randomUUID())).rejects.toThrow(/changed/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never invokes a provider for business users, private data, paused AI, unreadable keys or zero deployment budget", async () => {
    const { deps } = workspace;
    const { active } = await providerCheckState(deps);
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send");
    await expect(checkProvider(deps, FARAH, active.revision, randomUUID())).rejects.toThrow(/administrator/);
    await expect(checkProvider(deps, admin, active.revision, "bad")).rejects.toThrow(/Refresh/);
    ai.synthetic = false;
    await expect(probe()).rejects.toThrow(/private/);
    ai.synthetic = true;
    ai.preferences.provider = "off";
    await expect(probe()).rejects.toThrow(/Select/);
    ai.preferences.provider = "auto";
    ai.key = () => undefined;
    await expect(probe()).rejects.toThrow(/Parameter Store/);
    ai.preferences.provider = "bedrock";
    ai.bedrockCap = 0;
    await expect(probe()).rejects.toThrow(/paused/);
    ai.preferences.dailyCalls = 0;
    await expect(probe()).rejects.toThrow(/daily/i);
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await deps.db.aiReading.count()).toBe(0);
  });

  it("checks Anthropic and Bedrock using the saved model and verifies the facts", async () => {
    ai.preferences.provider = "anthropic";
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ type: "message", role: "assistant", id: "msg_test",
      stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 8, output_tokens: 5 } }));
    await probe();
    expect((await providerCheckState(workspace.deps)).last?.passed).toBe(true);
    ai.preferences.provider = "bedrock";
    ai.preferences.bedrockModel = "amazon.nova-micro-v1:0";
    expect((await providerCheckState(workspace.deps)).last).toBeNull();
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      output: { message: { content: [{ text: JSON.stringify(answer) }] } }, stopReason: "end_turn", $metadata: {},
    } as never);
    await probe();
    expect(send.mock.calls[0][0]).toMatchObject({ input: { modelId: ai.preferences.bedrockModel } });
    expect(await providerCheckState(workspace.deps)).toMatchObject({ last: { passed: true }, used: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports provider failures without leaking credentials or falling back to another provider", async () => {
    const { deps } = workspace;
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ message: "sensitive" }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ message: "sensitive" }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ message: "sensitive" }, { status: 429 }))
      .mockResolvedValueOnce(response({ ...answer, quantity: 70 }))
      .mockRejectedValueOnce(new Error("sensitive"));
    for (const reason of [/denied/, /model ID/, /quota/, /example/, /connectivity/]) {
      await expect(probe()).rejects.toThrow(reason);
      const { last } = await providerCheckState(deps);
      expect(last?.message).toMatch(reason);
      expect(last?.passed).toBe(false);
    }
    expect(JSON.stringify(await deps.db.aiReading.findMany())).not.toMatch(/sensitive|fake-|OF-482|req-1/);
    expect(JSON.stringify(await deps.db.auditEvent.findMany())).not.toMatch(/sensitive|fake-|OF-482|req-1/);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("application AI", () => {
  it("defaults to OpenAI, then Anthropic, then deployment-limited Nova", () => {
    expect(resolveAi(ai)).toMatchObject({ provider: "openai", ready: true, limit: 10 });
    expect(resolveAi({ ...ai, managed: ["anthropic"] })).toMatchObject({ provider: "anthropic", ready: true });
    expect(resolveAi(aiConfig(true, 3))).toMatchObject({ provider: "bedrock", limit: 3 });
    expect(resolveAi(aiConfig(true)).ready).toBe(false);
    expect(resolveAi({ ...ai, synthetic: false }).ready).toBe(false);
    expect(JSON.stringify(ai)).not.toMatch(/fake-/);
  });

  it("ignores stale process preferences and credentials when reloading a worker job", async () => {
    const { deps } = workspace;
    deps.config.showMargin = true;
    deps.config.ai.preferences.provider = "anthropic";
    await deps.db.appSetting.deleteMany({ where: { key: { startsWith: "application.key." } } });
    const fresh = await withApplicationSettings(deps);
    expect(fresh.config.showMargin).toBe(false);
    expect(fresh.config.ai.key("anthropic")).toBeUndefined();
    expect(resolveAi(fresh.config.ai)).toMatchObject({ provider: "bedrock", limit: 3 });
  });

  it("only permits validated admin edits, audits them and refreshes worker and web preferences", async () => {
    const deps = workspace.deps;
    const input = { ...settingsOf(deps.config), provider: "anthropic", dailyCalls: 6, showMargin: true,
      latePaymentAfterDays: 3, reminders: false, documents: false, payments: false };
    await expect(saveApplicationSettings(deps, SAM, input)).rejects.toThrow(/administrator/);
    for (const change of [{ dailyCalls: -1 }, { openaiModel: "sk-not-a-model" }, { apiKey: "secret" }, { shipDateAlertDays: 99 }]) {
      await expect(saveApplicationSettings(deps, admin, { ...input, ...change })).rejects.toThrow();
    }
    await saveApplicationSettings(deps, admin, input);
    const next = await withApplicationSettings(deps);
    expect(settingsOf(next.config)).toEqual(input);
    const saved = await deps.db.appSetting.findMany({ where: { key: { in: Object.keys(input).map(name => "application." + name) } } });
    expect(saved).toHaveLength(Object.keys(input).length);
    expect(resolveAi(next.config.ai).provider).toBe("anthropic");
    expect(next.llm).toBeNull();
    expect(resolveAi(deps.config.ai).provider).toBe("openai");
    const events = await deps.db.auditEvent.findMany();
    expect(events).toHaveLength(7);
    expect(JSON.stringify([events, await deps.db.appSetting.findMany()])).not.toMatch(/fake-|apiKey/);
    await readLocalUpload(next, readDataFile("golden/files/po-clean-a.pdf"), "file.pdf", "sales", null);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not switch to a different provider when the chosen one has no key", async () => {
    await workspace.deps.db.appSetting.delete({ where: { key: "application.key.anthropic" } });
    const config = (await withApplicationSettings(workspace.deps)).config.ai;
    workspace.deps.config.ai = config;
    const settings = { ...settingsOf(workspace.deps.config), provider: "anthropic" };
    await expect(saveApplicationSettings(workspace.deps, admin, settings)).rejects.toThrow(/key/);
    config.preferences.provider = "anthropic";
    expect(resolveAi(config).ready).toBe(false);
    await expect(invokeModel(config, reminder)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses OpenAI strict JSON on the general upload path and caps reminder requests with the same budget", async () => {
    await saveApplicationSettings(workspace.deps, admin, { ...settingsOf(workspace.deps.config), dailyCalls: 2 });
    vi.mocked(fetch).mockResolvedValueOnce(response({ type: "customer_po", fields: [{ key: "poNumber", value: "TEST", page: 1 }] })).mockResolvedValueOnce(response({ text: "Updated" }));
    const deps = await withApplicationSettings(workspace.deps);
    deps.auth = auth;
    const receipt = await ingestDocument(deps, SAM, { channel: "upload", fileName: "order.pdf", sender: null, bytes: readDataFile("golden/files/po-clean-a.pdf") });
    await readReceipt(deps, receipt.documentId);
    expect(await deps.llm?.readStructured(reminder)).toEqual({ text: "Updated" });
    expect(await deps.llm?.readStructured(reminder)).toBeNull();
    const bodies = vi.mocked(fetch).mock.calls.map(([url, init]) => {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-oai");
      const request = JSON.parse(String(init?.body));
      expect(request.store).toBe(false);
      expect(request.text.format).toMatchObject({ strict: true, type: "json_schema", schema: { additionalProperties: false } });
      return request.text.format.name;
    });
    expect(bodies).toEqual(["pdf", "reminder"]);
    expect(await deps.db.aiReading.count({ where: { status: "checked", proposals: null } })).toBe(2);
  });

  it("uses an admin-selected Anthropic key and parses structured results through the SDK", async () => {
    const deps = workspace.deps;
    await saveApplicationSettings(deps, admin, { ...settingsOf(deps.config), provider: "anthropic" });
    const selected = await withApplicationSettings(deps);
    const { bytes } = await renderProofOfPayment({ layout: "B", payerName: "Private Customer", amount: "1,100.00",
      currency: "USD", paymentDate: "2026-11-16", reference: "PI-1001", bankReference: "SECRET-REF" });
    for (const answer of [{ type: "customer_po", fields: [] },
      { type: "proof_of_payment", fields: [{ key: "amount", value: "1,100.00", page: 1 }] }, { text: "Updated" }]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ type: "message", role: "assistant", id: "msg_test",
        stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 8, output_tokens: 5 } }));
    }
    const reader = createAiReader(selected.db, selected.config.ai);
    await readWholePdf(reader, selected.config, readDataFile("golden/files/po-clean-a.pdf"), "sales-one", "sales", "upload", null);
    const proof = await readWholePdf(reader, selected.config, bytes, "proof-one", "finance", "upload", "proof_of_payment");
    expect(proof?.draft).toMatchObject({ amount: { value: "1,100.00", page: 1 } });
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)).messages[0].content[0]).toMatchObject({
      type: "document", source: { media_type: "application/pdf", data: Buffer.from(bytes).toString("base64") },
    });
    expect(await selected.llm?.readStructured(reminder)).toEqual({ text: "Updated" });
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(String(url)).toContain("api.anthropic.com/v1/messages");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-ant");
      expect(JSON.parse(String(init?.body)).model).toBe("claude-haiku-5-5");
    }
    expect(await deps.db.aiReading.count({ where: {
      model: "claude-haiku-5-5", status: "checked", inputTokens: 8, outputTokens: 5,
    } })).toBe(3);
  });

  it("can select Bedrock explicitly even with both direct keys", async () => {
    await saveApplicationSettings(workspace.deps, admin, { ...settingsOf(workspace.deps.config), provider: "bedrock", bedrockModel: "amazon.nova-micro-v1:0" });
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      output: { message: { content: [{ text: '{"text":"Updated"}' }] } }, stopReason: "end_turn", $metadata: {},
    } as never);
    const deps = await withApplicationSettings(workspace.deps);
    expect(await deps.llm?.readStructured(reminder)).toEqual({ text: "Updated" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ input: { modelId: "amazon.nova-micro-v1:0" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses one Finance request and keeps the proof out of matching until explicit review", async () => {
    const deps = { ...workspace.deps, auth };
    const { bytes } = await renderProofOfPayment({ layout: "B", payerName: "Private Customer", amount: "1,100.00",
      currency: "USD", paymentDate: "2026-11-16", reference: "PI-1001", bankReference: "SECRET-REF" });
    const reviewed = { amount: "1,100.00", currency: "USD", reference: "PI-1001" };
    vi.mocked(fetch).mockResolvedValueOnce(response({ type: "proof_of_payment",
      fields: Object.entries(reviewed).map(([key, value]) => ({ key, value, page: 1 })) }));
    const input = { channel: "upload" as const, fileName: "proof.pdf", sender: null, bytes, requestId: "retry" };
    const { documentId } = await ingestDocument(deps, FARAH, input);
    await readReceipt(deps, documentId);
    const saved = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(saved).toMatchObject({ wholePdf: true, detectedType: "proof_of_payment", reference: null, fieldsJson: "[]" });
    expect(await deps.db.paymentProof.count()).toBe(0);
    expect((await ingestDocument(deps, FARAH, input)).documentId).toBe(documentId);
    await readReceipt(deps, documentId);
    await confirmDocumentType(deps, FARAH, documentId, "proof_of_payment", { typedValues: reviewed });
    expect(await deps.db.paymentProof.count()).toBe(1);
    expect(await deps.db.order.count({ where: { paymentConfirmedAt: { not: null } } })).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(sent.input[0].content[0].file_data).toBe("data:application/pdf;base64," + Buffer.from(bytes).toString("base64"));
    expect(sent.instructions).toContain("beneficiary");
    expect(sent.input[0].content[1].text).not.toContain("customer_po");
  });

  it("keeps the local draft on failure, refusal, incomplete output or throttling with no cross-provider retry", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ text: "Partial" }, "incomplete"))
      .mockResolvedValueOnce(Response.json({ error: "secret" }, { status: 429 }))
      .mockResolvedValueOnce(response({ invalid: true }))
      .mockResolvedValueOnce(Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal" }] }] }));
    const deps = await withApplicationSettings(workspace.deps);
    for (let i = 0; i < 4; i++) expect(await deps.llm?.readStructured(reminder)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(await deps.db.aiReading.count({ where: { status: "throttled" } })).toBe(1);
    expect(await deps.db.aiReading.count({ where: { status: "checked" } })).toBe(0);
  });
});

describe("whole PDF reading", () => {
  const input = { channel: "upload" as const, wholePdf: true, sender: null, fileName: "private-name.pdf", requestId: "single" };
  const purchase = { ...PETER, id: "peter" };

  it.each([
    ["customer_po", SAM, "po-clean-a"],
    ["proforma_invoice", SAM, "doc-proforma-invoice"],
    ["vendor_po", PETER, "doc-vendor-po"],
    ["vendor_invoice", PETER, "ship-all-matching-invoice"],
    ["packing_list", PETER, "ship-all-matching-packing-list"],
    ["goods_receipt", PETER, "ship-with-receipt-note-grn"],
    ["awb_bl", PETER, "ship-all-matching-awb"],
    ["import_permit", PETER, "ship-all-matching-permit"],
    ["proof_of_payment", FARAH, "pop-exact"],
  ] as const)("reviews and routes %s without another request", async (type, actor, name) => {
    const deps = { ...workspace.deps, auth };
    const pdf = { bytes: readDataFile("golden/files/" + name + ".pdf"), fileName: "document.pdf" };
    // Use the fixture's known layout as a stand-in for the remote provider.
    const { fields } = await deps.extractor.extract(pdf, type);
    const proposed = fields.filter(field => field.value).map(({ key, value, page }) => ({ key, value, page: page ?? 1 }));
    vi.mocked(fetch).mockResolvedValueOnce(response({ type, fields: proposed }));
    const { documentId: id } = await ingestDocument(deps, actor, { ...pdf, channel: "upload", sender: null });
    await readReceipt(deps, id);
    const { document, values } = await loadDocument(deps, id);
    expect(document).toMatchObject({ wholePdf: true, detectedType: type, confirmedType: null,
      routedKind: null, extractorName: "OpenAI · full PDF" });
    expect(values).toEqual({});
    const draft: Record<string, { value: string }> = JSON.parse(document.pdfDraftJson!);
    const typedValues = Object.fromEntries(Object.entries(draft).map(([key, entry]) => [key, entry.value]));
    expect(Object.keys(typedValues).length).toBeGreaterThan(1);
    const route = await confirmDocumentType(deps, actor, id, type, { typedValues });
    expect(route.kind).toBe(DOCUMENT_SPECS[type].routesTo);
    expect((await loadDocument(deps, id)).values).toEqual(typedValues);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends all scanned pages once, isolates drafts, and routes only reviewed values", async () => {
    const deps = { ...workspace.deps, auth };
    const pdf = await PDFDocument.create();
    for (let page = 0; page < 7; page++) pdf.addPage().drawLine({ start: { x: 5, y: 10 }, end: { x: 15, y: 20 } });
    const bytes = await pdf.save();
    vi.mocked(fetch).mockResolvedValueOnce(response({ type: "vendor_po", fields: [
      { key: "poNumber", value: "PO-123", page: 7 },
      { key: "currency", value: "USD", page: 1 }, { key: "currency", value: "SGD", page: 1 },
      { key: "totalAmount", value: "500", page: 8 }, { key: "lines[99].partNo", value: "x", page: 2 },
      { key: "notAField", value: "x", page: 1 },
    ] }));
    const { documentId: id } = await ingestDocument(deps, purchase, { ...input, bytes });
    await expect(ingestDocument(deps, purchase, { ...input, bytes, wholePdf: false })).rejects.toThrow(/already used/);
    await readReceipt(deps, id);
    const row = await deps.db.document.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ processing: "ready", typeStatus: "detected", detectedType: "vendor_po", fieldsJson: "[]", reference: null });
    expect(JSON.parse(row.pdfDraftJson!)).toEqual({ poNumber: { value: "PO-123", page: 7 } });
    expect(await needsTyping(deps, row)).toBe(true);
    expect(suggestedDocumentType("purchase", row, 0)).toBeNull();
    await expect(confirmDocumentType(deps, purchase, id, "vendor_po")).rejects.toThrow(/Review/);
    await confirmDocumentType(deps, purchase, id, "vendor_po", { typedValues: { poNumber: "PO-128" } });
    expect(await deps.db.document.findUnique({ where: { id } })).toMatchObject({ reference: "PO-128", confirmedType: "vendor_po" });
    await readWholePdf(createAiReader(deps.db, ai), deps.config, bytes, id, "purchase", "upload", null);
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = String(vi.mocked(fetch).mock.calls[0][1]?.body);
    expect(body).not.toContain(input.fileName);
    expect(JSON.parse(body)).toMatchObject({ store: false, input: [{ role: "user", content: [
      { type: "input_file", filename: "document.pdf", file_data: "data:application/pdf;base64," + Buffer.from(bytes).toString("base64") },
      { type: "input_text" },
    ] }] });
    expect((await providerCheckState(deps)).used).toBe(1);
  });

  it("blocks private workspaces, mail by default and disabled document or payment reading", async () => {
    const deps = { ...workspace.deps, auth };
    const bytes = readDataFile("golden/files/po-clean-a.pdf");
    const read = () => readWholePdf(createAiReader(deps.db, ai), deps.config, bytes, "blocked", "sales", "upload", null);
    ai.preferences.payments = false;
    await expect(ingestDocument(deps, FARAH, { ...input, bytes })).rejects.toThrow(/Whole PDF/);
    await expect(ingestDocument(deps, SAM, { ...input, bytes, channel: "email" })).rejects.toThrow(/Whole PDF/);
    ai.preferences.documents = false;
    expect(await read()).toBeNull();
    ai.preferences.documents = true;
    ai.preferences.provider = "off";
    expect(await read()).toBeNull();
    ai.preferences.provider = "openai";
    deps.config.dataPack = "spectra-originals";
    expect(await read()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps unsupported material, wrong-role answers and incomplete responses out of business fields", async () => {
    const { db, config } = workspace.deps;
    const read = () => readWholePdf(createAiReader(db, ai), config, readDataFile("golden/files/po-clean-a.pdf"), randomUUID(), "sales", "upload", null);
    const fields = [{ key: "poNumber", value: "bad", page: 1 }];
    vi.mocked(fetch).mockResolvedValueOnce(response({ type: "export_certificate", fields }))
      .mockResolvedValueOnce(response({ type: "vendor_po", fields }))
      .mockResolvedValueOnce(response({ type: "customer_po", fields }, "incomplete"));
    expect(await read()).toMatchObject({ type: null, draft: {}, note: expect.stringMatching(/export certificate/) });
    expect(await read()).toMatchObject({ type: null, draft: {} });
    expect(await read()).toBeNull();
  });
});

describe("PDF safeguards across entry points", () => {
  const bytes = readDataFile("golden/files/po-clean-a.pdf");
  const input = { bytes, fileName: "order.pdf", sender: null, channel: "upload" as const };
  const answer = { type: "customer_po", fields: [{ key: "poNumber", value: "ONE", page: 1 }] };

  it("uses the configured Bedrock model with raw PDF bytes and checks provider size before charging", async () => {
    const deps = { ...workspace.deps, auth };
    ai.preferences.provider = "bedrock";
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      output: { message: { content: [{ text: JSON.stringify(answer) }] } }, stopReason: "end_turn", $metadata: {},
    } as never);
    const { documentId } = await ingestDocument(deps, SAM, input);
    await readReceipt(deps, documentId);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ input: { messages: [{ role: "user", content: [
      { document: { format: "pdf", name: "Document", source: { bytes } } }, { text: expect.any(String) },
    ] }] } });
    expect(await createAiReader(deps.db, ai).readStructured({ ...reminder, task: "pdf",
      bytes: new Uint8Array(4_500_001), purpose: "documents", documentId: "large" })).toBeNull();
    expect((await providerCheckState(deps)).used).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never resends to another provider and keeps local-only uploads local even after retyping", async () => {
    const deps = { ...workspace.deps, auth };
    const queued = await ingestDocument(deps, SAM, input);
    ai.preferences.provider = "anthropic";
    const local = await ingestDocument(deps, SAM, { ...input, wholePdf: false });
    await readReceipt(deps, queued.documentId);
    await readReceipt(deps, local.documentId);
    const draft = await deps.db.document.findUniqueOrThrow({ where: { id: queued.documentId } });
    expect(draft).toMatchObject({ pdfProvider: "openai", extractorName: "PDF text", fieldsJson: "[]" });
    expect(JSON.parse(draft.pdfDraftJson!)).toHaveProperty("poNumber");
    await confirmDocumentType(deps, SAM, local.documentId, "proforma_invoice");
    expect(fetch).not.toHaveBeenCalled();
    expect(await deps.db.aiReading.count()).toBe(0);
  });

  it("uses local values on a failed response or exhausted budget without a second AI call", async () => {
    const deps = { ...workspace.deps, auth };
    ai.preferences.dailyCalls = 1;
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 429 }));
    for (let n = 0; n < 2; n++) {
      const { documentId } = await ingestDocument(deps, SAM, input);
      await readReceipt(deps, documentId);
      const row = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
      expect(row).toMatchObject({ detectedType: "customer_po", reference: null, attempts: 1, processing: "ready" });
      expect(row.readerNote).toContain("local draft");
      expect(JSON.parse(row.pdfDraftJson!)).toHaveProperty("poNumber");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends mail only when enabled at both receipt and processing and never confirms mail", async () => {
    const deps = { ...workspace.deps, auth };
    deps.config.mail = { bucket: "mail", queueUrl: "test" };
    vi.mocked(fetch).mockResolvedValueOnce(response(answer));
    for (const [receive, process] of [[false, true], [true, false], [true, true]]) {
      ai.preferences.mailPdfs = receive;
      const message = { ...input, sender: "staff@example.org", requestId: randomUUID() };
      const { documentId } = await receiveMailPdf(deps, "sales", message);
      ai.preferences.mailPdfs = process;
      await readReceipt(deps, documentId);
      expect((await receiveMailPdf(deps, "sales", message)).documentId).toBe(documentId);
      const row = await deps.db.document.findUniqueOrThrow({ where: { id: documentId } });
      expect(row.typeStatus).toBe("detected");
      expect(row.extractorName?.includes("OpenAI")).toBe(receive && process);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("avoids broken links for restricted roles and refuses a changed source PDF", async () => {
    const deps = { ...workspace.deps, auth };
    const { documentId } = await ingestDocument(deps, SAM, input);
    const route = { kind: "order" as const, path: "/orders/TEST/review", routedId: "TEST" };
    expect(pathForRoute(documentId, route, SAM, { sales: ["inbox"] })).toBe("/documents/" + documentId);
    expect(pathForRoute(documentId, route, SAM, { sales: ["inbox", "poReview"] })).toBe(route.path);
    expect(() => parseDocumentType("constructor")).toThrow(/known document/);
    vi.spyOn(deps.files, "get").mockResolvedValueOnce(new Uint8Array([1]));
    expect((await pdfResponse(deps, "sales", documentId)).status).toBe(409);
    expect((await pdfResponse(deps, "sales", documentId)).status).toBe(200);
  });
});
