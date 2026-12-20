import {
  auth,
  Client,
  StreamableHTTPClientTransport,
  type Tool,
  type CallToolResult,
  type JsonSchemaType,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { PluginContext, ToolResult, ToolSpec } from "@windline/sdk";
import { type ServerConfig } from "./config";
import { RuntimeConfig } from "./config-runtime";
import { Login, boundedFetch } from "./oauth";
import { readEnvironment, readSecretValue } from "./secrets";

function describe(provider: string, server: string, tool: Tool): ToolSpec {
  const prefix = `mcp__${server}__`;
  const safe = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  const suffix =
    safe === tool.name && prefix.length + safe.length <= 64
      ? safe
      : safe.slice(0, 51 - prefix.length) + "_" + createHash("sha256").update(tool.name).digest("hex").slice(0, 12);
  return {
    name: prefix + suffix,
    provider,
    deferred: true,
    tags: ["mcp", server],
    description: `[${server}] ${tool.description || tool.title || tool.name}`,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    metadata: { server, tool: tool.name },
  };
}

export function convert(result: CallToolResult): ToolResult {
  const output: ToolResult = { content: [] };
  if (result.isError) Object.assign(output, { isError: true, errorCode: "TOOL_EXECUTION_ERROR" });
  for (const part of result.content) {
    if (part.type === "text") output.content.push({ type: "text", text: part.text });
    else if (part.type === "image") output.content.push({ type: "image", data: part.data, mimeType: part.mimeType });
    else if (part.type === "resource_link")
      output.content.push({
        type: "resource",
        uri: part.uri,
        mimeType: part.mimeType,
        text: part.description ?? part.name,
      });
    else if (part.type === "resource" && "text" in part.resource) {
      const { uri, text, mimeType } = part.resource;
      output.content.push({ type: "resource", uri, text, mimeType });
    } else if (part.type === "resource" || part.type === "audio") {
      const mimeType = part.type === "audio" ? part.mimeType : (part.resource.mimeType ?? "application/octet-stream");
      const data = part.type === "audio" ? part.data : "blob" in part.resource ? part.resource.blob : "";
      const name = "mcp-" + (output.content.length + 1);
      (output.attachments ??= []).push({ name, data, mimeType });
      output.content.push({ type: "text", text: part.type === "audio" ? name : part.resource.uri });
    }
  }
  if (result.structuredContent !== undefined) {
    const text = JSON.stringify(result.structuredContent);
    if (!output.content.some((part) => part.type === "text" && part.text === text))
      output.content.push({ type: "text", text });
  }
  return output;
}

type Route = { spec: ToolSpec; tool: Tool; client: Client; valid(input: unknown): boolean };

const sharedValidator = new AjvJsonSchemaValidator();

function hasSchemaId(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (hasSchemaId(value[i])) return true;
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.$id === "string" || typeof obj.id === "string") return true;
  for (const key of Object.keys(obj)) {
    if (hasSchemaId(obj[key])) return true;
  }
  return false;
}

function inputValidator(tool: Tool) {
  // Compile lazily; share Ajv instance unless the schema defines $id/id.
  let validate: ReturnType<AjvJsonSchemaValidator["getValidator"]> | undefined;
  return (input: unknown) => {
    if (!validate) {
      const validator = hasSchemaId(tool.inputSchema) ? new AjvJsonSchemaValidator() : sharedValidator;
      validate = validator.getValidator(tool.inputSchema as JsonSchemaType);
    }
    return validate(input).valid;
  };
}

export class Server {
  routes = new Map<string, Route>();
  private lastTools?: Tool[];
  private client?: Client;
  private http?: StreamableHTTPClientTransport;
  private pending?: Promise<void>;
  private lifetime = new AbortController();
  private retryAt = 0;
  login?: Login;
  status = "Waiting for discovery";
  constructor(
    readonly name: string,
    readonly config: ServerConfig,
    private registry: Registry,
  ) {
    if (config.kind === "oauth") {
      this.login = new Login(
        config,
        {},
        (credentials) => registry.runtime.saveOAuth(name, config, credentials),
        (state) => {
          if (state === "success") {
            void registry.replace(name);
            return;
          }
          this.status = state === "pending" ? "Open the sign-in link below." : "Sign-in expired or failed. Try again.";
          this.publish([]);
        },
      );
      this.status = "Sign in to connect.";
    }
  }

  private publish(tools: Tool[]) {
    const previous = this.routes;
    const routes = new Map<string, Route>();
    const duplicates = new Set<string>();
    this.lastTools = this.client ? tools : undefined;
    if (this.client)
      for (const tool of tools) {
        const spec = describe(this.registry.context.name, this.name, tool);
        if (routes.has(spec.name)) {
          duplicates.add(spec.name);
          continue;
        }
        const prev = previous.get(spec.name);
        if (prev && prev.client === this.client && isDeepStrictEqual(prev.tool, tool)) {
          routes.set(spec.name, prev);
        } else {
          routes.set(spec.name, { spec, tool, client: this.client, valid: inputValidator(tool) });
        }
      }
    for (const name of duplicates) routes.delete(name);
    this.routes = routes;
    this.registry.changed();
    if (!routes.size && !previous.size) return;
    const added = [...routes.keys()].filter((name) => !previous.has(name));
    const removed = [...previous.keys()].filter((name) => !routes.has(name));
    const context = this.registry.context;
    void context
      .emit(
        "tools@1",
        "ToolsChanged",
        {
          provider: context.name,
          added,
          removed,
          reason: added.length ? "added" : removed.length ? "removed" : "updated",
        },
        undefined,
        { editableFields: [] },
      )
      .catch(() => {});
  }

  private async refresh(client: Client) {
    try {
      // Let the SDK apply the server's cache scope and TTL on modern connections.
      const { tools } = await client.listTools(undefined, { signal: this.lifetime.signal, timeout: 15000 });
      if (this.client !== client || this.login?.link) return;
      if (
        this.status === "Connected" &&
        this.lastTools !== undefined &&
        (tools === this.lastTools || isDeepStrictEqual(tools, this.lastTools))
      )
        return;
      this.status = "Connected";
      this.publish(tools);
    } catch {
      if (this.client !== client || this.login?.link) return;
      this.client = undefined;
      this.status = "Could not refresh tools. Reconnect to retry.";
      this.retryAt = Date.now() + 15000;
      this.publish([]);
      await client.close().catch(() => {});
    }
  }

  ensure(interactive = false, refresh = false) {
    if (this.pending) return this.pending;
    this.pending = this.start(interactive, refresh).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async start(interactive: boolean, refresh: boolean) {
    if (this.lifetime.signal.aborted || Date.now() < this.retryAt) return;
    if (this.login && this.config.kind === "oauth" && !this.client && !this.login.link) {
      try {
        this.login.restore(await this.registry.runtime.credentials(this.name, this.config));
      } catch {
        this.status = "Could not read saved OAuth credentials. Check secret provider access.";
        this.publish([]);
        return;
      }
    }
    if (this.login?.link || this.login?.exchanging || (this.login && !this.login.tokens() && !interactive)) return;
    if (this.client && (!refresh || this.client.getProtocolEra() !== "modern")) return;
    await (this.client ? this.refresh(this.client) : this.connect());
  }

  private async connect() {
    const config = this.config;
    this.status = "Connecting…";
    this.registry.changed();
    const client = (this.client = new Client(
      { name: "windline-mcp", version: "0.1.0" },
      {
        versionNegotiation: { mode: "auto", probe: { timeoutMs: 10000 } },
        logger: {},
        listChanged: {
          tools: {
            onChanged: (error, tools) => {
              if (this.client !== client || this.login?.link) return;
              this.status = error ? "Could not refresh tools. Reconnect to retry." : "Connected";
              this.publish(tools ?? []);
            },
          },
        },
      },
    ));
    client.onclose = () => {
      if (this.client !== client) return;
      this.client = undefined;
      if (!this.login?.link) this.status = "Disconnected";
      this.publish([]);
    };
    try {
      const targetUrl = config.kind === "stdio" ? undefined : new URL(config.url);
      const targetHref = targetUrl?.href;
      const transport =
        config.kind === "stdio"
          ? new StdioClientTransport({
              command: config.command,
              args: config.args,
              ...(config.cwd ? { cwd: config.cwd } : {}),
              ...(config.envRef ? { env: await readEnvironment(this.registry.context, config.envRef) } : {}),
              stderr: "ignore",
            })
          : new StreamableHTTPClientTransport(targetUrl!, {
              authProvider: this.login,
              requestInit: {
                redirect: "error",
                headers: config.kind === "apiKey"
                  ? await readSecretValue(this.registry.context, config.keyRef).then((key) => ({
                      [config.header]: config.header.toLowerCase() === "authorization" ? "Bearer " + key : key,
                    }))
                  : {},
              },
              fetch: (input, init) => {
                if (init?.method === "DELETE") return fetch(input, { ...init, signal: AbortSignal.timeout(1500) });
                const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
                const href = rawUrl === targetHref ? rawUrl : new URL(rawUrl).href;
                return href === targetHref ? fetch(input, init) : boundedFetch(input, init);
              },
            });
      this.http = transport instanceof StreamableHTTPClientTransport ? transport : undefined;
      const options = { signal: this.lifetime.signal, timeout: 15000 };
      await client.connect(transport, options);
      if (this.login && !this.login.tokens()) {
        // Some endpoints allow anonymous discovery and only challenge on call.
        await auth(this.login, { serverUrl: this.login.config.url, fetchFn: boundedFetch });
        if (this.login.link) throw new Error("Sign-in required.");
      }
      await this.refresh(client);
    } catch (error) {
      if (this.lifetime.signal.aborted) return;
      this.client = undefined;
      if (!this.login?.link) {
        this.retryAt = Date.now() + 15000;
        this.status =
          config.kind === "stdio"
            ? "Cannot connect. Check the command, arguments and working directory."
            : config.kind === "oauth"
              ? "Cannot connect. Check OAuth registration, URL and callback port."
              : `Cannot connect${error instanceof SdkHttpError ? " (HTTP " + error.status + ")" : ""}. Check the URL and credentials.`;
      }
      this.publish([]);
      await client.close().catch(() => {});
    }
  }

  async close() {
    this.lifetime.abort();
    this.login?.close();
    const client = this.client;
    this.client = undefined;
    this.publish([]);
    if (client) await this.http?.terminateSession().catch(() => {});
    await client?.close().catch(() => {});
    await this.pending;
  }
}

export class Registry {
  readonly servers = new Map<string, Server>();
  changed = () => {};
  private closing = new Set<Promise<void>>();

  constructor(
    readonly context: PluginContext,
    readonly runtime: RuntimeConfig,
  ) {
    for (const [name, config] of runtime.servers) if (config.enabled) this.servers.set(name, new Server(name, config, this));
  }

  async replace(name: string, interactive = false) {
    const old = this.servers.get(name);
    this.servers.delete(name);
    if (old) {
      const closing = old.close().finally(() => this.closing.delete(closing));
      this.closing.add(closing);
      await closing;
    }
    const config = this.runtime.get(name);
    if (config?.enabled) {
      const server = new Server(name, config, this);
      this.servers.set(name, server);
      await server.ensure(interactive);
    }
  }

  async reconcile() {
    const names = new Set([...this.servers.keys(), ...this.runtime.servers.keys()]);
    const namesToReplace: string[] = [];
    for (const name of names) {
      const current = this.servers.get(name);
      const next = this.runtime.get(name);
      if (!next || !next.enabled) {
        if (current) namesToReplace.push(name);
      } else if (!current || !isDeepStrictEqual(current.config, next)) {
        namesToReplace.push(name);
      }
    }
    await Promise.all(namesToReplace.map((name) => this.replace(name)));
  }

  async list() {
    await Promise.all([...this.servers.values()].map((server) => server.ensure(false, true)));
    return [...this.servers.values()].flatMap((server) => [...server.routes.values()].map((route) => route.spec));
  }

  async find(name: string) {
    const server = this.servers.get(/^mcp__([a-zA-Z0-9-]+)__/.exec(name)?.[1] ?? "");
    await server?.ensure();
    return server?.routes.get(name);
  }

  async close() {
    this.changed = () => {};
    await Promise.all([...this.closing, ...[...this.servers.values()].map((server) => server.close())]);
    this.servers.clear();
  }
}
