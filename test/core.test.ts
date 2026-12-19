import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { PluginContext, PluginDefinition } from "@windline/sdk";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("Core loads MCP server definitions from config.toml and routes a subprocess call", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-core-"));
  const home = tmp.path;
  const name = "windline-mcp";
  const fixture = join(home, "plugins", "test-client");
  await mkdir(fixture, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(home, "plugins", name), "dir");
  const quoted = (value: string) => JSON.stringify(value);
  await writeFile(join(home, "config.toml"), [
    "[windline-mcp]",
    "timeoutMs = 10000",
    "[windline-mcp.servers.local]",
    'kind = "stdio"',
    "enabled = true",
    `command = ${quoted(process.execPath)}`,
    `args = [${quoted(join(import.meta.dir, "stdio.js"))}, "core"]`,
  ].join("\n") + "\n");
  await writeFile(
    join(fixture, "windline.json"),
    JSON.stringify({ name: "test-client", entry: "index.js", require: ["tools@1"] }),
  );
  let ctx!: PluginContext;
  const path = join(fixture, "index.js");
  await writeFile(path, "export default {};");
  Object.assign((await import(path)).default, {
    init(context) {
      ctx = context;
    },
  } satisfies PluginDefinition);

  const core = await startCore({ home, log() {} });
  try {
    expect(core.rejected).toEqual([]);
    expect(ctx.scopes.providers("tools@1")).toContain(name);
    const call = (method: string, ...args: unknown[]) => ctx.scopes.call("tools@1", name, method, ...args);
    expect(await call("listTools")).toHaveLength(2);
    expect(
      await call("invokeTool", { name: "mcp__local__echo", callId: "1", input: { text: "message" } }),
    ).toMatchObject({ content: [{ type: "text", text: "core/false/message" }] });
    const token = core.getRootCliToken();
    const description = await ctx.config.describe(token, name);
    expect(description.schema.properties).toHaveProperty("servers");
    expect((description.schema.properties as Record<string, Record<string, unknown>>).servers["x-windline"]).toMatchObject({
      editable: true,
      live: true,
      control: "json",
    });
    expect(description.restartPending).toEqual([]);
    expect(description.actions).toContainEqual(expect.objectContaining({ id: "mcp.reconnect.local", title: "Reconnect" }));
    const servers = description.values.servers as Record<string, Record<string, unknown>>;
    const reconnected = await ctx.config.action(token, name, description.revision, "mcp.reconnect.local");
    expect(reconnected.displays).toContainEqual(expect.objectContaining({ title: "local status", text: "Connected · 2 tools" }));
    const disabled = await ctx.config.patch(token, name, reconnected.revision, {
      servers: { local: { ...servers.local, enabled: false } },
    });
    expect(disabled.restartPending).toEqual([]);
    expect(await call("listTools")).toEqual([]);
    const enabled = await ctx.config.patch(token, name, disabled.revision, {
      servers: { local: { ...servers.local, enabled: true } },
    });
    expect(enabled.restartPending).toEqual([]);
    expect(await call("listTools")).toHaveLength(2);
    expect(await Bun.file(join(home, "data", name, "settings.json")).exists()).toBeFalse();
  } finally {
    await core.stop();
    expect(core.unloadErrors).toEqual([]);
  }
});
