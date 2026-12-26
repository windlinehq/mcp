import { expect, spyOn, test } from "bun:test";
import { createPluginCliHost, startCore, terminalCliPrompts } from "@windline/core";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PromptCancelled } from "../../core/src/cli-prompts";
import manifest from "../windline.json";

const existing = [
  "[windline-mcp]",
  "timeoutMs = 27000",
  "[windline-mcp.servers.existing]",
  'kind = "http"',
  'url = "https://existing-private.example/mcp"',
  "enabled = false",
  "[other-plugin]",
  'setting = "keep"',
  "",
].join("\n");

async function fixture() {
  const tmp = await mkdtempDisposable(join(tmpdir(), "mcp-setup-"));
  try {
    const plugins = join(tmp.path, "plugins");
    const config = join(tmp.path, "config.toml");
    await mkdir(plugins);
    await symlink(resolve(import.meta.dir, ".."), join(plugins, manifest.name), "dir");
    await writeFile(config, existing);
    const core = await startCore({ home: tmp.path, cliInvocation: true, log() {} });
    return {
      core, config,
      async [Symbol.asyncDispose]() {
        try { await core.stop(); }
        finally { await tmp.remove(); }
      },
    };
  } catch (error) {
    await tmp.remove();
    throw error;
  }
}

function terminal(options: {
  choices?: string[];
  texts?: string[];
  confirm?: (message: string) => boolean | Promise<boolean>;
  interactive?: boolean;
  cancelText?: boolean;
} = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const host = createPluginCliHost({
    interactive: options.interactive ?? true,
    io: { out: line => out.push(line), err: line => err.push(line) },
    prompts: {
      ...terminalCliPrompts,
      async select(_, choices) {
        const value = options.choices?.shift();
        const selected = choices.find(choice => choice.value === value);
        if (!selected) throw new Error("Unexpected menu choice.");
        return selected.value;
      },
      async text(_, config) {
        if (options.cancelText) throw new PromptCancelled("Cancelled.");
        const value = options.texts?.shift();
        expect(value).toBeDefined();
        expect(config?.validate?.(value!)).toBeUndefined();
        return value!;
      },
      async confirm(message, initial) {
        expect(initial).toBe(false);
        return options.confirm?.(message) ?? false;
      },
      async password() { throw new Error("Unexpected password prompt."); },
    },
  });
  return { out, err, host };
}

test("setup previews and adds supported MCP transports without connecting", async () => {
  await using app = await fixture();
  expect(app.core.rejected).toEqual([]);
  const commands = [
    ["http", ["web", "http://127.0.0.1:12345/mcp"]],
    ["stdio", ["local", "/fixture/mcp-binary", '["server.js","--flag"]', "/fixture/cwd", "vault", "fixture-env-id"]],
    ["apiKey", ["key", "https://fixture-private.example/mcp", "vault", "fixture-key-id", "X-API-Key"]],
    ["oauth", ["oauth", "https://fixture-private.example/mcp", "fixture-public-id", "read", "33818"]],
  ] as const;
  for (const [kind, texts] of commands) {
    const t = terminal({
      choices: ["setup", kind], texts: [...texts],
      confirm: message => /Save this|Reference a saved/.test(message),
    });
    expect(await app.core.runPlugin(manifest.name, [], t.host)).toBe(0);
    const output = [...t.out, ...t.err].join("\n");
    expect(output).toContain("Omitted from preview");
    expect(output).toContain("windline plugin reload mcp");
    for (const part of ["existing-private", "fixture", "127.0.0.1", "--flag", "X-API-Key"]) {
      expect(output).not.toContain(part);
    }
  }
  const saved = Bun.TOML.parse(await readFile(app.config, "utf8"));
  expect(saved).toEqual({
    "other-plugin": { setting: "keep" },
    "windline-mcp": {
      timeoutMs: 27000,
      servers: {
        existing: { kind: "http", url: "https://existing-private.example/mcp", enabled: false },
        web: { kind: "http", url: "http://127.0.0.1:12345/mcp", enabled: false },
        local: { kind: "stdio", command: "/fixture/mcp-binary", args: ["server.js", "--flag"], cwd: "/fixture/cwd",
          envRef: { provider: "vault", id: "fixture-env-id" }, enabled: false },
        key: { kind: "apiKey", url: "https://fixture-private.example/mcp", keyRef: { provider: "vault", id: "fixture-key-id" },
          header: "X-API-Key", enabled: false },
        oauth: { kind: "oauth", url: "https://fixture-private.example/mcp", clientId: "fixture-public-id", scope: "read",
          port: 33818, enabled: false },
      },
    },
  });
});

test("setup declines writes on No, cancellation, a pipe, JSON arguments or duplicate names", async () => {
  await using app = await fixture();
  const run = (args: string[], t: ReturnType<typeof terminal>) => app.core.runPlugin(manifest.name, args, t.host);
  const pipe = terminal({ interactive: false });
  expect(await run(["setup"], pipe)).toBe(2);
  expect(await run(["setup", "--json"], pipe)).toBe(2);
  expect(pipe.out).toEqual([]);
  expect(await run(["setup", "--help"], pipe)).toBe(0);
  expect(pipe.out.join("\n")).toContain("interactive terminal");
  expect(await run(["setup"], terminal({ cancelText: true }))).toBe(130);
  expect(await run(["setup"], terminal({ choices: ["http"], texts: ["web", "https://example.test/mcp"] }))).toBe(0);
  const duplicate = terminal();
  const host = createPluginCliHost({
    interactive: true,
    io: duplicate.host.io,
    prompts: {
      ...duplicate.host.prompts,
      async text(_, config) {
        expect(config?.validate?.("existing")).toContain("already configured");
        throw new PromptCancelled("Cancelled.");
      },
    },
  });
  expect(await app.core.runPlugin(manifest.name, ["setup"], host)).toBe(130);
  expect(await readFile(app.config, "utf8")).toBe(existing);
});

test("setup leaves competing config changes in place", async () => {
  await using app = await fixture();
  const updated = existing.replace("27000", "29000");
  const t = terminal({
    choices: ["http"], texts: ["web", "https://fixture-private.example/mcp"],
    async confirm(message) {
      if (!message.startsWith("Save")) return false;
      await writeFile(app.config, updated);
      return true;
    },
  });
  expect(await app.core.runPlugin(manifest.name, ["setup"], t.host)).toBe(1);
  expect(t.err.join("\n")).toContain("configuration changed");
  expect(await readFile(app.config, "utf8")).toBe(updated);
});

test("enabling an HTTP server saves it without network requests from the setup process", async () => {
  await using app = await fixture();
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request during setup."));
  try {
    const t = terminal({ choices: ["http"], texts: ["web", "https://example.test/mcp"], confirm: () => true });
    expect(await app.core.runPlugin(manifest.name, ["setup"], t.host)).toBe(0);
    expect(Bun.TOML.parse(await readFile(app.config, "utf8"))).toMatchObject({
      "windline-mcp": { servers: { web: { enabled: true } } },
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});
