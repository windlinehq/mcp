# Windline MCP

This plugin provides `tools@1`. Configure MCP servers in the `windline-mcp` section of Windline's `config.toml`. Changes to `servers` and `timeoutMs` take effect when the config is committed. The config UI exposes the server definitions as one editable JSON value; status and OAuth controls are provided as dynamic config details and actions.

## Install

From this checkout with Windline Core in the adjacent directory, run

```sh
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

Restart Windline to load the plugin. For development, run `bun install` and use `--symlink` in place of `--copy`.

## Configure servers

Run `windline plugin mcp setup` in a terminal to add a server. The wizard supports local commands, Streamable HTTP, API key references and OAuth. It asks for a new name and previews the transport and enabled state before saving. Enable only servers you trust. For API keys and local command environments, prepare the Windline secret first and enter its provider and ID. Keep secret values out of commands, arguments and URLs. The wizard accepts endpoint URLs without query parameters.

New servers start disabled unless you opt in. To enable one later, set `enabled = true` in the MCP config. Use **Sign in** in the config view for an enabled OAuth server. The setup command saves configuration only. A running Windline runtime can connect to enabled servers as soon as it reads the change. If needed, run `windline plugin reload mcp`.

Add server records beneath `[windline-mcp.servers.<name>]`. Names may contain letters, digits and hyphens and must be 1–24 characters. Each server supports `stdio`, `http`, `apiKey` or `oauth`.

```toml
[windline-mcp]
timeoutMs = 120000

[windline-mcp.servers.docs]
kind = "stdio"
command = "node"
args = ["/opt/my-mcp/server.js"]
enabled = true

[windline-mcp.servers.internal]
kind = "apiKey"
url = "https://example.org/mcp"
keyRef = { provider = "vault", id = "secret-id" }

[windline-mcp.servers.calendar]
kind = "oauth"
url = "https://calendar.example.org/mcp"
port = 33418
```

For a local command, Windline runs the executable directly without a shell. Use `cwd` to set its working directory. Store environment variables as a JSON object in a `secret@1` secret and reference it with `envRef = { provider = "vault", id = "secret-id" }`. For API keys, reference a secret containing the raw key with `keyRef`. The default header sends `Authorization: Bearer <key>`; a custom header such as `X-API-Key` sends the key as stored. A reference contains only the provider and secret ID. Raw secret values never go in `config.toml` or config descriptions.

HTTP endpoints must use HTTPS. HTTP is accepted only for loopback hosts. URLs cannot include credentials or fragments.

OAuth supports dynamic client registration or a registered public `clientId`. Register `http://127.0.0.1:33418/callback` with the provider when required; adjust `port` for concurrent sign-ins. OAuth links appear in config details after choosing **Sign in**. If the browser is on another machine and cannot reach the callback, use the **Use returned OAuth URL** action and paste the full loopback URL. The callback value is transient and is never stored in the config. Links expire after five minutes.

The config details show connection status and tool count. **Reconnect** starts a fresh connection with committed values. Disable a server to keep its config while taking its tools offline. **Sign out** deletes its stored OAuth client and token data. To revoke access at the provider, also use the provider's account controls.

## Use tools

Windline Agent can find the deferred tools through `tool_search` and invoke them through `tool_call`. For example, if the server named `docs` advertises `search`, use

```json
{"name":"windline-mcp/mcp__docs__search","arguments":{"query":"release notes"}}
```

Each tool exposes its input schema and stores its original name in metadata. Long names and names containing unsupported characters get a short hash suffix. Tool results preserve text, images and resource references. Structured content becomes JSON text. Audio and embedded binary resources become attachments.

The official TypeScript client negotiates the [2026-07-28 protocol](https://modelcontextprotocol.io/specification/2026-07-28) and older session-based revisions. It supports [stdio and Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports), including SSE responses on the MCP endpoint, and [OAuth discovery and PKCE](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Dedicated legacy HTTP+SSE endpoints and interactive server requests such as elicitation are outside this plugin's scope.

The default tool timeout is two minutes. Set `timeoutMs` under `[windline-mcp]` to change it. A shorter caller deadline takes priority. Cancellation cannot undo operations a server has already performed.

## Access and secret storage

Only grant config write and action access to trusted administrators. The permissions are `config.plugins.windline-mcp.read`, `config.plugins.windline-mcp.write` and `config.plugins.windline-mcp.action.*`. Config write access allows changing local commands and URLs; commands run as the Windline service account. Config readers can see commands, arguments, URLs, secret references and pending OAuth authorization links. Server connections and credentials are shared across users of this Windline instance, so restrict MCP tool access accordingly.

The plugin stores API keys, environment maps and OAuth credentials in `secret@1`. OAuth client and token values, including refreshed tokens, are stored in the active secret provider under plugin-scoped records. The plugin prefers `windline-localsecret`; otherwise it uses the sole active `secret@1` provider. OAuth sign-in cannot save credentials if there is no unambiguous active secret provider. There is no local plaintext fallback. Protect the secret provider and its backups. Tool arguments and responses can contain private information. The calling plugin and principals with `tools.runs.read` can inspect active runs and the most recent 64 finished calls in memory.

The MCP plugin needs `secret.plugin.windline-mcp.read`, `.write`, `.rotate` and `.delete` permissions to read configured credentials, persist OAuth tokens and clear them on sign-out. The plugin manifest declares these permissions. The service user attached to `plugin:windline-mcp` must have the corresponding grants when the selected secret provider enforces them.

## Verify

Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`. The tests use an isolated Windline home, subprocesses and loopback servers. No external credentials are needed. Run `bun test test/setup.test.ts` to exercise guided setup without launching MCP servers.
