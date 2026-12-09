#!/usr/bin/env node
// `drime` CLI entry point (published bin). Runs the built engine from dist/.
// Build with `npm run build` (the package's `prepare` does this on install).
// Live against Drime when DRIME_API_TOKEN is set; simulated otherwise.
import { buildCli, drimeFromEnv } from "../dist/index.js";

const argv = process.argv.slice(2);

// `drime mcp` starts the MCP stdio server (for Claude Desktop / any MCP client).
if (argv[0] === "mcp") {
  await import("../dist/run-mcp.js");
} else {
  await runCli();
}

async function runCli() {
let drime;
try { drime = drimeFromEnv(); } catch { /* no token: simulated mode */ }

const cli = buildCli(undefined, { drime });

if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
  console.log(cli.help());
  process.exit(0);
}

const res = await cli.run(argv);
if (res.ok) {
  const r = res.result ?? {};
  // print the most useful line: a share/file location if present, else the result
  if (r.shareUrl) console.log(r.shareUrl);
  else if (r.location) console.log(String(r.location));
  else console.log(JSON.stringify(r, null, 2));
} else {
  console.error("error:", res.error);
}
process.exit(res.ok ? 0 : 1);
}
