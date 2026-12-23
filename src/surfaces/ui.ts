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

function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}

// Paint a view model (from the render op) into HTML. Untrusted email HTML renders in
// a sandboxed iframe with scripts disabled, so a malicious .eml can't run anything.
function renderView(v){
  if(!v||!v.kind) return '';
  if(v.kind==='email'){
    const rows=[['From',v.from],['To',v.to],['Date',v.date],['Subject',v.subject]]
      .map(r=>'<tr><td>'+r[0]+'</td><td>'+esc(r[1])+'</td></tr>').join('');
    const body=v.html
      ? '<iframe class="emlbody" sandbox srcdoc="'+esc(v.html)+'"></iframe>'
      : '<pre class="emlbody">'+esc(v.text||'(no body)')+'</pre>';
    const att=(v.attachments||[]).length
      ? '<div class="att">Attachments: '+v.attachments.map(a=>esc(a.name)+' ('+a.size+' B)').join(', ')+'</div>' : '';
    return '<div class="email"><table class="eh">'+rows+'</table>'+body+att+'</div>';
  }
  if(v.kind==='image') return '<img class="imgview" src="'+esc(v.dataUrl)+'" alt="'+esc(v.name||'image')+'">';
  if(v.kind==='table'){
    const h='<tr>'+(v.columns||[]).map(c=>'<th>'+esc(c)+'</th>').join('')+'</tr>';
    const r=(v.rows||[]).map(row=>'<tr>'+row.map(c=>'<td>'+esc(c)+'</td>').join('')+'</tr>').join('');
    return '<div class="tablewrap"><table class="grid">'+h+r+'</table></div>'+(v.truncated?'<div class="sub">(truncated)</div>':'');
  }
  return '<pre class="viewtext">'+esc(v.text)+'</pre>';
}

// The secret \`drime ui\` prints. It arrives in the URL fragment (never sent to the
// server) or, in the extension popup, is pasted into the field below.
const TOKEN_KEY = "drime-ui-token";
const tokens = () => HOST === "extension" ? localStorage : sessionStorage;
function takeToken() {
  const t = new URLSearchParams(location.hash.slice(1)).get("token");
  if (!t) return;
  tokens().setItem(TOKEN_KEY, t);
  history.replaceState(null, "", location.pathname + location.search);
}
takeToken();
addEventListener("hashchange", takeToken); // a new URL pasted into this tab does not reload it
if (HOST === "extension") {
  const label = document.createElement("label");
  label.innerHTML = 'Token (paste the token printed by drime ui)<input type="password" autocomplete="off">';
  const box = label.querySelector("input");
  box.value = tokens().getItem(TOKEN_KEY) || "";
  box.addEventListener("input", () => tokens().setItem(TOKEN_KEY, box.value.trim()));
  root.appendChild(label);
}
const NO_AUTH = HOST === "extension"
  ? "unauthorized: paste the token printed by drime ui (it changes each time drime ui starts)"
  : "unauthorized: open the full URL printed by drime ui, including #token=...";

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
    '<button>Run</button></form>' +
    '<div class="view" hidden></div>' +
    '<pre class="out" hidden></pre>';
  const form = card.querySelector("form");
  const out = card.querySelector(".out");
  const view = card.querySelector(".view");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = {};
    new FormData(form).forEach((val, k) => { if (val !== "") input[k] = val; });
    if (f.effects !== "read" && !confirm(f.effects + ' op "' + f.id + '" — proceed?')) return;
    view.hidden = true; view.innerHTML = "";
    out.hidden = false; out.textContent = "running...";
    try {
      const r = await fetch(RUN_URL, { method:"POST", headers:{"content-type":"application/json", "x-drime-ui-token": tokens().getItem(TOKEN_KEY) || ""},
        body: JSON.stringify({ id: f.id, input }) });
      if (r.status === 401) { out.textContent = NO_AUTH; return; }
      const j = await r.json();
      if (j.ok && j.result && j.result.view) {
        // a view.* feature returned a renderable model — paint it, hide the raw dump
        out.hidden = true;
        view.hidden = false;
        view.innerHTML = renderView(j.result.view);
      } else {
        out.textContent =
          "host: " + j.host + "\\nproviders: " + JSON.stringify(j.providersUsed) +
          "\\nok: " + j.ok + (j.error?("\\nerror: "+j.error):"") +
          "\\nresult: " + JSON.stringify(j.result?.location ?? j.result?.entries ?? j.result?.format ?? j.result) +
          "\\n\\n" + (j.log||[]).join("\\n");
      }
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
 .view{margin-top:12px}
 .email{border:1px solid #30363d;border-radius:8px;overflow:hidden;background:#0d1117}
 .eh{width:100%;border-collapse:collapse;font-size:12px}
 .eh td{padding:6px 10px;border-bottom:1px solid #1b2330;vertical-align:top}
 .eh td:first-child{color:#8b949e;width:72px;text-transform:uppercase;font-size:10px;letter-spacing:.04em}
 .emlbody{width:100%;min-height:320px;border:0;background:#fff;margin:0}
 pre.emlbody{background:#02050a;color:#c9d1d9;padding:12px;white-space:pre-wrap;min-height:0}
 .att{padding:8px 10px;border-top:1px solid #1b2330;color:#adbac7;font-size:12px}
 .imgview{max-width:100%;border-radius:6px;display:block}
 .tablewrap{overflow:auto;max-height:420px;border:1px solid #30363d;border-radius:8px}
 .grid{border-collapse:collapse;font-size:12px;width:100%}
 .grid th,.grid td{border:1px solid #1b2330;padding:5px 9px;text-align:left;white-space:nowrap}
 .grid th{background:#161b22;position:sticky;top:0;color:#adbac7}
 .viewtext{background:#02050a;padding:12px;border-radius:6px;white-space:pre-wrap;color:#c9d1d9;font-size:12px;max-height:420px;overflow:auto}
`;

/** The client script: registry and endpoint globals, then the form renderer. */
export function uiScript(host: string, runUrl: string, reg = publicRegistry()) {
  // "<" is escaped so no value can close the inline <script> tag
  const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  return `window.__REGISTRY=${js(reg)};window.__HOST=${js(host)};window.__RUN_URL=${js(runUrl)};\n${AUTOFORM}`;
}

/** `scriptSrc` references the script as a file instead of inlining it (MV3 forbids inline scripts). */
export function uiHtml(title: string, host: string, runUrl: string, reg = publicRegistry(), scriptSrc?: string) {
  const script = scriptSrc ? `<script src="${scriptSrc}"></script>` : `<script>${uiScript(host, runUrl, reg)}</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${STYLE}</style></head>
<body>
<h1>${title}</h1>
<div class="sub">Every card below is generated from one registry — no per-feature UI code. Host: <b>${host}</b></div>
<div id="app"></div>
${script}
</body></html>`;
}

export async function generateUi(outDir: string) {
  await mkdir(outDir, { recursive: true });
  const reg = publicRegistry();
  await writeFile(join(outDir, "index.html"), uiHtml("drime-toolkit — Web UI", "browser", "/run", reg));
  await writeFile(join(outDir, "registry.json"), JSON.stringify(reg, null, 2));
  return { file: join(outDir, "index.html"), ids: reg.map((r) => r.id) };
}
