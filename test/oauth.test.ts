import type { PluginContext } from "@windline/sdk";
import { Store } from "../src/config";
import { vault } from "./vault";
import { test, expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { caller, fixture, rpc } from "./helpers";

test("OAuth challenge, dynamic registration, state, PKCE, token persistence, refresh and logout", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  const secrets = vault();
  const ctx = { dataDir: tmp.path, scopes: secrets.scopes } as PluginContext;
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const grants: URLSearchParams[] = [];
  let registered = 0;
  let expired = false;
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, origin } = new URL(req.url);
      if (pathname === "/mcp") {
        if (req.headers.get("authorization") !== (expired ? "Bearer renewed" : "Bearer authorized"))
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        return rpc(req);
      }
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: origin + "/mcp", authorization_servers: [origin] });
      if (pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: origin + "/authorize",
          token_endpoint: origin + "/token",
          registration_endpoint: origin + "/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          grant_types_supported: ["authorization_code", "refresh_token"],
        });
      if (pathname === "/register") {
        registered++;
        return Response.json({ ...((await req.json()) as object), client_id: "windline" }, { status: 201 });
      }
      if (pathname === "/token") {
        grants.push(new URLSearchParams(await req.text()));
        return Response.json({
          token_type: "Bearer",
          access_token: expired ? "renewed" : "authorized",
          refresh_token: "refresh-private",
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  {
    await using app = fixture(tmp.path, await Store.open(ctx));
    expect(
      (
        await app.edit({
          "new.name": "protected",
          "new.kind": "oauth",
          "new.url": server.url.origin + "/mcp",
          "new.port": port,
        })
      ).ok,
    ).toBeTrue();
    await app.action("connect-protected");
    await app.tools.listTools(caller);
    const login = app.registry.servers.get("protected")!.login!;
    expect(login.link).toBeDefined();
    const link = new URL(login.link!);
    const redirect = link.searchParams.get("redirect_uri")!;
    expect(redirect).toBe(`http://127.0.0.1:${port}/callback`);
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect((await fetch(redirect + "?code=bad&state=wrong")).status).toBe(400);
    expect(grants).toHaveLength(0);
    const response = await fetch(redirect + "?code=valid&state=" + link.searchParams.get("state"));
    expect(response.status).toBe(200);
    expect(registered).toBe(1);
    expect(grants[0].get("code")).toBe("valid");
    expect(grants[0].get("resource")).toBe(server.url.origin + "/mcp");
    expect(createHash("sha256").update(grants[0].get("code_verifier")!).digest("base64url")).toBe(
      link.searchParams.get("code_challenge")!,
    );
    expect(await app.tools.listTools(caller)).toHaveLength(1);
    expect(JSON.stringify(await app.open())).not.toContain("refresh-private");
  }
  expect(await Bun.file(join(tmp.path, "settings.json")).text()).not.toContain("refresh-private");
  expect([...secrets.values.values()].join("")).toContain("refresh-private");
  expired = true;
  await using app = fixture(tmp.path, await Store.open(ctx));
  expect(await app.tools.listTools(caller)).toHaveLength(1);
  expect(grants[1].get("refresh_token")).toBe("refresh-private");
  expect(registered).toBe(1);
  expect([...secrets.values.values()].join("")).toContain("renewed");
  await app.action("forget-protected");
  expect(secrets.values.size).toBe(0);
  expect(await app.tools.listTools(caller)).toEqual([]);
  expect(await Bun.file(join(tmp.path, "settings.json")).text()).not.toContain("refresh-private");

  expect((await app.edit({ "protected.clientId": "public-client" })).ok).toBeTrue();
  await app.action("connect-protected");
  await app.tools.listTools(caller);
  const link = new URL(app.registry.servers.get("protected")!.login!.link!);
  expect(link.searchParams.get("client_id")).toBe("public-client");
  expect(registered).toBe(1);
  const callback = link.searchParams.get("redirect_uri") + "?code=remote&state=" + link.searchParams.get("state");
  const saved = await app.edit({ "protected.callback": callback });
  expect(saved.ok).toBeTrue();
  expect(JSON.stringify(saved)).not.toContain("code=remote");
  expect(grants.at(-1)?.get("code")).toBe("remote");
  expect(await app.tools.listTools(caller)).toHaveLength(1);
});
