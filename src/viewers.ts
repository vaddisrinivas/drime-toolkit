// VIEWERS: turn raw file bytes into a typed "view model" the UI/extension surfaces
// paint in a panel — an .eml as a readable email, a CSV/TSV as a table, an image
// inline, JSON/markdown/code as formatted text. Email/MIME parsing is delegated to
// postal-mime (RFC822/MIME, charsets, nested multipart, encoded words) and CSV/TSV
// to csv-parse (quotes, embedded delimiters/newlines); the rest is trivial and stays
// inline. Runtime-neutral: the render op (custom-ops.ts) wraps these.
import PostalMime from "postal-mime";
import { parse as parseCsv } from "csv-parse/sync";

type Addr = { name?: string; address?: string };

export type ViewModel =
  | { kind: "email"; subject: string; from: string; to: string; date: string; html?: string; text?: string; attachments: { name: string; size: number }[] }
  | { kind: "table"; columns: string[]; rows: string[][]; truncated?: boolean }
  | { kind: "image"; mime: string; name?: string; dataUrl: string }
  | { kind: "markdown"; text: string }
  | { kind: "json"; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "text"; text: string };

const td = new TextDecoder("utf-8");
const toStr = (b?: Uint8Array) => (b ? td.decode(b) : "");

function b64encode(u: Uint8Array): string {
  if (typeof btoa === "function") {
    let bin = "";
    for (const b of u) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  return (globalThis as any).Buffer.from(u).toString("base64");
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

// ---- .eml (RFC 822 / MIME), via postal-mime ----
const fmtAddr = (a?: Addr): string => (a ? (a.name ? `${a.name} <${a.address ?? ""}>` : a.address ?? "") : "");
const fmtList = (xs?: Addr[]): string => (xs ?? []).map(fmtAddr).filter(Boolean).join(", ");

export async function parseEml(bytes: Uint8Array): Promise<ViewModel> {
  const e = await PostalMime.parse(bytes);
  return {
    kind: "email",
    subject: e.subject || "(no subject)",
    from: fmtAddr(e.from as Addr),
    to: fmtList(e.to as Addr[]),
    date: e.date || "",
    html: e.html || undefined,
    text: e.text || undefined,
    attachments: (e.attachments ?? []).map((a) => {
      const c: any = a.content;
      const size = c == null ? 0 : typeof c === "string" ? c.length : c.byteLength ?? c.length ?? 0;
      return { name: a.filename || "attachment", size };
    }),
  };
}

// ---- CSV / TSV, via csv-parse ----
function parseTable(raw: string, delim: string, maxRows = 500): ViewModel {
  let records: string[][] = [];
  try {
    records = parseCsv(raw, { delimiter: delim, relax_column_count: true, skip_empty_lines: true, trim: true, relax_quotes: true }) as string[][];
  } catch {
    records = raw.replace(/\r\n/g, "\n").split("\n").filter(Boolean).map((l) => l.split(delim));
  }
  const columns = records[0] ?? [];
  const body = records.slice(1);
  return { kind: "table", columns, rows: body.slice(0, maxRows), truncated: body.length > maxRows };
}

/** Build a view model from bytes. kindHint "auto" (or undefined) detects from name/format. */
export async function buildView(bytes: Uint8Array, name = "file", format = "", kindHint?: string): Promise<ViewModel> {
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
