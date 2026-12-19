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

// Serialize small atomic replacements so token refresh and settings saves cannot
// overwrite each other. Only a live connection may write its own credentials.
export class Store {
  private readonly file: string;
  entries = new Map<string, Entry>();

  constructor(dataDir: string) {
    this.file = join(dataDir, "settings.json");
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"));
      for (const entry of z
        .array(
          z.strictObject({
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
          }),
        )
        .parse(saved)) {
        if (this.entries.has(entry.config.name)) throw new Error();
        this.entries.set(entry.config.name, entry);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read saved MCP settings.");
    }
  }

  save(entries: Map<string, Entry>) {
    const temp = this.file + "." + crypto.randomUUID();
    try {
      writeFileSync(temp, JSON.stringify([...entries.values()]), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.file);
      this.entries = entries;
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
