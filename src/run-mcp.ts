// MCP stdio server: exposes every registry feature as an MCP tool, over the
// official @modelcontextprotocol/sdk (stdio transport + protocol handshake,
// version negotiation and error framing). Point any MCP client (e.g. Claude
// Desktop) at `drime mcp` (or `node dist/run-mcp.js`).
// Needs DRIME_API_TOKEN; DRIME_SIMULATE=1 runs with sample data instead.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildMcp } from "./surfaces/mcp.ts";
import { drimeFromEnv } from "./sdk/index.ts";
import { jsonSafe } from "./surface-data.ts";

const simulate = !!process.env.DRIME_SIMULATE;
let drime;
if (!simulate) try { drime = drimeFromEnv(); } catch (e) {
  // no token: the kernel reports it; with a token, the setting itself is wrong
  if (process.env.DRIME_API_TOKEN || process.env.DRIME_TOKEN) { console.error((e as Error).message); process.exit(1); }
}
const mcp = buildMcp(undefined, { drime, requireLive: !simulate });

const server = new Server(
  { name: "drime-toolkit", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcp.listTools() }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const r = await mcp.callTool(req.params.name, req.params.arguments ?? {});
  const text = JSON.stringify({ ok: r.ok, result: jsonSafe(r.result), error: r.error, providersUsed: r.providersUsed }, null, 2);
  return { content: [{ type: "text", text }], isError: !r.ok };
});

await server.connect(new StdioServerTransport());
