import { test, expect } from "bun:test";
import { mkdtempDisposable, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caller, other, fixture, eventually, rpc } from "./helpers";

test("stdio, pagination, run ownership, cancellation and list changes", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  await using app = fixture(tmp.path);
  const saved = await app.edit({
    "new.name": "local",
    "new.command": process.execPath,
    "new.cwd": import.meta.dir,
    "new.args": ["stdio.js", "one argument"],
    "new.env": JSON.stringify({ FIXTURE: "secret-value" }),
  });
  expect(saved.ok).toBe(true);
  expect(JSON.stringify(saved)).not.toContain("secret-value");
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
  await eventually(() => app.registry.servers.get("local")!.routes.size === 1);
  expect(await t.getTool(caller, echo.name)).toBeNull();
  expect(JSON.stringify(app.events)).toContain("mcp__local__replacement");
  expect((await app.edit({ "local.enabled": false })).ok).toBeTrue();
  expect(await t.listTools(caller)).toEqual([]);
  await app.action("remove-local");
  expect(app.registry.store.entries.size).toBe(0);
});

test("modern HTTP, isolated headers and names, key rotation, private persistence", async () => {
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
  {
    await using app = fixture(tmp.path);
    const url = remote.url.href;
    const saved = await app.edit({ "new.kind": "apiKey", "new.name": "a", "new.url": url, "new.key": "private-api" });
    expect(saved.ok).toBeTrue();
    expect(JSON.stringify(saved)).not.toContain("private-api");
    expect((await stat(join(tmp.path, "settings.json"))).mode & 0o777).toBe(0o600);
    expect(await app.tools.listTools(caller)).toHaveLength(1);
    expect(seen.every((h) => h.get("authorization") === "Bearer private-api")).toBeTrue();
    expect(seen[0].get("mcp-protocol-version")).toBe("2026-07-28");
    expect((await app.edit({ "a.url": url + "other" })).ok).toBeFalse();
    expect((await app.edit({ "a.key": "replacement" })).ok).toBeTrue();
    await app.tools.listTools(caller);
    expect(seen.at(-1)?.get("authorization")).toBe("Bearer replacement");
    const added = await app.edit({
      "new.kind": "apiKey",
      "new.name": "b",
      "new.url": url,
      "new.key": "second",
      "new.header": "x-api-key",
    });
    expect(added.ok).toBeTrue();
    expect(await app.tools.listTools(caller)).toHaveLength(2);
    expect(seen.at(-1)?.get("x-api-key")).toBe("second");
    expect(seen.at(-1)?.has("authorization")).toBeFalse();
  }
  await using app = fixture(tmp.path);
  expect(await app.tools.listTools(caller, { tags: ["b"] })).toMatchObject([{ name: "mcp__b__echo", deferred: true }]);
  const result = await app.tools.invokeTool(caller, { name: "mcp__a__echo", callId: "1", input: { x: 42 } });
  expect(result.content).toEqual([
    { type: "text", text: "echo" },
    { type: "text", text: '{"value":42}' },
  ]);
  expect(JSON.stringify(app.events)).not.toContain("replacement");
});

test("failed connections stay isolated, insecure URLs are rejected and expired catalogs refresh", async () => {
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
  expect(
    (await app.edit({ "new.kind": "http", "new.name": "unsafe", "new.url": "http://example.test/mcp" })).ok,
  ).toBeFalse();
  expect((await app.edit({ "new.name": "bad", "new.command": join(tmp.path, "missing") })).ok).toBeTrue();
  expect((await app.edit({ "new.kind": "http", "new.name": "good", "new.url": remote.url.href })).ok).toBeTrue();
  expect(await app.tools.listTools(caller)).toMatchObject([{ name: "mcp__good__first" }]);
  name = "second";
  expect(await app.tools.listTools(caller)).toMatchObject([{ name: "mcp__good__second" }]);
  expect(await app.tools.getTool(caller, "mcp__good__first")).toBeNull();
});

test("legacy Streamable HTTP uses negotiated sessions, consumes SSE and terminates on removal", async () => {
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
  expect((await app.edit({ "new.kind": "http", "new.name": "old", "new.url": server.url.href })).ok).toBeTrue();
  const result = await app.tools.invokeTool(caller, { name: "mcp__old__echo", callId: "legacy", input: {} });
  expect(result.content).toEqual([{ type: "text", text: "stream" }]);
  expect(sessions).toEqual(["legacy", "legacy", "legacy"]);
  await app.action("remove-old");
  await eventually(() => terminated);
});
