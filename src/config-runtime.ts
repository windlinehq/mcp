import type { PluginContext, ConfigRecord } from "@windline/sdk";
import { parseConfig, sameOAuthTarget, type Credentials, type OAuthConfig, type ServerConfig } from "./config";
import { loadOAuthCredentials, oauthSecretName, saveOAuthCredentials, type StoredOAuthSecret } from "./secrets";

interface OAuthState {
  readonly target: string;
  readonly providers: string;
  credentials: Credentials;
  ref?: StoredOAuthSecret;
}

function target(config: OAuthConfig) {
  return JSON.stringify([config.url, config.clientId ?? "", config.scope ?? "", config.port]);
}

function hasCredentials(credentials: Credentials | undefined) {
  return !!(credentials?.client || credentials?.tokens);
}

function providerFingerprint(context: PluginContext) {
  return [...(context.scopes?.providers("secret@1") ?? [])].sort().join("\0");
}

/** Runtime view of the committed config.toml slice. It never persists configuration. */
export class RuntimeConfig {
  timeoutMs = 120000;
  readonly servers = new Map<string, ServerConfig>();
  private readonly oauth = new Map<string, OAuthState>();

  constructor(readonly context: PluginContext, values: ConfigRecord) {
    this.apply(parseConfig(values));
  }

  private apply(parsed: ReturnType<typeof parseConfig>) {
    this.timeoutMs = parsed.timeoutMs;
    this.servers.clear();
    for (const [name, config] of parsed.servers) this.servers.set(name, config);
  }

  get(name: string) {
    return this.servers.get(name);
  }

  async reconcile(values: ConfigRecord) {
    const parsed = parseConfig(values);
    const oldServers = new Map(this.servers);
    const removedCredentials: Promise<void>[] = [];
    for (const [name, old] of oldServers) {
      const next = parsed.servers.get(name);
      if (old.kind === "oauth" && !sameOAuthTarget(old, next)) {
        removedCredentials.push(this.clearOAuth(name, old));
      }
    }
    this.apply(parsed);
    const results = await Promise.allSettled(removedCredentials);
    if (results.some((result) => result.status === "rejected"))
      this.context.log("An old MCP OAuth credential needs manual cleanup in secret@1.");
    for (const [name, state] of this.oauth) {
      const current = this.servers.get(name);
      if (current?.kind !== "oauth" || target(current) !== state.target) this.oauth.delete(name);
    }
  }

  async oauthState(name: string, config: OAuthConfig) {
    const key = target(config);
    const availableProviders = providerFingerprint(this.context);
    const existing = this.oauth.get(name);
    if (existing?.target === key && existing.providers === availableProviders) return existing;
    const secretName = oauthSecretName(this.context.name, name, config);
    const loaded = await loadOAuthCredentials(this.context, secretName);
    const state: OAuthState = { target: key, providers: availableProviders, credentials: loaded.credentials, ref: loaded.ref };
    this.oauth.set(name, state);
    return state;
  }

  async hasOAuthCredentials(name: string, config: OAuthConfig) {
    return hasCredentials((await this.oauthState(name, config)).credentials);
  }

  async saveOAuth(name: string, config: OAuthConfig, credentials: Credentials) {
    const current = this.servers.get(name);
    if (!sameOAuthTarget(current, config)) throw new Error("MCP server configuration changed during sign-in.");
    const state = await this.oauthState(name, config);
    const secretName = oauthSecretName(this.context.name, name, config);
    const ref = await saveOAuthCredentials(this.context, secretName, credentials, state.ref);
    state.credentials = credentials;
    state.ref = ref;
  }

  async clearOAuth(name: string, config: OAuthConfig) {
    const secretName = oauthSecretName(this.context.name, name, config);
    const state = this.oauth.get(name);
    const loaded = state?.target === target(config) ? state : await this.oauthState(name, config);
    await saveOAuthCredentials(this.context, secretName, {}, loaded.ref);
    this.oauth.delete(name);
  }

  async credentials(name: string, config: OAuthConfig) {
    return (await this.oauthState(name, config)).credentials;
  }

  async forgetOAuth(name: string) {
    const config = this.servers.get(name);
    if (config?.kind === "oauth") await this.clearOAuth(name, config);
  }
}
