import {
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { type Credentials, type OAuthConfig, secureUrl } from "./config";

// The SDK owns discovery, PKCE, registration, issuer checks and token refresh.
// Durable credentials are held by secret@1; transient login state stays in memory.
export class Login implements OAuthClientProvider {
  readonly sdkLogger = {};
  readonly redirectUrl: string;
  private discovery?: OAuthDiscoveryState;
  private verifier?: string;
  private nonce?: string;
  private listener?: Bun.Server<undefined>;
  private expiry?: ReturnType<typeof setTimeout>;
  link?: string;
  exchanging = false;
  closed = false;

  constructor(
    readonly config: OAuthConfig,
    private credentials: Credentials,
    private persist: (credentials: Credentials) => Promise<void>,
    private changed: (status: "pending" | "success" | "failed") => void,
  ) {
    this.redirectUrl = `http://127.0.0.1:${config.port}/callback`;
  }

  get clientMetadata() {
    return {
      client_name: "Windline",
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: "none" as const,
      scope: this.config.scope,
    };
  }

  private async update(next: Credentials) {
    if (this.closed) throw new Error("Connection closed.");
    await this.persist(next);
    this.credentials = next;
  }
  clientInformation() {
    return this.config.clientId ? { client_id: this.config.clientId } : this.credentials.client;
  }
  saveClientInformation(client: StoredOAuthClientInformation) {
    return this.update({ ...this.credentials, client });
  }
  tokens() {
    return this.credentials.tokens;
  }
  restore(credentials: Credentials) {
    if (!this.closed && !this.link && !this.exchanging) this.credentials = credentials;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    return this.update({ ...this.credentials, tokens });
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    if (!this.verifier) throw new Error("No pending login.");
    return this.verifier;
  }
  state() {
    if (this.closed || this.exchanging || this.link) throw new Error("Login unavailable.");
    return (this.nonce = crypto.randomUUID());
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope === "all" || scope === "client") await this.update({});
    if (scope === "tokens") await this.update({ client: this.credentials.client });
  }

  redirectToAuthorization(url: URL) {
    if (this.closed || !secureUrl(url) || !this.nonce || url.searchParams.get("state") !== this.nonce)
      throw new Error("Invalid authorization redirect.");
    this.listener = Bun.serve({
      hostname: "127.0.0.1",
      port: this.config.port,
      fetch: async (request) => {
        if (request.method !== "GET" || !this.accepts(request.url))
          return new Response("Invalid or expired sign-in.", { status: 400 });
        const ok = await this.finish(request.url);
        return new Response(ok ? "Connected. Return to Windline." : "Sign-in failed. Retry in Windline.", {
          status: ok ? 200 : 400,
          headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
        });
      },
    });
    this.link = url.href;
    this.expiry = setTimeout(() => {
      this.clear();
      this.changed("failed");
    }, 300_000);
    this.changed("pending");
  }

  accepts(value: string) {
    if (!this.link || !this.nonce || !URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      url.origin + url.pathname === this.redirectUrl &&
      url.searchParams.get("state") === this.nonce &&
      url.searchParams.getAll("state").length === 1 &&
      !!(url.searchParams.get("code") || url.searchParams.get("error"))
    );
  }

  async finish(value: string) {
    if (!this.accepts(value)) return false;
    this.clear();
    this.exchanging = true;
    let ok = false;
    try {
      await new StreamableHTTPClientTransport(new URL(this.config.url), {
        authProvider: this,
        fetch: boundedFetch,
      }).finishAuth(new URL(value).searchParams);
      ok = true;
    } catch {
      // Never surface the callback, token response or SDK error to config details.
    } finally {
      this.verifier = undefined;
      this.exchanging = false;
      if (!this.closed) this.changed(ok ? "success" : "failed");
    }
    return ok;
  }
  private clear() {
    clearTimeout(this.expiry);
    this.link = this.nonce = undefined;
    void this.listener?.stop(false);
    this.listener = undefined;
  }
  close() {
    this.closed = true;
    this.clear();
    this.verifier = undefined;
  }
}

export function boundedFetch(input: string | URL | Request, init?: RequestInit) {
  if (!secureUrl(new URL(input instanceof Request ? input.url : input))) throw new Error("Insecure endpoint.");
  const deadline = AbortSignal.timeout(30_000);
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
}
