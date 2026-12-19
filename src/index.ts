import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS, TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type { PluginContext, PluginDefinition, SettingsScopeProvider, ToolsScopeProvider } from "@windline/sdk";
import { tools } from "./runs";
import { Store } from "./config";
import { Registry } from "./servers";
import { openSettings } from "./settings";

type State = { store: Store; tools: ReturnType<typeof tools>; settings: Awaited<ReturnType<typeof openSettings>> };
let context: PluginContext | undefined;
let opening: Promise<State> | undefined;

// Optional providers may start after MCP. Resolve saved links on first use.
function ready() {
  const ctx = context;
  if (!ctx) throw new Error("MCP is unavailable.");
  return opening ??= Store.open(ctx).then(store => {
    const registry = new Registry(ctx, store);
    return { store, settings: openSettings(ctx, registry), tools: tools(ctx, registry) };
  }).catch(error => { opening = undefined; throw error; });
}

// Core binds method descriptors before init, so resolve the live provider on each call.
function bind<T extends object>(keys: readonly (keyof T & string)[], select: (ready: State) => T) {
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

export default {
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(
      ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"],
      (s) => s.tools.scope,
    ),
    "settings@1": bind<SettingsScopeProvider>(
      ["open", "refresh", "change", "save", "discard", "action", "close"],
      (s) => s.settings.scope,
    ),
  },
  editableFields: { ...SETTINGS_EDITABLE_FIELDS, ...TOOLS_EDITABLE_FIELDS },
  eventSchemas: SETTINGS_EVENT_SCHEMAS,
  init(ctx) { context = ctx; },
  async run({ args }) {
    if (args.length !== 1 || args[0] !== "migrate-secrets") {
      console.error("Usage: windline plugin mcp migrate-secrets");
      return 2;
    }
    const { store } = await ready();
    console.log("Migrated credentials:", await store.change(() => store.entries, true));
    return 0;
  },
  async unload() {
    context = undefined;
    const state = await opening?.catch(() => undefined);
    opening = undefined;
    state?.settings.dispose();
    await state?.tools.close();
  },
} satisfies PluginDefinition;
