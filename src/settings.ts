import {
  createSettingsProvider,
  type PluginContext,
  type SettingsItem,
  type SettingsIssue,
  type SettingsPatch,
} from "@windline/sdk";
import { configSchema, type Config } from "./config";
import type { Registry } from "./servers";

const field = { kind: "input", mode: "configured" } as const;
const kinds = [
  { value: "stdio", label: "Local command (stdio)" },
  { value: "http", label: "Streamable HTTP" },
  { value: "apiKey", label: "Streamable HTTP with API key" },
  { value: "oauth", label: "Streamable HTTP with OAuth" },
];

function fields(prefix: string, kind: string, config?: Config): SettingsItem[] {
  const items: SettingsItem[] =
    kind === "stdio"
      ? [
          {
            ...field,
            id: "command",
            label: "Executable",
            type: "text",
            description: "For example, npx or an absolute path. Only run commands you trust.",
          },
          {
            ...field,
            id: "args",
            label: "Arguments",
            type: "list",
            items: { type: "text" },
            default: [],
            description: "One argument per item. No shell quoting. Keep credentials out of arguments.",
          },
          { ...field, id: "cwd", label: "Working directory", type: "path", target: "directory" },
          {
            ...field,
            id: "env",
            label: "Environment variables",
            type: "secret",
            isSet: !!(config?.kind === "stdio" && config.env),
            description: 'Optional JSON object of strings, for example {"TOKEN":"…"}. Replaces all saved variables.',
          },
        ]
      : [
          {
            ...field,
            id: "url",
            label: "MCP endpoint",
            type: "text",
            description: "Use the full HTTPS endpoint or a loopback HTTP URL. Keep secrets out of the URL.",
          },
        ];
  if (kind === "apiKey")
    items.push(
      {
        ...field,
        id: "header",
        label: "API key header",
        type: "text",
        default: "Authorization",
        description: "Authorization sends a Bearer token. Other headers such as X-API-Key send the raw key.",
      },
      { ...field, id: "key", label: "API key", type: "secret", isSet: config?.kind === "apiKey" },
    );
  if (kind === "oauth")
    items.push(
      {
        ...field,
        id: "clientId",
        label: "Public client ID",
        type: "text",
        description: "Leave empty for dynamic registration.",
      },
      { ...field, id: "scope", label: "OAuth scopes", type: "text", description: "Optional, space-separated." },
      {
        ...field,
        id: "port",
        label: "Loopback callback port",
        type: "number",
        min: 1024,
        max: 65535,
        step: 1,
        default: 33418,
        description: "Register http://127.0.0.1:33418/callback with your chosen port.",
      },
    );
  for (const item of items) {
    if (item.kind === "input" && item.type !== "secret" && config) {
      const value = Reflect.get(config, item.id);
      if (value !== undefined) item.value = value;
    }
    item.id = prefix + "." + item.id;
  }
  return items;
}

function group(registry: Registry, config: Config): SettingsItem {
  const { name, kind, enabled } = config;
  const server = registry.servers.get(name);
  const login = server?.login;
  const items: SettingsItem[] = [
    {
      kind: "display",
      id: name + ".status",
      label: "Status",
      type: "status",
      tone: server?.status === "Connected" ? "success" : "neutral",
      text: server?.status === "Connected" ? `Connected · ${server.routes.size} tools` : (server?.status ?? "Disabled"),
    },
    { ...field, id: name + ".enabled", label: "Enabled", type: "boolean", value: enabled, default: true },
    ...fields(name, kind, config),
  ];
  if (enabled)
    items.push({
      kind: "action",
      id: "connect-" + name,
      label: login && !login.tokens() ? "Sign in" : "Reconnect",
      description: "Use the saved settings to refresh this server’s tools.",
    });
  if (login?.link)
    items.push(
      {
        kind: "display",
        type: "link",
        id: name + ".login",
        label: "Authorize in browser",
        href: login.link,
        description: "Expires in five minutes. Check the destination before approving.",
      },
      {
        ...field,
        type: "secret",
        id: name + ".callback",
        label: "Returned URL",
        isSet: false,
        description: "If Windline runs on another machine, paste the full loopback URL after authorization and save.",
      },
    );
  if (kind === "oauth" && registry.store.entries.get(name)?.credentials?.tokens)
    items.push({
      kind: "action",
      id: "forget-" + name,
      label: "Sign out",
      confirmation: {
        title: "Sign out of " + name + "?",
        description: "Forget local credentials and disconnect this server.",
      },
    });
  items.push({
    kind: "action",
    id: "remove-" + name,
    label: "Remove server",
    tone: "danger",
    confirmation: {
      title: "Remove " + name + "?",
      description: "Disconnect and delete the server and its saved credentials.",
    },
  });
  return {
    kind: "group",
    id: "server." + name,
    label: name + " · " + kinds.find((k) => k.value === kind)!.label,
    items,
  };
}

export function openSettings(context: PluginContext, registry: Registry) {
  const store = registry.store;

  function prepare(patch: SettingsPatch) {
    const entries = new Map(store.entries);
    const issues: SettingsIssue[] = [];
    const changed = new Set<string>();
    for (const prefix of new Set(Object.keys(patch).map((key) => key.split(".")[0]))) {
      const current = entries.get(prefix);
      const values: Record<string, unknown> = current ? { ...current.config } : { kind: "stdio" };
      for (const [id, value] of Object.entries(patch)) {
        if (!id.startsWith(prefix + ".")) continue;
        const key = id.slice(prefix.length + 1);
        if (key === "callback") continue;
        if (key === "env" && typeof value === "string") {
          try {
            values.env = JSON.parse(value);
          } catch {
            values.env = null;
          }
        } else if (value === undefined || value === "") delete values[key];
        else values[key] = value;
      }
      const parsed = configSchema.safeParse(values);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? "kind");
          issues.push({
            inputId: prefix + "." + key,
            message:
              key === "env"
                ? "Enter a JSON object with valid environment names and string values."
                : issue.code === "custom" || issue.code === "invalid_format"
                  ? issue.message
                  : "Enter a valid " + key + ".",
          });
        }
        continue;
      }
      const config = parsed.data;
      if (!current && (config.name === "new" || entries.has(config.name)))
        issues.push({ inputId: "new.name", message: "Choose a unique server name other than new." });
      const old = current?.config;
      if (
        config.kind === "apiKey" &&
        old?.kind === "apiKey" &&
        (config.url !== old.url || config.header !== old.header) &&
        !patch[prefix + ".key"]
      )
        issues.push({ inputId: prefix + ".key", message: "Re-enter the API key for this destination." });
      if (
        config.kind === "stdio" &&
        old?.kind === "stdio" &&
        old.env &&
        (config.command !== old.command ||
          config.cwd !== old.cwd ||
          JSON.stringify(config.args) !== JSON.stringify(old.args)) &&
        !Object.hasOwn(patch, prefix + ".env")
      )
        issues.push({ inputId: prefix + ".env", message: "Replace or clear the saved environment for this command." });
      const keep =
        config.kind === "oauth" &&
        old?.kind === "oauth" &&
        config.url === old.url &&
        config.clientId === old.clientId &&
        config.port === old.port &&
        config.scope === old.scope;
      entries.set(config.name, { config, credentials: keep ? current?.credentials : undefined });
      changed.add(config.name);
    }
    return { entries, changed, issues };
  }

  registry.changed = () => {
    void context.emit("settings@1", "Changed", {}, undefined, { editableFields: [] }).catch(() => {});
  };
  return createSettingsProvider(context, {
    title: "MCP Servers",
    items: (draft) => [
      ...[...store.entries.values()].map(({ config }) => group(registry, config)),
      {
        kind: "group",
        id: "add",
        label: "Add server",
        description:
          "Save to connect. Commands run on the Windline host. All users with tool access share the server’s credentials.",
        items: [
          {
            ...field,
            id: "new.name",
            label: "Server name",
            type: "text",
            description: "Used in tool names. Choose up to 24 letters, digits or hyphens.",
          },
          { ...field, id: "new.kind", label: "Connection", type: "select", options: kinds, default: "stdio" },
          ...fields("new", String(draft["new.kind"] ?? "stdio")),
        ],
      },
    ],
    validate(patch) {
      const id = Object.keys(patch).find((key) => key.endsWith(".callback"));
      if (!id) return prepare(patch).issues;
      const login = registry.servers.get(id.split(".")[0])?.login;
      return Object.keys(patch).length === 1 && login?.accepts(String(patch[id]))
        ? []
        : [{ inputId: id, message: "Save only the full URL from this pending sign-in." }];
    },
    async commit(patch) {
      const id = Object.keys(patch).find((key) => key.endsWith(".callback"));
      if (id) {
        await registry.servers.get(id.split(".")[0])?.login?.finish(String(patch[id]));
        return;
      }
      let changed: Set<string> = new Set();
      await store.change(() => {
        const next = prepare(patch);
        if (next.issues.length) throw new Error("MCP settings changed. Retry the edit.");
        changed = next.changed;
        return next.entries;
      });
      for (const name of changed) registry.replace(name);
    },
    async action(id) {
      const split = id.indexOf("-");
      const name = id.slice(split + 1);
      const action = id.slice(0, split);
      if (action === "remove" || action === "forget") {
        await store.change(() => {
          const entries = new Map(store.entries);
          if (action === "remove") entries.delete(name);
          else entries.set(name, { config: entries.get(name)!.config });
          return entries;
        });
      }
      registry.replace(name, action === "connect");
      return { changedSecretIds: action === "remove" ? [name + ".env", name + ".key"] : [] };
    },
  });
}
