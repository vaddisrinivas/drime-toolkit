// Entry point for the CLI surface.
//   node proof/parity/run-cli.ts media convert sample --to gif
//   node proof/parity/run-cli.ts media convert sample --to gif --host browser
//   node proof/parity/run-cli.ts storage list / --limit 2
//   node proof/parity/run-cli.ts            (help)
import { buildCli } from "./surfaces/cli.ts";
import { drimeFromEnv } from "./sdk/index.ts";

// Live client when DRIME_API_TOKEN is set; otherwise undefined -> ops run simulated.
let drime;
try { drime = drimeFromEnv(); } catch { /* no token: simulated mode */ }
const cli = buildCli(undefined, { drime });
const argv = process.argv.slice(2);

if (argv.length === 0) {
  console.log(cli.help());
  process.exit(0);
}

const res = await cli.run(argv);
console.log("\nresult:", JSON.stringify({ ok: res.ok, providersUsed: (res as any).providersUsed, location: (res as any).result?.location, format: (res as any).result?.format, entries: (res as any).result?.entries, error: (res as any).error }, null, 2));
process.exit(res.ok ? 0 : 1);
