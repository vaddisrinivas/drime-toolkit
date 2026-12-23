// Cloudflare Worker — front Drime share links on YOUR own domain.
//
//   GET /s/<entryId>   -> 302 to the file's public Drime share link
//
// It reuses an existing shareable link when there is one, and creates one on demand
// otherwise, then redirects the visitor to Drime's public viewer. So you can hand out
// stable, branded URLs like https://files.example.com/s/488163222 that resolve to the
// live Drime share — without exposing your API token.
//
// Zero dependencies: only the official Drime API (GET/POST .../shareable-link).
//
// Deploy:
//   wrangler secret put DRIME_API_TOKEN      # your Drime personal access token
//   wrangler deploy
//
// Optional vars (wrangler.toml [vars]): DRIME_BASE, ALLOW_DOWNLOAD ("true"/"false").

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/s\/(\d+)\/?$/);
    if (!m) return new Response("Not found. Usage: /s/<entryId>", { status: 404 });

    const token = env.DRIME_API_TOKEN;
    if (!token) return new Response("DRIME_API_TOKEN is not configured", { status: 500 });

    const base = (env.DRIME_BASE || "https://app.drime.cloud/api/v1").replace(/\/$/, "");
    const origin = new URL(base).origin;
    const entryId = m[1];
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };

    const hashFrom = (j) => (j?.link ?? j?.data ?? j)?.hash;

    // Reuse an existing link, else create one.
    let hash;
    const got = await fetch(`${base}/file-entries/${entryId}/shareable-link`, { headers });
    if (got.ok) hash = hashFrom(await got.json().catch(() => ({})));

    if (!hash) {
      const allowDownload = (env.ALLOW_DOWNLOAD ?? "true") !== "false";
      const created = await fetch(`${base}/file-entries/${entryId}/shareable-link`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ allowDownload, allow_download: allowDownload }), // docs disagree on spelling
      });
      if (!created.ok) return new Response(`Drime error ${created.status}`, { status: 502 });
      hash = hashFrom(await created.json().catch(() => ({})));
    }

    if (!hash) return new Response("Could not resolve a share link", { status: 502 });
    return Response.redirect(`${origin}/drive/s/${hash}`, 302);
  },
};
