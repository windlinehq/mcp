import { test, expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caller, other, fixture, eventually, rpc } from "./helpers";
import { configActionIds } from "../src/config-details";

test("stdio config commits reconcile live and preserve tool run behavior", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  await using app = fixture(tmp.path);
  const envRef = await app.putSecret("local-env", JSON.stringify({ FIXTURE: "secret-value" }));
  const config = {
    kind: "stdio",
    command: process.execPath,
    cwd: import.meta.dir,
    args: ["stdio.js", "one argument"],
    envRef,
  };
  await app.editServers({ local: config });

  const committed = app.config.get();
  expect(JSON.stringify(committed)).not.toContain("secret-value");
  expect(await Bun.file(join(tmp.path, "settings.json")).exists()).toBeFalse();
  const t = app.tools;
  const specs = await t.listTools(caller);
  expect(specs.map((s) => s.name)).toEqual(["mcp__local__echo", "mcp__local__wait"]);
  const [echo, wait] = specs;
  expect(await t.getTool(caller, echo.name)).toEqual(echo);
  const request = { name: wait.name, input: {}, callId: "a" };
  const pending = t.invokeTool(caller, request);
  expect(await t.cancelToolRun(other, "a")).toBeFalse();
  expect(await t.cancelToolRun(caller, "a")).toBeTrue();
  expect((await pending).errorCode).toBe("TOOL_ABORTED");
  expect(await t.getToolRun(other, "a")).toBeNull();
  expect((await t.invokeTool(caller, request)).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await t.invokeTool(caller, { ...request, callId: "b", timeoutMs: 20 })).errorCode).toBe("TOOL_TIMEOUT");
  expect((await t.invokeTool(caller, { ...request, callId: "c", delegation: "bad" })).errorCode).toBe(
    "TOOL_PERMISSION_DENIED",
  );
  expect((await t.invokeTool(caller, { name: echo.name, input: { text: 2 }, callId: "invalid" })).errorCode).toBe(
    "TOOL_INVALID_INPUT",
  );
  const result = await t.invokeTool(caller, {
    name: echo.name,
    input: { text: "hi", fail: true, update: true },
    callId: "d",
  });
  expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "one argument/true/hi" }] });
  await eventually(async () => (await t.getTool(caller, echo.name)) === null);
  expect(await t.getTool(caller, echo.name)).toBeNull();
  expect(JSON.stringify(app.events)).toContain("mcp__local__replacement");
  expect((await app.describe()).displays).toContainEqual(
    expect.objectContaining({ title: "local status", text: "Connected · 1 tools" }),
  );

  await app.editServers({ local: { ...config, enabled: false } });
  expect(await t.listTools(caller)).toEqual([]);
  await app.editServers(undefined);
  expect(app.config.invalidations).toBeGreaterThan(0);
});

test("HTTP API keys use secret references and reconnect reads rotated values", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  const seen: Headers[] = [];
  using remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen.push(req.headers);
      return rpc(req);
    },
  });
  await using app = fixture(tmp.path);
  const ref = await app.putSecret("api-key", "private-api");
  const config = { kind: "apiKey", url: remote.url.href, keyRef: ref };
  await app.editServers({ a: config });
  expect(JSON.stringify(app.config.get())).not.toContain("private-api");
  expect(await app.tools.listTools(caller)).toHaveLength(1);
  expect(seen.every((headers) => headers.get("authorization") === "Bearer private-api")).toBeTrue();
  expect(seen[0].get("mcp-protocol-version")).toBe("2026-07-28");

  await app.secrets.rotate(ref, "replacement");
  await app.action(configActionIds.reconnect("a"));
  await app.tools.listTools(caller);
  expect(seen.at(-1)?.get("authorization")).toBe("Bearer replacement");

  const second = await app.putSecret("second-api-key", "second");
  await app.editServers({
    a: config,
    b: { kind: "apiKey", url: remote.url.href, keyRef: second, header: "x-api-key" },
  });
  await app.tools.listTools(caller);
  expect(seen.at(-1)?.get("x-api-key")).toBe("second");
  expect(seen.at(-1)?.has("authorization")).toBeFalse();
  await expect(app.editServers({ unsafe: { kind: "http", url: "http://example.test/mcp" } })).rejects.toThrow();
});

test("live HTTP reconciliation refreshes catalogs and removes old routes", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  let name = "first";
  using remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const response = await rpc(req);
      const data = (await response.json()) as any;
      if (data.result.tools) {
        data.result.ttlMs = 0;
        data.result.tools[0].name = name;
      }
      return Response.json(data);
    },
  });
  await using app = fixture(tmp.path);
  await app.editServers({ good: { kind: "http", url: remote.url.href } });
  expect(await app.tools.listTools(caller)).toMatchObject([{ name: "mcp__good__first" }]);
  name = "second";
  expect(await app.tools.listTools(caller)).toMatchObject([{ name: "mcp__good__second" }]);
  expect(await app.tools.getTool(caller, "mcp__good__first")).toBeNull();
});

test("removing an HTTP server terminates its negotiated session", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  const sessions: (string | null)[] = [];
  let terminated = false;
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method === "GET") return new Response(null, { status: 405 });
      if (req.method === "DELETE") {
        terminated = req.headers.get("mcp-session-id") === "legacy";
        return new Response(null, { status: 204 });
      }
      const { id, method } = (await req.json()) as { id?: number; method: string };
      if (method === "server/discover")
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown" } });
      if (method === "initialize")
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "legacy", version: "1" },
            },
          },
          { headers: { "mcp-session-id": "legacy" } },
        );
      sessions.push(req.headers.get("mcp-session-id"));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      const result =
        method === "tools/list"
          ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "stream" }] };
      return new Response("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  await using app = fixture(tmp.path);
  await app.editServers({ old: { kind: "http", url: server.url.href } });
  const result = await app.tools.invokeTool(caller, { name: "mcp__old__echo", callId: "legacy", input: {} });
  expect(result.content).toEqual([{ type: "text", text: "stream" }]);
  expect(sessions).toEqual(["legacy", "legacy", "legacy"]);
  await app.editServers({});
  await eventually(() => terminated);
});
