// MCP stdio server: exposes every registry feature as an MCP tool over
// newline-delimited JSON-RPC — no SDK dependency. Point any MCP client
// (e.g. Claude Desktop) at `drime mcp` (or `node dist/run-mcp.js`).
// Live against Drime when DRIME_API_TOKEN is set; simulated otherwise.
import { createInterface } from "node:readline";
import { buildMcp } from "./surfaces/mcp.ts";
import { drimeFromEnv } from "./sdk/index.ts";

let drime;
try { drime = drimeFromEnv(); } catch { /* no token: simulated */ }
const mcp = buildMcp(undefined, { drime });

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const t = line.trim();
  if (!t) return;
  let msg: any;
  try { msg = JSON.parse(t); } catch { return; }
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      reply(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "drime-toolkit", version: "0.1.0" },
      });
    } else if (method === "tools/list") {
      reply(id, { tools: mcp.listTools() });
    } else if (method === "tools/call") {
      const r = await mcp.callTool(params?.name, params?.arguments ?? {});
      const text = JSON.stringify({ ok: r.ok, result: r.result, error: r.error, providersUsed: r.providersUsed }, null, 2);
      reply(id, { content: [{ type: "text", text }], isError: !r.ok });
    } else if (method === "ping") {
      reply(id, {});
    } else if (id !== undefined) {
      // unknown request (notifications like notifications/initialized have no id: ignore)
      fail(id, -32601, "method not found: " + method);
    }
  } catch (e: any) {
    if (id !== undefined) fail(id, -32603, e?.message ?? String(e));
  }
});
