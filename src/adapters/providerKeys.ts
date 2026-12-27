import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { randomUUID } from "node:crypto";

export const directProviders = ["openai", "anthropic"] as const;
export type DirectProvider = typeof directProviders[number];
export interface ProviderKeys {
  load(provider: DirectProvider, revision: string): Promise<string>;
  save(provider: DirectProvider, value: string): Promise<string>;
  remove(provider: DirectProvider): Promise<void>;
}

// The database stores only opaque version references. Cache by revision, so a
// rotation in the web process invalidates the worker on the very next job.
export class ParameterStoreKeys implements ProviderKeys {
  private readonly client: Pick<SSMClient, "send">;
  private readonly cache = new Map<DirectProvider, { revision: string; value: string; until: number }>();

  constructor(private readonly prefix: string, region: string, client?: Pick<SSMClient, "send">) {
    if (!/^\/[A-Za-z][A-Za-z0-9-]{1,50}\/(assessment|development)\/ai$/.test(prefix)) throw new Error("Invalid AI parameter prefix.");
    this.client = client ?? new SSMClient({ region, maxAttempts: 2 });
  }

  async load(provider: DirectProvider, revision: string) {
    const hit = this.cache.get(provider);
    if (hit?.revision === revision && hit.until > Date.now()) return hit.value;
    if (!/^\d+:[a-f0-9-]{36}$/.test(revision)) throw new Error("Invalid key revision.");
    const version = revision.split(":")[0];
    const result = await this.client.send(new GetParameterCommand({
      Name: this.prefix + "/" + provider + ":" + version, WithDecryption: true,
    }), { abortSignal: AbortSignal.timeout(5000) });
    const parameter = result.Parameter;
    if (parameter?.Type !== "SecureString" || !parameter.Value || String(parameter.Version) !== version) {
      throw new Error("Provider key is unavailable.");
    }
    this.cache.set(provider, { revision, value: parameter.Value, until: Date.now() + 60_000 });
    return parameter.Value;
  }

  async save(provider: DirectProvider, value: string) {
    const { Version } = await this.client.send(new PutParameterCommand({
      Name: this.prefix + "/" + provider, Type: "SecureString", Tier: "Standard", Value: value, Overwrite: true,
    }), { abortSignal: AbortSignal.timeout(8000) });
    if (!Version) throw new Error("Missing key revision.");
    this.cache.delete(provider);
    return Version + ":" + randomUUID();
  }

  async remove(provider: DirectProvider) {
    try {
      await this.client.send(new DeleteParameterCommand({ Name: this.prefix + "/" + provider }),
        { abortSignal: AbortSignal.timeout(8000) });
    } catch (error) {
      if (!(error instanceof Error && error.name === "ParameterNotFound")) throw error;
    }
    this.cache.delete(provider);
  }
}
