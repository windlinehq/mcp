import { createHash } from "node:crypto";
import type { PluginContext } from "@windline/sdk";
import { z } from "zod";
import { type Credentials, environmentSchema, type OAuthConfig, type SecretLink } from "./config";

export interface StoredOAuthSecret extends SecretLink {
  readonly name: string;
  readonly version?: number;
  readonly updatedAt?: string;
}
const pluginScope = (plugin: string) => ({ kind: "plugin", plugin });

function providers(ctx: PluginContext) {
  return ctx.scopes?.providers("secret@1") ?? [];
}

function call<T>(ctx: PluginContext, provider: string, method: string, input: unknown): Promise<T> {
  return ctx.scopes.call("secret@1", provider, method, input) as Promise<T>;
}

function isMissing(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "SECRET_NOT_FOUND";
}

function valueText(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("value" in result)) return undefined;
  const value = result.value;
  return typeof value === "string" ? value : undefined;
}

function ownedSecret(ctx: PluginContext, result: unknown, provider: string, id: string) {
  if (typeof result !== "object" || result === null || !("metadata" in result)) return false;
  const metadata = result.metadata;
  if (typeof metadata !== "object" || metadata === null) return false;
  const candidate = metadata as { id?: unknown; provider?: unknown; scope?: { kind?: unknown; plugin?: unknown } };
  return (
    candidate.id === id &&
    candidate.provider === provider &&
    candidate.scope?.kind === "plugin" &&
    candidate.scope.plugin === ctx.name
  );
}

export async function readSecretValue(ctx: PluginContext, ref: SecretLink): Promise<string> {
  try {
    if (!providers(ctx).includes(ref.provider)) throw new Error();
    const result = await call<unknown>(ctx, ref.provider, "get", { id: ref.id });
    if (!ownedSecret(ctx, result, ref.provider, ref.id)) throw new Error();
    const value = valueText(result);
    if (value !== undefined) return value;
  } catch {
    // Provider errors can contain identifiers or secret data.
  }
  throw new Error("Could not read the referenced secret.");
}

export async function readEnvironment(ctx: PluginContext, ref: SecretLink) {
  try {
    const value = await readSecretValue(ctx, ref);
    return environmentSchema.parse(JSON.parse(value));
  } catch {
    throw new Error("The referenced environment secret must contain a JSON object of strings.");
  }
}

export function oauthSecretName(plugin: string, server: string, config: OAuthConfig) {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([config.url, config.clientId ?? "", config.scope ?? "", config.port]))
    .digest("hex")
    .slice(0, 16);
  return `windline-mcp-oauth-${plugin}-${server}-${fingerprint}`;
}

const credentialsSchema = z.strictObject({
  client: z.object({ client_id: z.string().min(1) }).passthrough().optional(),
  tokens: z.object({ access_token: z.string().min(1) }).passthrough().optional(),
});

function parseCredentials(raw: string): Credentials {
  try {
    return credentialsSchema.parse(JSON.parse(raw)) as Credentials;
  } catch {
    throw new Error("Saved OAuth credentials are invalid.");
  }
}

async function findOAuthSecrets(ctx: PluginContext, name: string): Promise<StoredOAuthSecret[]> {
  const results = await Promise.all(
    providers(ctx).map(async (provider): Promise<StoredOAuthSecret | undefined> => {
      try {
        const metadata = await call<unknown>(ctx, provider, "getMetadata", {
          name,
          scope: pluginScope(ctx.name),
        });
        if (
          typeof metadata !== "object" ||
          metadata === null ||
          !("id" in metadata) ||
          typeof metadata.id !== "string" ||
          !("name" in metadata) ||
          metadata.name !== name ||
          !("scope" in metadata) ||
          typeof metadata.scope !== "object" ||
          metadata.scope === null ||
          !("provider" in metadata) ||
          metadata.provider !== provider ||
          !("plugin" in metadata.scope) ||
          metadata.scope.plugin !== ctx.name ||
          !("kind" in metadata.scope) ||
          metadata.scope.kind !== "plugin"
        )
          return undefined;
        return {
          name,
          provider,
          id: metadata.id,
          ...("version" in metadata && typeof metadata.version === "number" ? { version: metadata.version } : {}),
          ...("updatedAt" in metadata && typeof metadata.updatedAt === "string" ? { updatedAt: metadata.updatedAt } : {}),
        };
      } catch (error) {
        if (!isMissing(error)) throw new Error("Could not find saved OAuth credentials.");
        return undefined;
      }
    }),
  );
  return results.filter((entry): entry is StoredOAuthSecret => entry !== undefined);
}

async function findOAuthSecret(ctx: PluginContext, name: string): Promise<StoredOAuthSecret | undefined> {
  const records = await findOAuthSecrets(ctx, name);
  records.sort((a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0));
  return records[0];
}

export async function loadOAuthCredentials(ctx: PluginContext, name: string) {
  const ref = await findOAuthSecret(ctx, name);
  if (!ref) return { credentials: {} as Credentials, ref: undefined };
  try {
    const value = await readSecretValue(ctx, ref);
    return { credentials: parseCredentials(value), ref };
  } catch {
    throw new Error("Could not read saved OAuth credentials.");
  }
}

function chooseProvider(ctx: PluginContext, previous?: StoredOAuthSecret) {
  const available = providers(ctx);
  if (previous && available.includes(previous.provider)) return previous.provider;
  if (available.includes("windline-localsecret")) return "windline-localsecret";
  if (available.length === 1) return available[0];
  throw new Error("OAuth sign-in requires one active secret provider.");
}

export async function saveOAuthCredentials(
  ctx: PluginContext,
  name: string,
  credentials: Credentials,
  previous?: StoredOAuthSecret,
): Promise<StoredOAuthSecret | undefined> {
  const hasCredentials = !!(credentials.client || credentials.tokens);
  if (!hasCredentials) {
    const records = await findOAuthSecrets(ctx, name);
    if (previous && !records.some((record) => record.provider === previous.provider && record.id === previous.id))
      records.push(previous);
    await Promise.all(
      records.map(async (ref) => {
        try {
          await call(ctx, ref.provider, "delete", { id: ref.id });
        } catch {
          throw new Error("Could not forget saved OAuth credentials.");
        }
      }),
    );
    return undefined;
  }
  const current = previous ?? (await findOAuthSecret(ctx, name));

  const value = JSON.stringify(credentials);
  if (current && !providers(ctx).includes(current.provider))
    throw new Error("Previously used OAuth secret provider is unavailable.");
  if (current && providers(ctx).includes(current.provider)) {
    try {
      const metadata = await call<unknown>(ctx, current.provider, "rotate", {
        id: current.id,
        newValue: value,
        ...(current.version !== undefined ? { expectedVersion: current.version } : {}),
      });
      const version = typeof metadata === "object" && metadata !== null && "version" in metadata && typeof metadata.version === "number"
        ? metadata.version
        : undefined;
      if (await readSecretValue(ctx, current) !== value) throw new Error();
      const updatedAt = typeof metadata === "object" && metadata !== null && "updatedAt" in metadata && typeof metadata.updatedAt === "string"
        ? metadata.updatedAt
        : undefined;
      return { ...current, ...(version !== undefined ? { version } : {}), ...(updatedAt !== undefined ? { updatedAt } : {}) };
    } catch {
      throw new Error("Could not save OAuth credentials.");
    }
  }

  const provider = chooseProvider(ctx, current);
  try {
    const metadata = await call<unknown>(ctx, provider, "put", {
      name,
      value,
      scope: pluginScope(ctx.name),
      description: "OAuth credentials for an MCP server",
      ifNotExists: true,
    });
    if (typeof metadata !== "object" || metadata === null || !("id" in metadata) || typeof metadata.id !== "string")
      throw new Error();
    const version = "version" in metadata && typeof metadata.version === "number" ? metadata.version : undefined;
    const updatedAt = "updatedAt" in metadata && typeof metadata.updatedAt === "string" ? metadata.updatedAt : undefined;
    const ref = {
      name,
      provider,
      id: metadata.id,
      ...(version !== undefined ? { version } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
    if (await readSecretValue(ctx, ref) !== value) {
      await call(ctx, provider, "delete", { id: ref.id }).catch(() => {});
      throw new Error();
    }
    return ref;
  } catch {
    throw new Error("Could not save OAuth credentials.");
  }
}
