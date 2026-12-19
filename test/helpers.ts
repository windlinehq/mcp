import type { PluginContext, SettingValue, SettingsResult } from "@windline/sdk";
import { Store } from "../src/config";
import { Registry } from "../src/servers";
import { openSettings } from "../src/settings";
import { tools } from "../src/runs";

export const caller = { caller: "plugin:agent" };
export const other = { caller: "plugin:other" };
const proof = { delegation: "test" };

function snapshot(result: SettingsResult) {
  if (!result.ok)
    throw new Error(
      result.code + ": " + ("snapshot" in result ? JSON.stringify(result.snapshot.issues) : result.message),
    );
  return result.snapshot;
}

export function fixture(dataDir: string, storage?: Store) {
  const events: unknown[] = [];
  const ctx = {
    name: "windline-mcp",
    dataDir,
    config: {},
    permissions: { check: ({ principal }: { principal: string }) => ({ allowed: principal !== other.caller }) },
    tokens: {
      verifyDelegation(value: string) {
        if (value !== proof.delegation) throw new Error();
        return { userId: "owner" };
      },
    },
    async emit(...args: unknown[]) {
      events.push(args);
    },
  } as unknown as PluginContext;
  const registry = new Registry(ctx, storage ?? new Store(dataDir));
  const settings = openSettings(ctx, registry);
  const runs = tools(ctx, registry);
  const scope = settings.scope;
  const open = async () => snapshot(await scope.open(caller, proof));
  return {
    events,
    registry,
    open,
    scope,
    tools: runs.scope,
    async edit(values: Record<string, SettingValue>) {
      let view = await open();
      const access = { ...proof, sessionId: view.sessionId };
      for (const [inputId, value] of Object.entries(values)) {
        view = snapshot(
          await scope.change(caller, {
            ...access,
            inputId,
            value,
            revision: view.revision,
            op: "set",
            mode: "configured",
          }),
        );
      }
      return scope.save(caller, { ...access, revision: view.revision });
    },
    async action(actionId: string) {
      const { sessionId, revision } = await open();
      return snapshot(await scope.action(caller, { ...proof, actionId, confirmed: true, sessionId, revision }));
    },
    async [Symbol.asyncDispose]() {
      settings.dispose();
      await runs.close();
    },
  };
}

export async function eventually(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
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
