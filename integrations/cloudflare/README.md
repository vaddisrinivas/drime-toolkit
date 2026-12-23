# Drime share-link proxy (Cloudflare Worker)

Serve Drime Cloud share links from your own domain. A visitor hits
`https://files.example.com/s/<entryId>` and the Worker 302-redirects them to the
file's public Drime link — reusing an existing shareable link or creating one on
demand. Your API token stays server-side.

## Why

- **Branded, stable URLs** — `files.example.com/s/488163222` instead of a raw Drime hash.
- **No token exposure** — the token lives as a Worker secret, never in the URL or client.
- **On-demand links** — you don't have to pre-create a share for every file.

## Deploy

```bash
cd integrations/cloudflare
npm i -g wrangler            # if you don't have it
wrangler secret put DRIME_API_TOKEN   # paste your Drime personal access token
wrangler deploy
```

Then map a custom domain under **Workers → your worker → Triggers → Custom Domains**
(e.g. `files.example.com`). Links look like `https://files.example.com/s/<entryId>`.

## Notes

- Uses only Drime's official API: `GET`/`POST /file-entries/{entryId}/shareable-link`.
- Runtime-neutral and dependency-free — the same approach the SDK takes, so you can
  swap in `drime-toolkit`'s SDK (`createDrime`) if you want typed calls and retries.
- For heavy traffic, cache the resolved hash in Workers KV to avoid an API round-trip
  per request.
