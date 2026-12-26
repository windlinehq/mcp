import type { ConfigExtension, ConfigInvocation, ConfigQuery, ConfigRecord, PluginContext, PluginDefinition, ToolsScopeProvider } from "@windline/sdk";
import { tools } from "./runs";
import { validateConfig } from "./config";
import { createConfigExtension } from "./config-details";
import { RuntimeConfig } from "./config-runtime";
import { Registry } from "./servers";
import { run } from "./cli";

type State = {
  runtime: RuntimeConfig;
  registry: Registry;
  tools: ReturnType<typeof tools>;
  config: ConfigExtension;
};

export function createMcpPlugin() {
  let context: PluginContext | undefined;
  let opening: Promise<State> | undefined;
  let unsubscribe: (() => void) | undefined;

  function ready() {
    const ctx = context;
    if (!ctx) throw new Error("MCP is unavailable.");
    return (opening ??= Promise.resolve().then(() => {
      const runtime = new RuntimeConfig(ctx, ctx.config.get());
      const registry = new Registry(ctx, runtime);
      registry.changed = () => ctx.config.invalidate();
      return {
        runtime,
        registry,
        tools: tools(ctx, registry),
        config: createConfigExtension(ctx, runtime, registry),
      };
    }).catch((error) => {
      opening = undefined;
      throw error;
    }));
  }

  function bind<T extends object>(keys: readonly (keyof T & string)[], select: (state: State) => T) {
    return Object.fromEntries(
      keys.map((key) => [
        key,
        async (...args: unknown[]) => {
          const provider = select(await ready());
          return Reflect.apply(provider[key] as Function, provider, args);
        },
      ]),
    );
  }

  const config: ConfigExtension = {
    validate(values: ConfigRecord) {
      validateConfig(values);
    },
    async describe(query: ConfigQuery) {
      if (context?.cliInvocation) return {};
      return (await ready()).config.describe?.(query) ?? {};
    },
    async action(invocation: ConfigInvocation) {
      return (await ready()).config.action?.(invocation);
    },
  };

  const plugin: PluginDefinition = {
    config,
    run,
    scopes: {
      "tools@1": bind<ToolsScopeProvider>(
        ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"],
        (state) => state.tools.scope,
      ),
    },
    init(ctx) {
      context = ctx;
      unsubscribe = ctx.config.onChange(async (next) => {
        if (ctx.cliInvocation && !opening) return;
        const state = await ready();
        if (ctx.cliInvocation) {
          // Rebuild the lazy runtime if another CLI command has used the tools.
          opening = undefined;
          await state.tools.close();
        } else {
          await state.runtime.reconcile(next);
          await state.registry.reconcile();
        }
      });
    },
    async unload() {
      unsubscribe?.();
      unsubscribe = undefined;
      const state = await opening?.catch(() => undefined);
      opening = undefined;
      context = undefined;
      await state?.tools.close();
    },
  };
  return plugin;
}

export default createMcpPlugin();
