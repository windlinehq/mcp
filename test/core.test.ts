import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { PluginContext, PluginDefinition } from "@windline/sdk";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/config";

test("Core loads both scopes and routes a real subprocess call", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-core-"));
  const home = tmp.path;
  const name = "windline-mcp";
  const fixture = join(home, "plugins", "test-client");
  await mkdir(fixture, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(home, "plugins", name), "dir");
  await writeFile(join(home, "config.toml"), "[windline-mcp]\ntimeoutMs = 10000\n");
  const data = join(home, "data", name);
  await mkdir(data, { recursive: true });
  new Store(data).save(
    new Map([
      [
        "local",
        {
          config: {
            name: "local",
            kind: "stdio",
            enabled: true,
            command: process.execPath,
            args: [join(import.meta.dir, "stdio.js"), "core"],
          },
        },
      ],
    ]),
  );
  await writeFile(
    join(fixture, "windline.json"),
    JSON.stringify({
      name: "test-client",
      entry: "index.js",
      require: ["tools@1", "settings@1"],
    }),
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
    expect(ctx.scopes.providers("settings@1")).toContain(name);
    expect(ctx.scopes.providers("tools@1")).toContain(name);
    const call = (method: string, ...args: unknown[]) => ctx.scopes.call("tools@1", name, method, ...args);
    expect(await call("listTools")).toHaveLength(2);
    expect(
      await call("invokeTool", { name: "mcp__local__echo", callId: "1", input: { text: "message" } }),
    ).toMatchObject({ content: [{ type: "text", text: "core/false/message" }] });
  } finally {
    await core.stop();
    expect(core.unloadErrors).toEqual([]);
  }
});
