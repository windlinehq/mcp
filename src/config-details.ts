import { configPermissions } from "@windline/sdk";
import type { ConfigAction, ConfigDetails, ConfigExtension, ConfigInvocation, ConfigQuery, JsonSchema, PluginContext } from "@windline/sdk";
import { isDeepStrictEqual } from "node:util";
import { parseConfig, type ServerConfig } from "./config";
import type { RuntimeConfig } from "./config-runtime";
import type { Registry } from "./servers";

const callbackInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: {
    url: {
      type: "string",
      minLength: 1,
      writeOnly: true,
      title: "Returned OAuth URL",
      description: "Paste the full loopback URL returned after authorization. The value is used once and is not saved.",
    },
  },
};

export const configActionIds = {
  reconnect: (name: string) => `mcp.reconnect.${name}`,
  signOut: (name: string) => `mcp.signout.${name}`,
  callback: (name: string) => `mcp.callback.${name}`,
};

function actionAllowed(context: PluginContext, userId: string, id: string) {
  return context.permissions.check({ userId, permission: configPermissions.action(context.name, id) }).allowed;
}

function statusText(registry: Registry, name: string, config: ServerConfig) {
  if (!config.enabled) return { text: "Disabled", tone: "neutral" as const };
  const server = registry.servers.get(name);
  if (!server) return { text: "Waiting for discovery", tone: "neutral" as const };
  if (server.status === "Connected") return { text: `Connected · ${server.routes.size} tools`, tone: "success" as const };
  if (server.status.startsWith("Could not") || server.status.startsWith("Cannot"))
    return { text: server.status, tone: "danger" as const };
  if (server.status.startsWith("Sign in")) return { text: server.status, tone: "warning" as const };
  return { text: server.status, tone: "neutral" as const };
}

function isCommittedServer(
  committedServers: ReadonlyMap<string, ServerConfig>,
  runtime: RuntimeConfig,
  name: string,
  candidate: ServerConfig,
) {
  const committed = committedServers.get(name);
  const active = runtime.get(name);
  return !!committed && !!active && isDeepStrictEqual(candidate, committed) && isDeepStrictEqual(candidate, active);
}

function committedConfig(context: PluginContext, runtime: RuntimeConfig, name: string, candidate: ServerConfig) {
  return isCommittedServer(parseConfig(context.config.get()).servers, runtime, name, candidate);
}

export function createConfigExtension(
  context: PluginContext,
  runtime: RuntimeConfig,
  registry: Registry,
): ConfigExtension {
  return {
    validate(values) {
      // parseConfig is pure and also applies plugin-owned fallbacks for omitted values.
      parseConfig(values);
    },

    async describe(query: ConfigQuery): Promise<ConfigDetails> {
      let servers: ReadonlyMap<string, ServerConfig>;
      try {
        servers = parseConfig(query.values).servers;
      } catch {
        return {};
      }

      const committedServers = parseConfig(context.config.get()).servers;
      const entries = [...servers].map(([name, config]) => ({
        name,
        config,
        isCommitted: isCommittedServer(committedServers, runtime, name, config),
      }));
      const credentialFlags = await Promise.all(
        entries.map((entry) =>
          entry.isCommitted && entry.config.kind === "oauth"
            ? runtime.hasOAuthCredentials(entry.name, entry.config).catch(() => false)
            : Promise.resolve(false),
        ),
      );

      const displays: Array<NonNullable<ConfigDetails["displays"]>[number]> = [];
      const actions: ConfigAction[] = [];
      for (let i = 0; i < entries.length; i++) {
        const { name, config, isCommitted } = entries[i]!;
        const status = isCommitted
          ? statusText(registry, name, config)
          : { text: "Unsaved changes", tone: "neutral" as const };
        displays.push({
          title: `${name} status`,
          text: status.text,
          group: name,
          tone: status.tone,
        });

        if (!isCommitted) continue;
        const server = registry.servers.get(name);
        const hasCredentials = credentialFlags[i]!;
        const reconnect = configActionIds.reconnect(name);
        if (config.enabled && actionAllowed(context, query.userId, reconnect)) {
          const needsSignIn = config.kind === "oauth" && !hasCredentials;
          actions.push({
            id: reconnect,
            title: needsSignIn ? "Sign in" : "Reconnect",
            description: "Connect with the committed MCP server configuration.",
            group: name,
          });
        }

        if (config.kind === "oauth") {
          const callback = configActionIds.callback(name);
          if (server?.login?.link) {
            displays.push({
              title: `${name} authorization`,
              text: "Authorize in browser. Check the destination before approving.",
              group: name,
              href: server.login.link,
              tone: "warning",
            });
            if (actionAllowed(context, query.userId, callback)) {
              actions.push({
                id: callback,
                title: "Use returned OAuth URL",
                description: "Finish sign-in with the URL returned by the loopback callback.",
                group: name,
                input: callbackInput,
              });
            }
          }

          const signOut = configActionIds.signOut(name);
          if (hasCredentials && actionAllowed(context, query.userId, signOut)) {
            actions.push({
              id: signOut,
              title: "Sign out",
              description: "Forget the saved OAuth credentials and disconnect this server.",
              group: name,
              confirmation: `Sign out of ${name} and delete its saved OAuth credentials?`,
            });
          }
        }
      }
      return { displays, actions };
    },

    async action(invocation: ConfigInvocation) {
      const { id, input, values, userId } = invocation;
      if (!actionAllowed(context, userId, id)) throw new Error("Permission denied for this MCP action.");

      let candidate: ReadonlyMap<string, ServerConfig>;
      try {
        candidate = parseConfig(values).servers;
      } catch {
        throw new Error("MCP server configuration changed. Refresh and retry.");
      }
      const target = [...candidate].find(([name]) =>
        [configActionIds.reconnect(name), configActionIds.signOut(name), configActionIds.callback(name)].includes(id),
      );
      if (!target) throw new Error("MCP server configuration changed. Refresh and retry.");
      const [name, config] = target;
      if (!committedConfig(context, runtime, name, config)) throw new Error("MCP server configuration changed. Refresh and retry.");

      if (id === configActionIds.reconnect(name)) {
        if (!config.enabled) throw new Error("This MCP server is disabled.");
        await registry.replace(name, true);
        return;
      }

      if (id === configActionIds.signOut(name)) {
        if (config.kind !== "oauth" || !(await runtime.hasOAuthCredentials(name, config)))
          throw new Error("No saved OAuth credentials are available for this server.");
        await runtime.forgetOAuth(name);
        await registry.replace(name);
        return;
      }

      if (id === configActionIds.callback(name)) {
        if (config.kind !== "oauth") throw new Error("OAuth sign-in is not configured for this server.");
        const url = input.url;
        const login = registry.servers.get(name)?.login;
        if (typeof url !== "string" || !login?.accepts(url)) throw new Error("The returned OAuth URL is invalid or expired.");
        if (!(await login.finish(url))) throw new Error("OAuth sign-in failed. Reconnect and try again.");
        return;
      }

      throw new Error("Unknown MCP action.");
    },
  };
}
