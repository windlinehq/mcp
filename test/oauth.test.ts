import { test, expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { configActionIds } from "../src/config-details";
import { caller, fixture, rpc } from "./helpers";
import { vault } from "./vault";

test("OAuth status, sign in/out, callback action and credentials in secret@1", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  const secrets = vault();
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

  const config = { kind: "oauth", url: server.url.origin + "/mcp", port };
  {
    await using app = fixture(tmp.path, {}, secrets);
    await app.editServers({ protected: config });
    const initial = await app.describe();
    expect(initial.actions).toContainEqual(expect.objectContaining({ id: configActionIds.reconnect("protected"), title: "Sign in" }));

    await app.action(configActionIds.reconnect("protected"));
    const pending = await app.describe();
    const link = new URL(pending.displays!.find((display) => display.title === "protected authorization")!.href!);
    const redirect = link.searchParams.get("redirect_uri")!;
    expect(redirect).toBe(`http://127.0.0.1:${port}/callback`);
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect(pending.actions).toContainEqual(expect.objectContaining({
      id: configActionIds.callback("protected"),
      input: expect.objectContaining({ properties: { url: expect.objectContaining({ writeOnly: true }) } }),
    }));

    const invalid = redirect + "?code=bad&state=wrong";
    await expect(app.action(configActionIds.callback("protected"), { url: invalid })).rejects.toThrow();
    expect(grants).toHaveLength(0);
    const callback = redirect + "?code=valid&state=" + link.searchParams.get("state");
    await app.action(configActionIds.callback("protected"), { url: callback });
    expect(registered).toBe(1);
    expect(grants[0].get("code")).toBe("valid");
    expect(grants[0].get("resource")).toBe(server.url.origin + "/mcp");
    expect(createHash("sha256").update(grants[0].get("code_verifier")!).digest("base64url")).toBe(
      link.searchParams.get("code_challenge")!,
    );
    expect(await app.tools.listTools(caller)).toHaveLength(1);
    expect(JSON.stringify(app.config.get())).not.toContain("refresh-private");
    expect(JSON.stringify(await app.describe())).not.toContain("refresh-private");
  }

  expect([...secrets.values.values()].join("\n")).toContain("refresh-private");
  expired = true;
  {
    await using app = fixture(tmp.path, { servers: { protected: config } }, secrets);
    expect(await app.tools.listTools(caller)).toHaveLength(1);
    expect(grants.at(-1)?.get("refresh_token")).toBe("refresh-private");
    expect(registered).toBe(1);
    expect([...secrets.values.values()].join("\n")).toContain("renewed");
    expect((await app.describe()).actions).toContainEqual(
      expect.objectContaining({ id: configActionIds.signOut("protected"), title: "Sign out" }),
    );
    await app.action(configActionIds.signOut("protected"));
    expect(secrets.values.size).toBe(0);
    expect(await app.tools.listTools(caller)).toEqual([]);
    expect((await app.describe()).actions).not.toContainEqual(expect.objectContaining({ id: configActionIds.signOut("protected") }));
  }

  {
    await using app = fixture(tmp.path, {}, secrets);
    await app.editServers({ protected: { ...config, clientId: "public-client" } });
    await app.action(configActionIds.reconnect("protected"));
    const link = new URL((await app.describe()).displays!.find((display) => display.title === "protected authorization")!.href!);
    expect(link.searchParams.get("client_id")).toBe("public-client");
    expect(registered).toBe(1);
    const callback = link.searchParams.get("redirect_uri") + "?code=remote&state=" + link.searchParams.get("state");
    await app.action(configActionIds.callback("protected"), { url: callback });
    await app.tools.listTools(caller);
    expect(grants.at(-1)?.get("code")).toBe("remote");
  }
});
