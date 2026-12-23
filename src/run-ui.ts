// `drime ui`: serves the generated UI and wires POST /run -> the SAME kernel.
// It runs with your token, so it listens on 127.0.0.1 only, answers only its own
// page and browser extensions, and runs a feature only for a caller that knows the
// session secret printed at start. Everything is served from memory.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { uiHtml } from "./surfaces/ui.ts";
import { jsonSafe, publicRegistry } from "./surface-data.ts";
import { byId } from "./registry.ts";
import { run } from "./kernel.ts";
import { drimeFromEnv } from "./sdk/index.ts";

const simulate = !!process.env.DRIME_SIMULATE;
let drime: ReturnType<typeof drimeFromEnv> | undefined;
if (!simulate) try { drime = drimeFromEnv(); } catch (e) {
  // no token: the kernel reports it; with a token, the setting itself is wrong
  if (process.env.DRIME_API_TOKEN || process.env.DRIME_TOKEN) { console.error((e as Error).message); process.exit(1); }
}

// Never put the secret in anything served: any installed extension can read those.
const token = process.env.DRIME_UI_TOKEN || randomBytes(32).toString("base64url");
if (!/^[\x21-\x7e]{16,}$/.test(token)) {
  console.error("DRIME_UI_TOKEN must be at least 16 printable ASCII characters without spaces");
  process.exit(1);
}
const digest = (s: string) => createHash("sha256").update(s).digest();
const hasToken = (req: IncomingMessage) => timingSafeEqual(digest(String(req.headers["x-drime-ui-token"] ?? "")), digest(token));

const reg = publicRegistry();
const html = uiHtml("drime-toolkit — Web UI", "daemon", "/run", reg);
const assets: Record<string, [type: string, body: string]> = {
  "/": ["text/html; charset=utf-8", html],
  "/index.html": ["text/html; charset=utf-8", html],
  "/registry.json": ["application/json", JSON.stringify(reg, null, 2)],
};

const isExtension = (origin: string) => /^(chrome|moz)-extension:\/\//.test(origin);

/** Blocks DNS rebinding (Host) and cross-site pages (Origin). */
function allowed(req: IncomingMessage, port: number): boolean {
  const { host, origin } = req.headers;
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return false;
  return origin === undefined || origin === `http://${host}` || isExtension(origin);
}

const server = createServer(async (req, res) => {
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!allowed(req, (server.address() as AddressInfo).port)) return reply(403, { ok: false, error: "forbidden" });
  const origin = req.headers.origin;
  if (origin && isExtension(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-headers", "content-type, x-drime-ui-token");
  }
  if (req.method === "OPTIONS") return res.end();

  if (req.method === "POST" && req.url === "/run") {
    if (!hasToken(req)) return reply(401, { ok: false, error: "missing or wrong token" });
    // a cross-site form cannot send this content type without a preflight
    if (!req.headers["content-type"]?.startsWith("application/json")) return reply(415, { ok: false, error: "content-type must be application/json" });
    let body = "";
    for await (const c of req) body += c;
    let call: any;
    try {
      call = JSON.parse(body);
    } catch {
      return reply(400, { ok: false, error: "invalid JSON" });
    }
    const f = byId(call?.id);
    if (!f) return reply(404, { ok: false, error: "unknown feature " + call?.id });
    // the page confirms non-read features before posting
    const result = await run(f, call.input, { host: "daemon", bridge: process.env.DRIME_BRIDGE, drime, requireLive: !simulate, confirm: () => true });
    return reply(200, { ...result, result: jsonSafe(result.result) });
  }

  const asset = req.method === "GET" ? assets[req.url ?? ""] : undefined;
  if (!asset) return reply(404, { ok: false, error: "not found" });
  res.writeHead(200, { "content-type": asset[0] });
  res.end(asset[1]);
});

server.listen(Number(process.env.PORT || 8787), "127.0.0.1", () => {
  console.log(`UI on http://127.0.0.1:${(server.address() as AddressInfo).port}/#token=${encodeURIComponent(token)}${simulate ? "  (sample data)" : ""}`);
});
