import type { ConfigHandle, ConfigRecord, PluginContext, ToolsScopeProvider } from "@windline/sdk";
import { createMcpPlugin } from "../src/index";
import { vault as createVault } from "./vault";

export const caller = { caller: "plugin:agent" };
export const other = { caller: "plugin:other" };
const proof = { delegation: "test" };

function configHandle(initial: ConfigRecord) {
  let values = initial;
  const changeListeners = new Set<(next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>>();
  const invalidateListeners = new Set<(plugin: string) => void>();
  let invalidations = 0;
  const handle = {
    get: () => values,
    onChange(listener: (next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    onInvalidate(listener: (plugin: string) => void) {
      invalidateListeners.add(listener);
      return () => invalidateListeners.delete(listener);
    },
    invalidate() {
      invalidations++;
      for (const listener of invalidateListeners) listener("windline-mcp");
    },
    async list() { return ["windline-mcp"]; },
    async describe() { throw new Error("The test config handle does not expose the client API."); },
    async patch() { throw new Error("The test config handle does not expose the client API."); },
    async action() { throw new Error("The test config handle does not expose the client API."); },
    async commit(next: ConfigRecord) {
      const previous = values;
      values = next;
      for (const listener of changeListeners) await listener(next, previous);
    },
    get invalidations() { return invalidations; },
  };
  return handle as typeof handle & ConfigHandle;
}

export function fixture(dataDir: string, initial: ConfigRecord = {}, secretStore = createVault()) {
  const events: unknown[] = [];
  const config = configHandle(initial);
  const ctx = {
    name: "windline-mcp",
    dataDir,
    missingWantedScopes: [],
    config,
    scopes: secretStore.scopes,
    permissions: {
      check: ({ principal }: { principal?: string }) => ({ allowed: principal !== other.caller }),
    },
    tokens: {
      verifyDelegation(value: string) {
        if (value !== proof.delegation) throw new Error();
        return { userId: "owner" };
      },
    },
    log() {},
    async emit(...args: unknown[]) {
      events.push(args);
    },
  } as unknown as PluginContext;
  const plugin = createMcpPlugin();
  void plugin.init(ctx);
  const toolScope = plugin.scopes!["tools@1"] as unknown as ToolsScopeProvider;
  const extension = plugin.config!;
  return {
    events,
    config,
    secrets: secretStore,
    tools: toolScope,
    async editServers(servers: Record<string, unknown> | undefined, otherValues: Record<string, unknown> = {}) {
      const current = { ...config.get(), ...otherValues } as Record<string, unknown>;
      if (servers === undefined) delete current.servers;
      else current.servers = servers;
      await extension.validate?.(current as ConfigRecord);
      await config.commit(current as ConfigRecord);
      return current;
    },
    async describe(values = config.get()) {
      return extension.describe!({ values: values as ConfigRecord, userId: "owner" });
    },
    async action(id: string, input: Record<string, unknown> = {}) {
      await extension.action!({ id, input: input as ConfigRecord, values: config.get(), userId: "owner" });
    },
    async putSecret(name: string, value: string) {
      return secretStore.put(name, value);
    },
    async [Symbol.asyncDispose]() {
      await plugin.unload?.();
    },
  };
}

export async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error("Condition did not become true");
}

export async function rpc(req: Request) {
  const { id, method, params } = (await req.json()) as any;
  const result =
    method === "server/discover"
      ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
      : method === "tools/list"
        ? { ttlMs: 60000, cacheScope: "private", tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: params.name }], structuredContent: { value: params.arguments.x } };
  return Response.json({ jsonrpc: "2.0", id, result: { ...result, resultType: "complete" } });
}
