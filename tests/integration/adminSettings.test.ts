import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, type SSMClient } from "@aws-sdk/client-ssm";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { resolveAi } from "@/adapters/aiConfig";
import { createCognito, identityConfig } from "@/adapters/cognito";
import { ParameterStoreKeys } from "@/adapters/providerKeys";
import { SES_SIMULATOR, emailRouteKey, syncEmailPolicy } from "@/adapters/emailPolicy";
import { SesNotifier, type SesSender } from "@/adapters/sesNotifier";
import { withApplicationSettings } from "@/services/applicationSettings";
import { changeProviderKey } from "@/services/credentials";
import { saveEmailSettings, getEmailSettings, savePersonRoutes } from "@/services/emailSettings";
import { createWorkspace, SAM, type TestWorkspace } from "../helpers/workspace";

let workspace: TestWorkspace;
const admin = { id: "alex", name: "Alex", role: "admin" as const };
const prefix = "/orderflow/assessment/ai";
const secret = "sk-proj-dummy-value-abc123";
const replacement = "sk-proj-dummy-value-def456";
const other = "sk-ant-dummy-value-ghi789";
const sender = "approved@example.org";
const inbox = "allowed@example.org";
const config = identityConfig({ AUTH_MODE: "cognito", COGNITO_CLIENT_ID: "web", COGNITO_POOL_ID: "ap-southeast-1_abc",
  COGNITO_DOMAIN: "https://test.auth.ap-southeast-1.amazoncognito.com" }, "http://localhost:3230")!;

beforeEach(() => {
  workspace = createWorkspace();
  workspace.deps.auth = createCognito(config);
  workspace.deps.config.identity = config;
});
afterEach(async () => { await workspace.cleanup(); });

describe("admin API keys", () => {
  it("reads only encrypted versions, picks up replacements across processes and audits without values", async () => {
    const deps = workspace.deps;
    const versions = new Map<string, string>();
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof PutParameterCommand) {
        expect(command.input).toMatchObject({ Tier: "Standard", Type: "SecureString", Overwrite: true });
        const Version = versions.size + 1;
        versions.set(command.input.Name + ":" + Version, command.input.Value!);
        return { Version };
      }
      if (command instanceof GetParameterCommand) {
        expect(command.input.WithDecryption).toBe(true);
        const name = command.input.Name!;
        return { Parameter: { Type: "SecureString", Version: Number(name.split(":")[1]), Value: versions.get(name) } };
      }
      if (command instanceof DeleteParameterCommand) return {};
      throw new Error("Unexpected AWS request");
    });
    const client = { send } as unknown as Pick<SSMClient, "send">;
    deps.keys = new ParameterStoreKeys(prefix, config.region, client);
    const worker = { ...deps, keys: new ParameterStoreKeys(prefix, config.region, client) };
    await expect(changeProviderKey(deps, SAM, "openai", "save", secret)).rejects.toThrow(/administrator/);
    await expect(changeProviderKey(deps, admin, "anthropic", "save", secret)).rejects.toThrow(/format/);
    await expect(changeProviderKey(deps, admin, "other", "save", secret)).rejects.toThrow(/provider/);
    expect(send).not.toHaveBeenCalled();
    await changeProviderKey(deps, admin, "anthropic", "save", other);
    await changeProviderKey(deps, admin, "openai", "save", secret);
    const first = await withApplicationSettings(worker);
    expect(resolveAi(first.config.ai)).toMatchObject({ provider: "openai", ready: true });
    expect(first.config.ai.key("openai")).toBe(secret);
    await changeProviderKey(deps, admin, "openai", "save", replacement);
    const rotated = await withApplicationSettings(first);
    expect(rotated.config.ai.key("openai")).toBe(replacement);
    await changeProviderKey(deps, admin, "openai", "remove", "");
    const current = await withApplicationSettings(rotated);
    expect(current.config.ai.key("openai")).toBeUndefined();
    expect(resolveAi(current.config.ai).provider).toBe("anthropic");
    const audit = await deps.db.auditEvent.findMany();
    expect(audit).toHaveLength(4);
    expect(JSON.stringify([audit, await deps.db.appSetting.findMany(), rotated.config.ai])).not.toContain("dummy-value");
  });

  it("fails closed on unreadable keys and redacts AWS failures", async () => {
    const deps = workspace.deps;
    const fail = vi.fn(async () => { throw new Error(secret); });
    deps.keys = { save: fail, remove: fail, load: fail };
    await expect(changeProviderKey(deps, admin, "openai", "save", secret)).rejects.toThrow(/Check Parameter Store/);
    expect(await deps.db.auditEvent.count()).toBe(0);
    await deps.db.appSetting.create({ data: { key: "application.key.openai", value: "1:missing" } });
    await deps.db.appSetting.create({ data: { key: "application.key.anthropic", value: "1:available" } });
    deps.keys.load = async provider => provider === "anthropic" ? other : fail();
    const snapshot = await withApplicationSettings(deps);
    expect(resolveAi(snapshot.config.ai)).toMatchObject({ provider: "openai", ready: false });
  });
});

describe("approved SES delivery", () => {
  it("validates the sender, default inbox and per-person routes at save and dispatch", async () => {
    const { deps } = workspace;
    await syncEmailPolicy(deps.db, { sender, inbox });
    const region = "ap-southeast-1";
    deps.config.notifier = { kind: "ses", region };
    const status = vi.fn(async () => "verified" as const);
    deps.emailIdentities = { kind: "ses", status };
    expect((await getEmailSettings(deps)).recipient.status).toBe("simulator");
    expect(status).toHaveBeenCalledTimes(1);
    const staffAddress = "janet@spectra.example";
    const outside = "outside@example.org";
    await expect(saveEmailSettings(deps, admin, { sender, recipient: outside })).rejects.toThrow(/approved/);
    await expect(saveEmailSettings(deps, admin, { sender: outside, recipient: inbox })).rejects.toThrow(/approved/);
    await expect(savePersonRoutes(deps, admin, [{ staffAddress, deliverTo: outside }])).rejects.toThrow(/approved/);
    status.mockRejectedValueOnce(new Error("no permission"));
    await expect(saveEmailSettings(deps, admin, { sender, recipient: inbox })).rejects.toThrow(/confirm/);
    await saveEmailSettings(deps, admin, { sender: inbox, recipient: inbox });
    await savePersonRoutes(deps, admin, [{ staffAddress, deliverTo: SES_SIMULATOR }]);
    const send = vi.fn(async (command: SendEmailCommand) => {
      expect(command.input.FromEmailAddress).toBe(inbox);
      return { MessageId: "fake" };
    });
    const notifier = new SesNotifier(deps.db, deps.clock, region, { send } as unknown as SesSender);
    const message = { type: "spr_reminder" as const, channel: "email" as const, toName: "Janet", toAddress: staffAddress, subject: "Reminder", body: "Review." };
    await notifier.send(message);
    await notifier.send({ ...message, toAddress: "someone@example.org" });
    expect(send.mock.calls.map(([command]) => command.input.Destination?.ToAddresses)).toEqual([[SES_SIMULATOR], [inbox]]);
    await deps.db.appSetting.update({ where: { key: emailRouteKey(staffAddress) }, data: { value: outside } });
    const blocked = await notifier.send(message);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await deps.db.outboxMessage.findUniqueOrThrow({ where: { id: blocked.id } })).dispatchState).toBe("review");
  });
});
