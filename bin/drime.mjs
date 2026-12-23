#!/usr/bin/env node
// `drime` CLI entry point (published bin). Runs the built engine from dist/.
// Build with `npm run build` (the package's `prepare` does this on install).
// Needs DRIME_API_TOKEN; DRIME_SIMULATE=1 runs with sample data instead.
import { buildCli, drimeFromEnv, jsonSafe } from "../dist/index.js";

const argv = process.argv.slice(2);

// `drime mcp` starts the MCP stdio server (for Claude Desktop / any MCP client);
// `drime ui` serves the web UI and the browser extension's local endpoint.
if (argv[0] === "mcp") {
  await import("../dist/run-mcp.js");
} else if (argv[0] === "ui") {
  await import("../dist/run-ui.js");
} else {
  await runCli();
}

async function runCli() {
  const simulate = !!process.env.DRIME_SIMULATE;
  let drime;
  if (!simulate) try { drime = drimeFromEnv(); } catch (e) {
    // no token: the kernel reports it; with a token, the setting itself is wrong
    if (process.env.DRIME_API_TOKEN || process.env.DRIME_TOKEN) { console.error(e.message); process.exit(1); }
  }

  const cli = buildCli(undefined, { drime, requireLive: !simulate });

  if (argv.length === 0 || argv.includes("--help") || argv[0] === "-h") {
    console.log(cli.help() + "\n  drime mcp (MCP server) | drime ui (local web UI)");
    return;
  }

  const res = await cli.run(argv);
  if (res.ok) {
    const r = res.result ?? {};
    // print the most useful line: a share/file location if present, else the result
    if (r.shareUrl) console.log(r.shareUrl);
    else if (r.location) console.log(String(r.location));
    else if (r.bytes && !r.view) process.stdout.write(r.bytes);
    else console.log(JSON.stringify(jsonSafe(r), null, 2));
  } else {
    console.error("error:", res.error);
    process.exitCode = 1;
  }
}
