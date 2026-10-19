// Smoke test over real MCP stdio: lists tools, waits for the plugin, calls one.
//   node test-client.js                      -> list tools + bridge_status + ping
//   node test-client.js get_timeline '{"effects":"none"}'
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [toolName = "ping", rawArgs = "{}"] = process.argv.slice(2);

const client = new Client({ name: "bridge-test", version: "1.0.0" });
// Pass the full environment so PREMIERE_BRIDGE_PORT etc. reach the server
// (the SDK otherwise forwards only a minimal safe set).
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(here, "index.js")], env: { ...process.env }, stderr: "inherit" }));

const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));

const text = (r) => r.content.map((c) => (c.type === "image" ? `[image ${c.mimeType} ${Math.round((c.data.length * 3) / 4)} bytes] ` : c.text)).join("");
for (let i = 0; i < 20; i++) {
  const st = JSON.parse(text(await client.callTool({ name: "bridge_status", arguments: {} })));
  if (st.plugin_connected || st.error) { console.log("bridge_status:", JSON.stringify(st)); break; }
  if (i === 19) console.log("bridge_status: plugin did not connect within 10s");
  await new Promise((r) => setTimeout(r, 500));
}

const t0 = Date.now();
const res = await client.callTool({ name: toolName, arguments: JSON.parse(rawArgs) });
console.log(`${toolName} (${Date.now() - t0}ms):`, text(res));
await client.close();
