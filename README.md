# Windline MCP

This plugin provides `settings@1` and `tools@1`. Add multiple MCP servers in **Settings → MCP Servers**. Each server gets its own connection, credentials and tool names.

## Install

From this checkout with Windline Core in the adjacent directory, run

```sh
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

Restart Windline to load the plugin. Subsequent server changes take effect on save. For development, run `bun install` and use `--symlink` in place of `--copy`.

## Connect a server

Choose **Add server**, enter a short unique name such as `docs`, and choose a connection type. Save each server separately.

- **Local command (stdio)** — Enter an executable and add one argument per list item. For example, enter `node` and add `/opt/my-mcp/server.js` as the first argument. The working directory is optional. The secret environment field accepts a JSON object of strings such as `{"SERVICE_TOKEN":"…"}`. The SDK also passes its default environment variables. Windline starts the command directly without a shell. Protocol negotiation may start a short-lived probe process before the session process.
- **Streamable HTTP** — Enter the full MCP endpoint, for example `https://example.org/mcp`. Plain HTTP is accepted on loopback for local servers.
- **Streamable HTTP with API key** — Enter the endpoint and the key without a prefix. The default header sends `Authorization: Bearer <key>`. A custom header such as `X-API-Key` sends the key as entered. Changing the destination or header requires entering the key again.
- **Streamable HTTP with OAuth** — Use dynamic client registration or enter a registered public client ID. Register the callback `http://127.0.0.1:33418/callback` if required, adjusting the port to match Settings. Save, select **Sign in**, then **Authorize in browser**. Check the destination and requested access. If your browser is on another machine and cannot reach the callback, copy the full returned loopback URL into **Returned URL** and save it by itself. Links expire after five minutes. Use distinct callback ports for concurrent sign-ins.

The server group shows connection status and tool count. **Reconnect** starts a fresh connection using the last saved settings. Disable a server to retain its configuration while taking its tools offline. **Sign out** forgets the local OAuth credentials. To revoke a grant at the provider, use the provider’s account controls.

## Use tools

Windline Agent can find the deferred tools through `tool_search` and invoke them through `tool_call`. For example, if the server named `docs` advertises `search`, use

```json
{"name":"windline-mcp/mcp__docs__search","arguments":{"query":"release notes"}}
```

Each tool exposes its input schema and stores its original name in metadata. Long names and names containing unsupported characters get a short hash suffix. Tool results preserve text, images and resource references. Structured content becomes JSON text. Audio and embedded binary resources become attachments.

The official TypeScript client negotiates the [2026-07-28 protocol](https://modelcontextprotocol.io/specification/2026-07-28) and older session-based revisions. It supports [stdio and Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports), including SSE responses on the MCP endpoint, and [OAuth discovery and PKCE](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Dedicated legacy HTTP+SSE endpoints and interactive server requests such as elicitation are outside this plugin’s scope.

The default tool timeout is two minutes. To adjust it, set `timeoutMs` under `[windline-mcp]` in Windline’s configuration. A shorter caller deadline takes priority. Cancellation cannot undo operations a server has already performed.

## Access and storage

Only grant settings access to trusted administrators. The relevant permissions are `settings.providers.windline-mcp.read`, `settings.providers.windline-mcp.write` and `settings.providers.windline-mcp.action.*`. Write access permits running commands as the Windline service account. Settings readers can see command arguments, URLs and pending authorization links. Keep secrets in the dedicated secret fields.

Server connections and credentials are shared across users of this Windline instance. Restrict tool access accordingly. The plugin stores a reference per server for API keys, secret environment maps and OAuth credentials, including refreshed tokens. The local fallback is plaintext in the plugin data directory’s `settings.json` with mode `0600`. Protect that directory and backups. Tool arguments and responses can contain private information. The calling plugin and principals with `tools.runs.read` can inspect active runs and the most recent 64 finished calls in memory.

## Windline secret storage

The plugin prefers `windline-localsecret`. Otherwise it uses the sole active `secret@1` provider. With no provider, new credentials use the existing local storage. A saved reference stays pinned to its provider. If access fails, restore the provider or its permissions and retry.

Grant the Core user attached to `plugin:windline-mcp` the three permissions below. Set `user` to that user ID. If this principal has no user yet, create a dedicated one and attach it first.

```sh
windline permission grant "$user" secret.plugin.windline-mcp.read secret.plugin.windline-mcp.write secret.plugin.windline-mcp.delete
windline plugin mcp migrate-secrets
```

Run the migration with the runtime stopped, then start it again. The command verifies each plugin-managed credential before removing its local value. It is safe to repeat. It leaves environment variables, explicit config and host logins alone.

## Verify

Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`. The tests use an isolated Windline home, subprocesses and loopback servers. No external credentials are needed.
