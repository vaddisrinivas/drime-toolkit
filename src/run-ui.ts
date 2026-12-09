// Serves the generated UI and wires POST /run -> the SAME kernel, host "browser".
// Open http://localhost:8787 — every form executes through the identical kernel.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { generateUi } from "./surfaces/ui.ts";
import { byId } from "./registry.ts";
import { run } from "./kernel.ts";

const outDir = join(import.meta.dirname, "dist-ui");
await generateUi(outDir);

const server = createServer(async (req, res) => {
  // CORS so the generated extension popup (file://) can call this too
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  if (req.method === "OPTIONS") return res.end();

  if (req.method === "POST" && req.url === "/run") {
    let body = "";
    for await (const c of req) body += c;
    const { id, input } = JSON.parse(body || "{}");
    const f = byId(id);
    if (!f) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ ok: false, error: "unknown feature " + id }));
    }
    const result = await run(f, input, { host: "browser", bridge: process.env.DRIME_BRIDGE, confirm: () => true });
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(result));
  }

  const path = req.url === "/" || !req.url ? "/index.html" : req.url;
  try {
    const data = await readFile(join(outDir, path.slice(1)));
    res.setHeader("content-type", path.endsWith(".json") ? "application/json" : "text/html");
    res.end(data);
  } catch {
    res.statusCode = 404;
    res.end("not found");
  }
});

const PORT = Number(process.env.PORT || 8787);
server.listen(PORT, () => console.log(`UI on http://localhost:${PORT}  (host=browser → ffmpeg routes to wasm)`));
