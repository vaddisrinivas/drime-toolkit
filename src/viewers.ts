// VIEWERS: pure, dependency-free parsers that turn raw file bytes into a typed
// "view model" the UI/extension surfaces paint in a panel — an .eml as a readable
// email (headers + body + attachments, no Gmail), a CSV/TSV as a table, an image
// inline, JSON/markdown/code as formatted text. No network, no DOM: identical in
// Node, the browser and the extension. The render op (custom-ops.ts) wraps these.

export type ViewModel =
  | { kind: "email"; subject: string; from: string; to: string; date: string; html?: string; text?: string; attachments: { name: string; size: number }[] }
  | { kind: "table"; columns: string[]; rows: string[][]; truncated?: boolean }
  | { kind: "image"; mime: string; name?: string; dataUrl: string }
  | { kind: "markdown"; text: string }
  | { kind: "json"; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "text"; text: string };

const td = new TextDecoder("utf-8");
const te = new TextEncoder();
const toStr = (b?: Uint8Array) => (b ? td.decode(b) : "");

function b64decode(s: string): Uint8Array {
  const clean = s.replace(/\s+/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  return new Uint8Array((globalThis as any).Buffer.from(clean, "base64"));
}
function b64encode(u: Uint8Array): string {
  if (typeof btoa === "function") {
    let bin = "";
    for (const b of u) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  return (globalThis as any).Buffer.from(u).toString("base64");
}
const decodeQP = (s: string) =>
  s.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

/** Minimal RFC 2047 encoded-word decode for header values (=?utf-8?B?..?= / ?Q?..?=). */
function decodeHeader(v: string): string {
  return v.replace(/=\?[^?]+\?([BbQq])\?([^?]*)\?=/g, (_, enc, data) => {
    try {
      if (enc.toUpperCase() === "B") return td.decode(b64decode(data));
      return decodeQP(data.replace(/_/g, " "));
    } catch {
      return data;
    }
  }).trim();
}

const IMG_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
};
const CODE_EXT = new Set(["js","ts","tsx","jsx","py","sh","bash","go","rs","java","c","cpp","h","rb","php","yaml","yml","html","css","xml","sql","toml"]);

export function detectKind(name = "", format = ""): ViewModel["kind"] {
  const ext = (format || name.split(".").pop() || "").toLowerCase();
  if (ext === "eml") return "email";
  if (ext in IMG_MIME) return "image";
  if (ext === "csv" || ext === "tsv") return "table";
  if (ext === "json") return "json";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (CODE_EXT.has(ext)) return "code";
  return "text";
}

// ---- .eml (RFC 822 / MIME) ----
function splitHeaders(raw: string): { headers: Record<string, string>; body: string } {
  const norm = raw.replace(/\r\n/g, "\n");
  const i = norm.indexOf("\n\n");
  const head = i === -1 ? norm : norm.slice(0, i);
  const body = i === -1 ? "" : norm.slice(i + 2);
  const headers: Record<string, string> = {};
  const unfolded = head.replace(/\n[ \t]+/g, " "); // unfold continuation lines
  for (const line of unfolded.split("\n")) {
    const m = /^([^:]+):\s?(.*)$/.exec(line);
    if (m) headers[m[1].toLowerCase().trim()] = m[2];
  }
  return { headers, body };
}
function parseCt(ct: string): { type: string; boundary?: string } {
  const type = (ct.split(";")[0] || "text/plain").trim().toLowerCase();
  const b = /boundary="?([^"\r\n;]+)"?/i.exec(ct);
  return { type, boundary: b?.[1] };
}
function splitParts(body: string, boundary: string): string[] {
  const parts = body.split("--" + boundary);
  return parts.slice(1, -1).map((p) => p.replace(/^\n/, "")).filter(Boolean);
}
function decodeBodyBytes(body: string, cte?: string): Uint8Array {
  const enc = (cte || "").toLowerCase().trim();
  if (enc === "base64") return b64decode(body);
  if (enc === "quoted-printable") return te.encode(decodeQP(body));
  return te.encode(body);
}

export function parseEml(bytes: Uint8Array): ViewModel {
  const top = splitHeaders(toStr(bytes));
  const attachments: { name: string; size: number }[] = [];
  let html: string | undefined;
  let text: string | undefined;

  const walk = (ctLine: string, body: string, cte?: string, disp?: string) => {
    const { type, boundary } = parseCt(ctLine);
    if (type.startsWith("multipart/") && boundary) {
      for (const part of splitParts(body, boundary)) {
        const ph = splitHeaders(part);
        walk(ph.headers["content-type"] || "text/plain", ph.body, ph.headers["content-transfer-encoding"], ph.headers["content-disposition"]);
      }
      return;
    }
    const d = disp || "";
    const fn = /filename="?([^"\r\n;]+)"?/i.exec(d) || /name="?([^"\r\n;]+)"?/i.exec(ctLine);
    const bytesOut = decodeBodyBytes(body, cte);
    if (/attachment/i.test(d) || (fn && !type.startsWith("text/"))) {
      attachments.push({ name: fn ? fn[1] : "attachment", size: bytesOut.length });
      return;
    }
    if (type === "text/html" && html === undefined) html = toStr(bytesOut);
    else if (type === "text/plain" && text === undefined) text = toStr(bytesOut);
  };
  walk(top.headers["content-type"] || "text/plain", top.body, top.headers["content-transfer-encoding"], top.headers["content-disposition"]);

  return {
    kind: "email",
    subject: decodeHeader(top.headers["subject"] || "(no subject)"),
    from: decodeHeader(top.headers["from"] || ""),
    to: decodeHeader(top.headers["to"] || ""),
    date: top.headers["date"] || "",
    html,
    text,
    attachments,
  };
}

// ---- CSV / TSV ----
function parseTable(raw: string, delim: string, maxRows = 500): ViewModel {
  const lines = raw.replace(/\r\n/g, "\n").split("\n").filter((l) => l.length);
  const cell = (line: string) =>
    line.split(delim).map((c) => c.replace(/^"(.*)"$/, "$1").replace(/""/g, '"').trim());
  const columns = lines.length ? cell(lines[0]) : [];
  const rows = lines.slice(1, 1 + maxRows).map(cell);
  return { kind: "table", columns, rows, truncated: lines.length - 1 > maxRows };
}

/** Build a view model from bytes. kindHint "auto" (or undefined) detects from name/format. */
export function buildView(bytes: Uint8Array, name = "file", format = "", kindHint?: string): ViewModel {
  const kind = (kindHint && kindHint !== "auto" ? kindHint : detectKind(name, format)) as ViewModel["kind"];
  switch (kind) {
    case "email":
      return parseEml(bytes);
    case "image": {
      const ext = (format || name.split(".").pop() || "png").toLowerCase();
      const mime = IMG_MIME[ext] || "application/octet-stream";
      return { kind: "image", mime, name, dataUrl: `data:${mime};base64,${b64encode(bytes)}` };
    }
    case "table":
      return parseTable(toStr(bytes), format === "tsv" || name.endsWith(".tsv") ? "\t" : ",");
    case "json": {
      let t = toStr(bytes);
      try { t = JSON.stringify(JSON.parse(t), null, 2); } catch { /* leave as-is */ }
      return { kind: "json", text: t };
    }
    case "markdown":
      return { kind: "markdown", text: toStr(bytes) };
    case "code":
      return { kind: "code", lang: (format || name.split(".").pop() || "txt").toLowerCase(), text: toStr(bytes) };
    default:
      return { kind: "text", text: toStr(bytes) };
  }
}
