import { test, expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { Store, type Entry } from "../src/config";
import { vault } from "./vault";

test("MCP migrates every credential kind atomically and keeps concurrent edits", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  const file = Bun.file(join(tmp.path, "settings.json"));
  const fixtures: Entry[] = [
    { config: { name: "api", enabled: false, kind: "apiKey", url: "https://example.test", header: "Authorization", key: "private-key" } },
    { config: { name: "cmd", enabled: true, kind: "stdio", command: "node", args: [], env: { TOKEN: "private-env" } } },
    { config: { name: "auth", enabled: true, kind: "oauth", url: "https://example.test", port: 4444 },
      credentials: { tokens: { access_token: "private-access", refresh_token: "private-refresh", token_type: "bearer" } as never } },
  ];
  await new Store(tmp.path).save(new Map(fixtures.map(entry => [entry.config.name, entry])));
  const bad = vault();
  bad.failVerification();
  const context = { dataDir: tmp.path, scopes: bad.scopes } as PluginContext;
  const initial = await Store.open(context);
  const before = await file.text();
  await expect(initial.change(() => initial.entries, true)).rejects.toThrow();
  expect(await file.text()).toBe(before);
  expect(bad.values.size).toBe(0);
  const good = vault();
  Object.assign(context, { scopes: good.scopes });
  expect(await initial.change(() => initial.entries, true)).toBe(3);
  expect(await initial.change(() => initial.entries, true)).toBe(0);
  expect(await file.text()).not.toContain("private-");
  const reloaded = await Store.open(context);
  expect([...reloaded.entries.values()]).toEqual(fixtures);
  await Promise.all(["cmd", "api", "auth"].map(name => reloaded.change(() => {
    const entries = new Map(reloaded.entries);
    entries.delete(name);
    return entries;
  })));
  expect(good.values.size).toBe(0);
  expect(await file.json()).toEqual([]);
});
