import type { CliDocSpec, CliPrompts, ConfigRecord, PluginRunInvocation } from "@windline/sdk";
import { argumentsSchema, callbackPortSchema, headerSchema, parseConfig, secureUrl, serverConfigSchema, serverName } from "./config";

const transports = [
  { value: "http", label: "Streamable HTTP", hint: "Endpoint without authentication" },
  { value: "stdio", label: "Local command", hint: "Run an executable on the Windline host" },
  { value: "apiKey", label: "HTTP with API key", hint: "Reference an existing Windline secret" },
  { value: "oauth", label: "HTTP with OAuth", hint: "Sign in after setup" },
] as const;

const doc: CliDocSpec = {
  title: "Windline MCP",
  command: "windline plugin mcp",
  sections: [{ title: "Servers", commands: [
    { name: "setup", hint: "Add an MCP server", tip: "Requires an interactive terminal. Have any secret references ready before beginning." },
  ] }],
};

const invalidDefinition = "Invalid MCP server definition.";

function argumentsFrom(value: string) {
  try {
    return argumentsSchema.safeParse(value ? JSON.parse(value) : []).data;
  } catch {
    return undefined;
  }
}

async function secretRef(prompts: CliPrompts) {
  return {
    provider: await prompts.text("Windline secret provider name"),
    id: await prompts.text("Existing secret ID"),
  };
}

async function serverFields(prompts: CliPrompts, kind: typeof transports[number]["value"]) {
  const optional = { allowEmpty: true };
  if (kind === "stdio") {
    const command = await prompts.text("Executable name or path");
    const args = argumentsFrom(await prompts.text("Arguments as a JSON array of strings (optional)", {
      ...optional,
      validate: value => argumentsFrom(value) ? undefined : 'Use a JSON string array such as ["server.js", "--stdio"].',
    }));
    if (!args) throw new Error(invalidDefinition);
    const cwd = await prompts.text("Working directory (optional)", optional);
    const envRef = await prompts.confirm("Reference a saved JSON object of environment variables?", false)
      ? await secretRef(prompts) : undefined;
    return { kind, command, args, cwd: cwd || undefined, envRef };
  }

  const url = await prompts.text("Streamable HTTP endpoint URL", {
    validate: value => /^https?:\/\//i.test(value) && !/[?#]/.test(value) &&
      URL.canParse(value) && secureUrl(new URL(value)) ? undefined
      : "Use HTTPS or loopback HTTP without credentials, query parameters or fragments.",
  });
  if (kind === "apiKey") {
    const keyRef = await secretRef(prompts);
    const header = await prompts.text("API key header (blank uses Authorization)", {
      ...optional,
      validate: value => !value || headerSchema.safeParse(value).success ? undefined : "Enter an authentication header name.",
    });
    return { kind, url, keyRef, header: header || undefined };
  }
  if (kind === "oauth") {
    const clientId = await prompts.text("Public OAuth client ID (blank uses dynamic registration)", optional);
    const scope = await prompts.text("OAuth scopes (optional)", optional);
    const port = await prompts.text("Loopback callback port (blank uses 33418)", {
      ...optional,
      validate: value => !value || (/^\d+$/.test(value) && callbackPortSchema.safeParse(Number(value)).success)
        ? undefined : "Enter a port from 1024 to 65535.",
    });
    return { kind, url, clientId: clientId || undefined, scope: scope || undefined, port: port ? Number(port) : undefined };
  }
  return { kind, url };
}

export async function run({ args: input, cli, context, token, userId }: PluginRunInvocation) {
  if (!cli) throw new Error("Update Windline Core to use MCP setup.");
  const { prompts, io } = cli;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }

    const args = input.length || !cli.interactive ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    if (args.length !== 1 || args[0] !== "setup") return cli.printUsageError("Choose setup or help.", doc);
    if (!cli.interactive) return cli.printUsageError("MCP setup requires an interactive terminal.", doc, ["setup"]);
    if (userId !== "root") throw new Error("Run setup from the local Windline CLI.");

    const current = await context.config.describe(token, context.name);
    if (!current.writable) throw new Error("Permission denied.");
    const existing = parseConfig(current.values).servers;
    const name = await prompts.text("New MCP server name", {
      validate: value => !serverName.safeParse(value).success ? "Use 1 to 24 letters, digits or hyphens. Start with a letter or digit."
        : existing.has(value) ? "That server name is already configured." : undefined,
    });
    const kind = await prompts.select("How does the MCP server connect?", transports);
    io.out("Use secret references for credentials. Keep secret values out of URLs, commands and arguments.");
    const fields = await serverFields(prompts, kind);
    const enabled = await prompts.confirm(kind === "stdio"
      ? "Enable this server so Windline can run the executable as its service account?"
      : "Enable this server so Windline can connect to the endpoint?", false);
    const checked = serverConfigSchema.safeParse({ ...fields, enabled });
    if (!checked.success) throw new Error(invalidDefinition);
    // The parser supplies defaults for validation. Persist only defined values.
    const server = Object.fromEntries(Object.entries({ ...fields, enabled }).filter(([, value]) => value !== undefined));
    io.out(cli.keyValues([
      ["Add server", name],
      ["Transport", transports.find(choice => choice.value === kind)!.label],
      ["State", enabled ? "Enabled" : "Disabled"],
      ["Connection details", "Omitted from preview"],
    ]));
    if (!await prompts.confirm("Save this MCP server?", false)) return 0;

    await context.config.patch(token, context.name, current.revision, {
      servers: { ...(current.values.servers as ConfigRecord | undefined), [name]: server },
    });
    io.out("Saved. Changes apply when the runtime reads config.toml. If needed, run windline plugin reload mcp.");
    if (!enabled) io.out("Set enabled = true for this server in the MCP config when ready.");
    if (kind === "oauth") io.out("After enabling the server, use Sign in in the MCP config view.");
    return 0;
  } catch (error) {
    if (cli.isCancelled(error)) return cli.printError(error);
    const message = error instanceof Error ? error.message : "";
    const safe = ["Run setup from the local Windline CLI.", "Permission denied.", invalidDefinition];
    return cli.printError(new Error(/revision is stale|changed during the edit/i.test(message)
      ? "MCP configuration changed during setup. Run setup again."
      : safe.includes(message) ? message : "MCP setup could not complete. Check config.toml and rerun setup."));
  }
}
