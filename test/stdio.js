import { createInterface } from "node:readline";

let updated = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const tool = (name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  });
  if (method === "server/discover") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Legacy" } }));
  } else if (method === "initialize") {
    reply({
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "fixture", version: "1" },
    });
  } else if (method === "tools/list") {
    if (updated) reply({ tools: [tool("replacement")] });
    else if (params?.cursor) reply({ tools: [tool("wait")] });
    else reply({ tools: [tool("echo")], nextCursor: "page2" });
  } else if (method === "tools/call" && params.name === "echo") {
    const text = [process.argv[2], process.env.FIXTURE === "secret-value", params.arguments.text].join("/");
    reply({ content: [{ type: "text", text }], isError: !!params.arguments.fail });
    if (params.arguments.update) {
      updated = true;
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
    }
  }
}
