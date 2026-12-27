import { randomUUID } from "node:crypto";
import { checkProvider, providerCheckState } from "@/services/providerCheck";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { aiConfig, resolveAi, type AiConfig } from "@/adapters/aiConfig";
import { invokeModel } from "@/adapters/extractor/llm/providers";
import { paymentSpans } from "@/adapters/extractor/paymentAi";
import { readPdfText } from "@/adapters/extractor/pdfText";
import { saveApplicationSettings, settingsOf, withApplicationSettings } from "@/services/applicationSettings";
import { ingestDocument } from "@/services/intake";
import { readUpload } from "@/services/processing";
import { renderProofOfPayment } from "../../scripts/sample-data/pdfs";
import { createWorkspace, FARAH, SAM, readDataFile, type TestWorkspace } from "../helpers/workspace";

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
    await readUpload(next, readDataFile("golden/files/po-clean-a.pdf"), "file.pdf", "hash", "sales", "upload", null);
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
    await saveApplicationSettings(workspace.deps, admin, { ...settingsOf(workspace.deps.config), dailyCalls: 3 });
    vi.mocked(fetch).mockResolvedValueOnce(response({ type: "customer_po", confidence: 0.9, reason: "PO" }))
      .mockResolvedValueOnce(response({ fields: [] })).mockResolvedValueOnce(response({ text: "Updated" }));
    const deps = await withApplicationSettings(workspace.deps);
    await ingestDocument(deps, SAM, { channel: "upload", fileName: "order.pdf", sender: null, bytes: readDataFile("golden/files/po-clean-a.pdf") });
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
    expect(bodies).toEqual(["classification", "extraction", "reminder"]);
    expect(await deps.db.aiReading.count({ where: { status: "checked", proposals: null } })).toBe(3);
  });

  it("uses an admin-selected Anthropic key and parses structured results through the SDK", async () => {
    const deps = workspace.deps;
    await saveApplicationSettings(deps, admin, { ...settingsOf(deps.config), provider: "anthropic" });
    const selected = await withApplicationSettings(deps);
    const { bytes } = await renderProofOfPayment({ layout: "B", payerName: "Private Customer", amount: "1,100.00",
      currency: "USD", paymentDate: "2026-11-16", reference: "PI-1001", bankReference: "SECRET-REF" });
    const amount = paymentSpans(await readPdfText(bytes)).find(s => s.key === "amount")!;
    for (const answer of [{ type: "customer_po", confidence: 0.9, reason: "PO" }, { fields: [] },
      { amount: { id: amount.id, value: amount.value }, currency: null, reference: null }, { text: "Updated" }]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ type: "message", role: "assistant", id: "msg_test",
        stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 8, output_tokens: 5 } }));
    }
    await readUpload(selected, readDataFile("golden/files/po-clean-a.pdf"), "file.pdf", "hash", "sales", "upload");
    const proof = await readUpload(selected, bytes, "proof.pdf", "other", "finance", "upload", "proof_of_payment");
    expect(proof.readerNote).toContain("Anthropic checked");
    expect(await selected.llm?.readStructured(reminder)).toEqual({ text: "Updated" });
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(String(url)).toContain("api.anthropic.com/v1/messages");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-ant");
      expect(JSON.parse(String(init?.body)).model).toBe("claude-haiku-5-5");
    }
    expect(await deps.db.aiReading.count({ where: {
      model: "claude-haiku-5-5", status: "checked", inputTokens: 8, outputTokens: 5,
    } })).toBe(4);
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

  it("sends only supported proof tokens, caches by model and keeps email and private workspaces local", async () => {
    const deps = workspace.deps;
    const { bytes } = await renderProofOfPayment({ layout: "B", payerName: "Private Customer", amount: "1,100.00",
      currency: "USD", paymentDate: "2026-11-16", reference: "PI-1001", bankReference: "SECRET-REF" });
    const amount = paymentSpans(await readPdfText(bytes)).find(s => s.key === "amount")!;
    vi.mocked(fetch).mockImplementation(async () => response({ amount: { id: amount.id, value: amount.value }, currency: null, reference: null }));
    const input = { channel: "upload" as const, fileName: "proof.pdf", sender: null, bytes, chosenType: "proof_of_payment" as const };
    const first = await ingestDocument(deps, FARAH, input);
    const saved = await deps.db.document.findUniqueOrThrow({ where: { id: first.documentId } });
    expect(saved.readerNote).toMatch(/OpenAI checked/);
    expect(saved.readingId).toBeTruthy();
    await ingestDocument(deps, FARAH, input);
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(sent.input).not.toMatch(/Private|Customer|SECRET|bank|proof.pdf/i);
    expect(sent.text.format.name).toBe("payment");
    ai.preferences.openaiModel = "gpt-test";
    await ingestDocument(deps, FARAH, input);
    await readUpload(deps, bytes, "mail.pdf", "mail", "finance", "email", null);
    deps.config.dataPack = "spectra-originals";
    await readUpload(deps, bytes, "private.pdf", "private", "finance", "upload", null);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await deps.db.aiReading.count()).toBe(2);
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
