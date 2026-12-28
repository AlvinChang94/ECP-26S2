import { directProviders, type DirectProvider } from "./providerKeys";
import { z } from "zod";

export const providers = ["auto", "openai", "anthropic", "bedrock", "off"] as const;
export const providerNames = { openai: "OpenAI", anthropic: "Anthropic", bedrock: "Amazon Bedrock", off: "Off" };
const defaultBedrockModel = "apac.amazon.nova-lite-v1:0";
export const aiPreferences = z.strictObject({
  provider: z.enum(providers),
  openaiModel: z.string().regex(/^gpt-[a-z0-9.-]{1,70}$/),
  anthropicModel: z.string().regex(/^claude-[a-z0-9.-]{1,70}$/),
  bedrockModel: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{1,117}(?::[0-9]{1,6})?$/),
  dailyCalls: z.number().int().min(0).max(100),
  documents: z.boolean(),
  payments: z.boolean(),
  mailPdfs: z.boolean(),
  reminders: z.boolean(),
});
export type AiPreferences = z.infer<typeof aiPreferences>;
export type AiConfig = {
  preferences: AiPreferences;
  // Functions prevent credentials from being serialized with the application settings.
  key: (provider: DirectProvider) => string | undefined;
  keyRevision: (provider: DirectProvider) => string | undefined;
  managed: DirectProvider[];
  bedrockCap: number;
  synthetic: boolean;
};

export const aiDefaults: AiPreferences = {
  provider: "auto", bedrockModel: defaultBedrockModel, openaiModel: "gpt-6-luna", anthropicModel: "claude-haiku-5-5",
  dailyCalls: 10, documents: true, payments: true, mailPdfs: false, reminders: true,
};

export function aiConfig(synthetic: boolean, bedrockCap = 0): AiConfig {
  return { synthetic, bedrockCap, managed: [], key: () => undefined, keyRevision: () => undefined, preferences: { ...aiDefaults } };
}

export function resolveAi(config: AiConfig) {
  const prefs = config.preferences;
  // A failed read of the preferred credential pauses that provider. Never
  // silently send its workload to a different service.
  const provider = prefs.provider === "auto"
    ? directProviders.find(name => config.managed.includes(name)) ?? "bedrock" : prefs.provider;
  const model = provider === "openai" ? prefs.openaiModel : provider === "anthropic" ? prefs.anthropicModel : prefs.bedrockModel;
  const limit = provider === "bedrock" ? Math.min(prefs.dailyCalls, config.bedrockCap) : prefs.dailyCalls;
  const ready = config.synthetic && provider !== "off" && limit > 0 && (provider === "bedrock" || !!config.key(provider));
  return { provider, label: providerNames[provider], model, limit, ready };
}
