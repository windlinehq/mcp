import { createHash } from "node:crypto";
import type { PluginContext } from "@windline/sdk";
import { destination, isLink, readSecretValue, removeSecret, stageSecret, type SecretLink } from "./secrets";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { z } from "zod";

export function secureUrl(url: URL) {
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  );
}

const line = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n\0]+$/);
const url = line.refine(
  (value) => URL.canParse(value) && secureUrl(new URL(value)),
  "Use HTTPS or a loopback HTTP URL without embedded credentials or a fragment.",
);
const common = {
  name: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,23}$/, "Use 1–24 letters, digits or hyphens, starting with a letter or digit."),
  enabled: z.boolean().default(true),
};
export const environment = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().regex(/^[^\0]*$/));
export const configSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("stdio"),
    command: line,
    args: z.array(z.string().regex(/^[^\0]*$/)).default([]),
    cwd: line.optional(),
    env: environment.optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("http"), url }),
  z.strictObject({
    ...common,
    kind: z.literal("apiKey"),
    url,
    header: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9-]*$/)
      .default("Authorization")
      .refine(
        (v) => !/^(host|content-length|accept|content-type|connection|transfer-encoding|mcp-.*)$/i.test(v),
        "Choose an authentication header.",
      ),
    key: z
      .string()
      .trim()
      .regex(/^[\x20-\x7e]+$/, "Enter a nonempty, single-line API key."),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("oauth"),
    url,
    clientId: line.optional(),
    scope: line.optional(),
    port: z.int().min(1024).max(65535).default(33418),
  }),
]);
export type Config = z.infer<typeof configSchema>;
export type OAuthConfig = Extract<Config, { kind: "oauth" }>;
export type Credentials = { client?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens };
export type Entry = { config: Config; credentials?: Credentials };

const entrySchema = z.strictObject({
  config: configSchema,
  credentials: z
    .object({
      client: z
        .custom<StoredOAuthClientInformation>((v) => z.object({ client_id: z.string() }).safeParse(v).success)
        .optional(),
      tokens: z
        .custom<StoredOAuthTokens>((v) => z.object({ access_token: z.string() }).safeParse(v).success)
        .optional(),
    })
    .optional(),
});

function split(entry: Entry) {
  const config = { ...entry.config };
  if (config.kind === "apiKey") {
    const { key, ...publicConfig } = config;
    return { config: publicConfig, value: key };
  }
  if (config.kind === "stdio" && config.env) {
    const { env, ...publicConfig } = config;
    return { config: publicConfig, value: JSON.stringify(env) };
  }
  return { config, value: entry.credentials && JSON.stringify(entry.credentials) };
}

export class Store {
  private readonly file: string;
  private revision?: string;
  private refs = new Map<string, SecretLink>();
  private tail = Promise.resolve();
  entries = new Map<string, Entry>();

  constructor(dataDir: string, private readonly context?: PluginContext) {
    this.file = join(dataDir, "settings.json");
    if (!context) for (const raw of this.load()) this.add(raw);
  }

  private snapshot() {
    try {
      const raw = readFileSync(this.file, "utf8");
      return { raw, revision: createHash("sha256").update(raw).digest("hex") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { raw: "[]", revision: undefined };
      throw error;
    }
  }

  private load(): unknown[] {
    try {
      const { raw, revision } = this.snapshot();
      this.revision = revision;
      return z.array(z.unknown()).parse(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Cannot read saved MCP settings.");
    }
  }

  private add(raw: unknown) {
    const parsed = entrySchema.safeParse(raw);
    if (!parsed.success || this.entries.has(parsed.data.config.name)) throw new Error("Invalid MCP settings.");
    this.entries.set(parsed.data.config.name, parsed.data);
  }

  static async open(context: PluginContext) {
    const store = new Store(context.dataDir, context);
    for (const raw of store.load()) {
      const saved = raw as { config: Config; ref?: SecretLink };
      if (!isLink(saved?.ref)) {
        store.add(raw);
        continue;
      }
      const { config, ref } = saved;
      const value = await readSecretValue(context, ref);
      try {
        if (config.kind === "apiKey") store.add({ config: { ...config, key: value } });
        else if (config.kind === "stdio") store.add({ config: { ...config, env: JSON.parse(value) } });
        else if (config.kind === "oauth") store.add({ config, credentials: JSON.parse(value) });
        else throw new Error();
      } catch { throw new Error("Invalid saved MCP credentials."); }
      store.refs.set(config.name, ref);
    }
    return store;
  }

  // Build from the latest committed entries so overlapping refreshes and
  // settings edits cannot overwrite each other with old snapshots.
  change(build: () => Map<string, Entry>, migrate = false) {
    const task = this.tail.then(() => this.save(build(), migrate));
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  async save(entries: Map<string, Entry>, migrate = false) {
    const ctx = this.context;
    const refs = new Map<string, SecretLink>();
    const staged: SecretLink[] = [];
    const records: unknown[] = [];
    const temp = this.file + "." + crypto.randomUUID();
    try {
      for (const [name, entry] of entries) {
        const old = this.refs.get(name);
        const previous = this.entries.get(name);
        const { config, value } = split(entry);
        if (ctx && value && (old || migrate || !previous || split(previous).value !== value)) {
          const target = destination(ctx, old, migrate);
          if (target) {
            let ref = old;
            if (!ref || !previous || split(previous).value !== value) {
              ref = await stageSecret(ctx, target, "mcp-" + name, value);
              staged.push(ref);
            }
            refs.set(name, ref);
            records.push({ config, ref });
            continue;
          }
        }
        records.push(entry);
      }
      const raw = JSON.stringify(records);
      writeFileSync(temp, raw, { mode: 0o600, flag: "wx" });
      if (this.snapshot().revision !== this.revision) throw new Error("Saved MCP settings changed. Restart and retry.");
      renameSync(temp, this.file);
      this.revision = createHash("sha256").update(raw).digest("hex");
    } catch (error) {
      if (ctx) for (const ref of staged) await removeSecret(ctx, ref).catch(() => {});
      throw error;
    } finally {
      rmSync(temp, { force: true });
    }
    const previous = this.refs;
    this.entries = entries;
    this.refs = refs;
    if (ctx) for (const [name, ref] of previous) {
      if (refs.get(name) !== ref) await removeSecret(ctx, ref).catch(() => ctx.log("Previous MCP credential needs manual cleanup."));
    }
    return staged.length;
  }
}
