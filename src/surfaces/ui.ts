// SURFACE 3 — UI. A *generator*: emits a static page whose client script renders
// one schema-driven form per feature from the embedded registry. Zero per-feature
// code. The exact same AUTOFORM string is reused by the extension surface.
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { publicRegistry } from "../surface-data.ts";

export const AUTOFORM = /* js */ `
const REG = window.__REGISTRY;
const HOST = window.__HOST || "browser";
const RUN_URL = window.__RUN_URL || "/run";
const root = document.getElementById("app");

function field(key, spec) {
  const def = spec.default;
  if (spec.enum) {
    return '<label>' + key + '<select name="' + key + '">' +
      spec.enum.map(o => '<option' + (o===def?' selected':'') + '>' + o + '</option>').join('') +
      '</select></label>';
  }
  if (spec.type === "array") {
    const v = Array.isArray(def) ? def.join(",") : "";
    return '<label>' + key + ' (list)<input name="' + key + '" value="' + v + '" placeholder="comma,separated"></label>';
  }
  if (spec.type === "object") {
    const v = def ? JSON.stringify(def) : "";
    return '<label>' + key + ' (json)<textarea name="' + key + '" rows="2" placeholder=\\'{"key":"value"}\\'>' + v + '</textarea></label>';
  }
  const type = spec.type === "number" ? "number" : "text";
  return '<label>' + key + '<input name="' + key + '" type="' + type + '"' +
    (def!==undefined?' value="' + def + '"':'') + ' placeholder="' + (spec.description||'') + '"></label>';
}

for (const f of REG) {
  const props = (f.schema && f.schema.properties) || {};
  const card = document.createElement("div");
  card.className = "card";
  card.innerHTML =
    '<div class="head"><b>' + f.id + '</b> <span class="badge ' + f.effects + '">' + f.effects + '</span></div>' +
    '<p>' + f.summary + '</p>' +
    '<form>' + Object.entries(props).map(([k,v]) => field(k,v)).join('') +
    '<button>Run on ' + HOST + '</button></form>' +
    '<pre class="out" hidden></pre>';
  const form = card.querySelector("form");
  const out = card.querySelector(".out");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = {};
    new FormData(form).forEach((val, k) => { input[k] = val; });
    if (f.effects !== "read" && !confirm(f.effects + ' op "' + f.id + '" — proceed?')) return;
    out.hidden = false; out.textContent = "running...";
    try {
      const r = await fetch(RUN_URL, { method:"POST", headers:{"content-type":"application/json"},
        body: JSON.stringify({ id: f.id, input }) });
      const j = await r.json();
      out.textContent =
        "host: " + j.host + "\\nproviders: " + JSON.stringify(j.providersUsed) +
        "\\nok: " + j.ok + (j.error?("\\nerror: "+j.error):"") +
        "\\nresult: " + JSON.stringify(j.result?.location ?? j.result?.entries ?? j.result?.format ?? j.result) +
        "\\n\\n" + (j.log||[]).join("\\n");
    } catch (err) { out.textContent = "backend not reachable (" + RUN_URL + "): " + err.message; }
  });
  root.appendChild(card);
}
`;

const STYLE = /* css */ `
 body{font:14px system-ui;margin:0;padding:24px;background:#0b0f14;color:#e6edf3}
 h1{font-size:18px} .sub{color:#8b949e;margin-bottom:20px}
 .card{background:#11161d;border:1px solid #222c38;border-radius:10px;padding:16px;margin:0 0 14px;max-width:640px}
 .head{display:flex;gap:8px;align-items:center}
 .badge{font-size:11px;padding:2px 8px;border-radius:999px;text-transform:uppercase}
 .badge.read{background:#17313a;color:#79c0ff} .badge.write{background:#3a2f17;color:#f0b429}
 .badge.destructive{background:#3a1717;color:#ff7b72}
 p{color:#8b949e;margin:6px 0 12px} label{display:block;margin:6px 0;font-size:12px;color:#adbac7}
 input,select,textarea{display:block;width:100%;margin-top:4px;padding:7px;background:#0b0f14;border:1px solid #30363d;border-radius:6px;color:#e6edf3;font:inherit}
 button{margin-top:12px;padding:8px 16px;background:#238636;border:0;border-radius:6px;color:#fff;cursor:pointer}
 .out{margin-top:12px;background:#02050a;padding:12px;border-radius:6px;white-space:pre-wrap;color:#7ee787;font-size:12px}
`;

export function uiHtml(title: string, host: string, runUrl: string, reg = publicRegistry()) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}</style></head>
<body>
<h1>${title}</h1>
<div class="sub">Every card below is generated from one registry — no per-feature UI code. Host: <b>${host}</b></div>
<div id="app"></div>
<script>window.__REGISTRY=${JSON.stringify(reg)};window.__HOST=${JSON.stringify(host)};window.__RUN_URL=${JSON.stringify(runUrl)};</script>
<script>${AUTOFORM}</script>
</body></html>`;
}

export async function generateUi(outDir: string) {
  await mkdir(outDir, { recursive: true });
  const reg = publicRegistry();
  await writeFile(join(outDir, "index.html"), uiHtml("drime-toolkit — Web UI", "browser", "/run", reg));
  await writeFile(join(outDir, "registry.json"), JSON.stringify(reg, null, 2));
  return { file: join(outDir, "index.html"), ids: reg.map((r) => r.id) };
}
