// Entry point for the CLI surface.
//   node src/run-cli.ts storage list / --limit 2
//   node src/run-cli.ts media thumbnail sample
//   node src/run-cli.ts            (help)
import { buildCli } from "./surfaces/cli.ts";
import { drimeFromEnv } from "./sdk/index.ts";

// Needs DRIME_API_TOKEN; DRIME_SIMULATE=1 runs with sample data instead.
const simulate = !!process.env.DRIME_SIMULATE;
let drime;
if (!simulate) try { drime = drimeFromEnv(); } catch (e) {
  // no token: the kernel reports it; with a token, the setting itself is wrong
  if (process.env.DRIME_API_TOKEN || process.env.DRIME_TOKEN) { console.error((e as Error).message); process.exit(1); }
}
const cli = buildCli(undefined, { drime, requireLive: !simulate });
const argv = process.argv.slice(2);

if (argv.length === 0 || argv.includes("--help")) {
  console.log(cli.help());
} else {
  const res = await cli.run(argv);
  console.log("\nresult:", JSON.stringify({ ok: res.ok, providersUsed: (res as any).providersUsed, location: (res as any).result?.location, format: (res as any).result?.format, entries: (res as any).result?.entries, error: (res as any).error }, null, 2));
  if (!res.ok) process.exitCode = 1;
}
