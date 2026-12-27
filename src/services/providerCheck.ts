import { z } from "zod";
import { resolveAi, type AiConfig } from "@/adapters/aiConfig";
import { counterName, failureStatus, invokeModel, reserveAttempt } from "@/adapters/extractor/llm/providers";
import type { Actor } from "@/domain/audit";
import { sha256OfText } from "@/domain/hash";
import { recordAudit } from "./audit";
import type { Deps } from "./deps";
import { requireThat, UserError } from "./errors";

const messages = {
  checked: "The model returned the correct item and quantity.",
  denied: "Access denied. Check the provider credentials and model permissions.",
  model: "The provider could not use this model. Check the saved model ID and access.",
  throttled: "The provider limited this request. Check its quota before retrying.",
  unavailable: "The provider did not complete the request. Check connectivity and try again later.",
  rejected: "The reply did not match the example. Check that the model supports structured output.",
};
type Outcome = keyof typeof messages;

// Bind a check to the selected model and opaque SSM revision, never to the secret itself.
function target(ai: AiConfig) {
  const active = resolveAi(ai);
  const { model, provider } = active;
  const version = provider === "openai" || provider === "anthropic" ? ai.keyRevision(provider) : null;
  const revision = "check-v1-" + provider + "-" + sha256OfText(JSON.stringify([model, version]));
  return { ...active, revision };
}

function pauseReason(ai: AiConfig, used: number) {
  const { preferences } = ai;
  const { provider, label, limit, ready } = resolveAi(ai);
  if (!ai.synthetic) return "AI requests are disabled for private data.";
  if (provider === "off") return "Select a provider and save settings to enable checks.";
  if (!preferences.dailyCalls) return "The daily request limit is zero. Increase it and save settings to test.";
  if (provider === "bedrock" && !ai.bedrockCap) return preferences.provider === "auto"
    ? "Bedrock is paused on this deployment. Automatic selection needs an OpenAI or Anthropic key."
    : "Bedrock is paused on this deployment. Changing the model ID cannot enable requests.";
  if (!ready && provider !== "bedrock") return ai.managed.includes(provider)
    ? "The saved key is unavailable. Check Parameter Store access."
    : "Save the " + label + " API key below to test this provider.";
  if (used >= limit) return "Daily request limit reached. The allowance resets at midnight UTC.";
  return null;
}

type CheckDeps = Pick<Deps, "config" | "db" | "clock">;

export async function providerCheckState({ config: { ai }, db }: CheckDeps) {
  const active = target(ai);
  const [counter, last] = await Promise.all([
    db.counter.findUnique({ where: { name: counterName(ai) }, select: { value: true } }),
    db.aiReading.findFirst({ where: { revision: active.revision, model: active.model },
      orderBy: { createdAt: "desc" }, select: { createdAt: true, status: true } }),
  ]);
  const used = counter?.value ?? 0;
  const busy = last?.status === "pending" && last.createdAt.getTime() + 60_000 > Date.now();
  const outcome = last && Object.hasOwn(messages, last.status) ? last.status as Outcome : null;
  return {
    active, used, blocked: pauseReason(ai, used) ?? (busy ? "A check is in progress. Refresh shortly." : null),
    last: last ? { at: last.createdAt, passed: outcome === "checked", busy,
      message: outcome ? messages[outcome] : busy ? "Waiting for the provider." : "The last check did not finish." } : null,
  };
}

function category(error: unknown, responded: boolean): Outcome {
  if (error instanceof Error) {
    const status = "status" in error ? error.status : null;
    if (status === 401 || status === 403 || error.name === "AccessDeniedException") return "denied";
    if (status === 400 || status === 404 || error.name === "ValidationException" || error.name === "ResourceNotFoundException") return "model";
  }
  return failureStatus(error, responded);
}

/** An explicit admin action. The browser supplies neither the prompt nor the provider. */
export async function checkProvider(deps: CheckDeps, actor: Actor, revision: string, token: string) {
  requireThat(actor.role === "admin", "Only an IT administrator can test AI providers.");
  const ai = deps.config.ai;
  const active = target(ai);
  requireThat(active.revision === revision && z.uuid().safeParse(token).success, "Provider settings changed. Refresh before testing.");
  const blocked = pauseReason(ai, 0);
  if (blocked) throw new UserError(blocked);
  // A repeated form submission reuses the ID. The attempt and UTC counter commit together.
  const id = sha256OfText(JSON.stringify([revision, token]));
  const reserved = await reserveAttempt(deps.db, ai, id, revision);
  requireThat(reserved, "Check not sent. Refresh to see the latest result and daily allowance.");
  const schema = z.strictObject({ item: z.string(), quantity: z.number() });
  let status: Outcome;
  let usage: { inputTokens?: number; outputTokens?: number } | undefined;
  try {
    const result = await invokeModel(ai, {
      task: "check", system: "Extract the single item code as item and the number of units as quantity.",
      user: "Synthetic test order for 7 units of item OF-482.", schema,
    });
    usage = { inputTokens: result.inputTokens, outputTokens: result.outputTokens };
    const value = schema.parse(JSON.parse(result.text ?? ""));
    status = value.item === "OF-482" && value.quantity === 7 ? "checked" : "rejected";
  } catch (error) {
    status = category(error, !!usage);
  }
  // Retain no provider body, error message, headers or prompt.
  await deps.db.$transaction(async db => {
    await db.aiReading.update({ where: { id }, data: { status, ...usage } });
    await recordAudit({ db, clock: deps.clock }, {
      actor, action: "ai_provider_checked", entityType: "system", entityId: id,
      summary: actor.name + " tested " + active.label + " (" + active.model + "). " + messages[status],
    });
  });
  if (status !== "checked") throw new UserError(messages[status]);
  return messages.checked;
}
