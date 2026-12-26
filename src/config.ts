import type { ConfigRecord } from "@windline/sdk";
import type { StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { z } from "zod";

export interface SecretLink {
  readonly provider: string;
  readonly id: string;
}

const line = z.string().trim().min(1).regex(/^[^\r\n\0]+$/);
export const serverName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,23}$/);

export function secureUrl(parsed: URL) {
  return (
    !parsed.username &&
    !parsed.password &&
    !parsed.hash &&
    (parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname)))
  );
}

const url = line.refine(
  (value) => URL.canParse(value) && secureUrl(new URL(value)),
  "Use HTTPS or a loopback HTTP URL without embedded credentials or a fragment.",
);

export const secretLinkSchema = z.strictObject({
  provider: line,
  id: line,
});

const common = { enabled: z.boolean().default(true) };
export const environmentSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().regex(/^[^\0]*$/));
export const argumentsSchema = z.array(z.string().regex(/^[^\0]*$/));
export const headerSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9-]*$/).refine(
  (value) => !/^(host|content-length|accept|content-type|connection|transfer-encoding|mcp-.*)$/i.test(value),
  "Choose an authentication header.",
);
export const callbackPortSchema = z.int().min(1024).max(65535);

export const serverConfigSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("stdio"),
    command: line,
    args: argumentsSchema.default([]),
    cwd: line.optional(),
    envRef: secretLinkSchema.optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("http"), url }),
  z.strictObject({
    ...common,
    kind: z.literal("apiKey"),
    url,
    header: headerSchema.default("Authorization"),
    keyRef: secretLinkSchema,
  }),
  z.strictObject({
    ...common,
    kind: z.literal("oauth"),
    url,
    clientId: line.optional(),
    scope: line.optional(),
    port: callbackPortSchema.default(33418),
  }),
]);

export type ServerConfig = z.infer<typeof serverConfigSchema>;
export type OAuthConfig = Extract<ServerConfig, { kind: "oauth" }>;
export type Credentials = {
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
};

const configValuesSchema = z.strictObject({
  timeoutMs: z.int().min(1000).max(3600000).default(120000),
  servers: z.record(serverName, serverConfigSchema).default({}),
});

export interface ParsedConfig {
  readonly timeoutMs: number;
  readonly servers: ReadonlyMap<string, ServerConfig>;
}

function safeIssue(error: z.ZodError) {
  const path = error.issues[0]?.path.map(String).join(".");
  return path ? `Invalid MCP configuration at ${path}.` : "Invalid MCP configuration.";
}

export function parseConfig(values: ConfigRecord | Record<string, unknown>): ParsedConfig {
  const parsed = configValuesSchema.safeParse(values);
  if (!parsed.success) throw new Error(safeIssue(parsed.error));
  return {
    timeoutMs: parsed.data.timeoutMs,
    servers: new Map(Object.entries(parsed.data.servers)),
  };
}

/** Used by the host before committing edits or accepting a config.toml reload. */
export function validateConfig(values: ConfigRecord): void {
  parseConfig(values);
}

export function sameOAuthTarget(a: ServerConfig | undefined, b: ServerConfig | undefined): boolean {
  return (
    a?.kind === "oauth" &&
    b?.kind === "oauth" &&
    a.url === b.url &&
    a.clientId === b.clientId &&
    a.scope === b.scope &&
    a.port === b.port
  );
}
