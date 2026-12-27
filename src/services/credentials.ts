import { providerNames } from "@/adapters/aiConfig";
import { directProviders, type DirectProvider } from "@/adapters/providerKeys";
import type { Actor } from "@/domain/audit";
import type { Deps } from "./deps";
import { recordAudit } from "./audit";
import { requireThat, UserError } from "./errors";

export const KEY_PREFIX = "application.key.";

export async function changeProviderKey(deps: Deps, actor: Actor, provider: string, operation: string, input: string) {
  requireThat(actor.role === "admin", "Only an IT administrator can change API keys.");
  requireThat(deps.auth && deps.keys && deps.config.ai.synthetic, "Secure key storage is unavailable for this workspace.");
  requireThat(provider === "openai" || provider === "anthropic", "Unknown provider.");
  requireThat(operation === "save" || operation === "remove", "Unknown key operation.");
  const name = providerNames[provider];
  const key = KEY_PREFIX + provider;
  const secret = input.trim();
  if (operation === "save") {
    const valid = provider === "anthropic" ? /^sk-ant-[A-Za-z0-9_.-]{12,}$/ : /^sk-(?!ant-)[A-Za-z0-9_.-]{12,}$/;
    requireThat(secret.length <= 4096 && valid.test(secret), "Check the format of the " + name + " API key.");
  } else {
    requireThat(await deps.db.appSetting.findUnique({ where: { key } }), "There is no dashboard key to remove.");
  }
  try {
    const revision = operation === "save" ? await deps.keys.save(provider, secret) : null;
    if (operation === "remove") await deps.keys.remove(provider);
    await deps.db.$transaction(async db => {
      if (revision) await db.appSetting.upsert({ where: { key }, create: { key, value: revision }, update: { value: revision } });
      else await db.appSetting.deleteMany({ where: { key } });
      await recordAudit({ db, clock: deps.clock }, {
        actor, action: "application_settings_changed", entityType: "system", entityId: key, field: name + " API key",
        summary: actor.name + (revision ? " saved" : " removed") + " the " + name + " API key.",
      });
    });
  } catch {
    // Do not forward SDK errors or echo a submitted credential into a redirect or server logs.
    throw new UserError("Could not confirm the key change. Check Parameter Store access and try again.");
  }
}

export async function resolveCredentials(deps: Deps, rows: { key: string; value: string }[]) {
  const versions: Partial<Record<DirectProvider, string>> = {};
  const managed: Partial<Record<DirectProvider, string | null>> = {};
  await Promise.all(directProviders.map(async provider => {
    const revision = rows.find(row => row.key === KEY_PREFIX + provider)?.value;
    if (!revision) return;
    versions[provider] = revision;
    managed[provider] = deps.keys ? await deps.keys.load(provider, revision).catch(() => null) : null;
  }));
  return {
    managed: directProviders.filter(provider => provider in managed),
    keyRevision: (provider: DirectProvider) => versions[provider],
    key: (provider: DirectProvider) => managed[provider] ?? undefined,
  };
}
