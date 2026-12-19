import { test, expect } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config";
import { fixture } from "./helpers";
import { vault } from "./vault";

test("config stores secret references, never values or OAuth credentials", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "mcp-"));
  const secrets = vault();
  const keyRef = await secrets.put("external-api-key", "private-key");
  const envRef = await secrets.put("external-env", JSON.stringify({ TOKEN: "private-env" }));
  await using app = fixture(tmp.path, {}, secrets);

  await app.editServers({
    api: { kind: "apiKey", url: "https://example.test/mcp", keyRef },
    cmd: { kind: "stdio", command: "node", args: [], envRef },
  });
  const publicValues = JSON.stringify(app.config.get());
  expect(publicValues).toContain(keyRef.id);
  expect(publicValues).toContain(envRef.id);
  expect(publicValues).not.toContain("private-key");
  expect(publicValues).not.toContain("private-env");
  const details = await app.describe();
  expect(JSON.stringify(details)).not.toContain("private-key");
  expect(JSON.stringify(details)).not.toContain("private-env");
  expect(await Bun.file(join(tmp.path, "settings.json")).exists()).toBeFalse();

  expect(() => validateConfig({
    servers: {
      api: { kind: "apiKey", url: "https://example.test/mcp", key: "private-key" },
    },
  })).toThrow();
  expect(() => validateConfig({
    servers: {
      cmd: { kind: "stdio", command: "node", env: { TOKEN: "private-env" } },
    },
  })).toThrow();
});
