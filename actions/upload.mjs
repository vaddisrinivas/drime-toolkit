#!/usr/bin/env node
// Self-contained GitHub Action step: upload a file to Drime Cloud and (optionally)
// mint a public share link. Zero dependencies — uses only Node built-ins + global
// fetch/FormData/Blob (Node 20+), so the action needs no install or build step.
// It calls only Drime's official, published API:
//   POST /uploads
//   POST /file-entries/{entryId}/shareable-link
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { appendFile } from "node:fs/promises";

const env = process.env;
const fail = (m) => { console.error(`::error::${m}`); process.exit(1); };

const token = env.DRIME_API_TOKEN;
const base = (env.DRIME_BASE || "https://app.drime.cloud/api/v1").replace(/\/$/, "");
const origin = new URL(base).origin;
const path = env.INPUT_PATH;
const makeShare = (env.INPUT_SHARE ?? "true") !== "false";
const allowDownload = (env.INPUT_ALLOW_DOWNLOAD ?? "true") !== "false";
const expiresAt = env.INPUT_EXPIRES || undefined;
const password = env.INPUT_PASSWORD || undefined;
const workspaceId = env.INPUT_WORKSPACE_ID || "0";

if (!token) fail("DRIME_API_TOKEN is not set — pass the `token` input (a repository secret).");
if (!path) fail("`path` input is required.");
if (expiresAt && !(/^\d{4}-\d{2}-\d{2}/.test(expiresAt) && !Number.isNaN(Date.parse(expiresAt)))) fail(`expires must be an ISO date (e.g. 2026-12-31), got "${expiresAt}"`);

async function api(method, p, body) {
  const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(base + p, { method, headers, body: payload, redirect: "manual" });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = undefined; }
  if (res.status >= 300 && res.status < 400) fail(`Drime ${method} ${p} -> ${res.status} (redirect: token missing or invalid?)`);
  if (!res.ok) fail(`Drime ${method} ${p} -> ${res.status}: ${json?.message ?? text.slice(0, 200)}`);
  return json ?? {};
}

async function setOutput(name, value) {
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

const bytes = await readFile(path);
const name = basename(path);

const fd = new FormData();
fd.append("file", new Blob([bytes]), name);
fd.append("workspaceId", String(workspaceId));
const up = await api("POST", "/uploads", fd);
const entry = up.fileEntry ?? up.data ?? up;
if (!entry?.id) fail("upload succeeded but no file-entry id was returned");
await setOutput("entry-id", entry.id);

let url = "";
if (makeShare) {
  // the docs disagree on the request key spelling (camelCase vs snake_case): send both
  const body = { allowDownload, allow_download: allowDownload };
  if (expiresAt) body.expiresAt = body.expires_at = expiresAt;
  if (password) body.password = password;
  const sh = await api("POST", `/file-entries/${entry.id}/shareable-link`, body);
  const link = sh.link ?? sh.data ?? sh;
  if (link?.hash) url = `${origin}/drive/s/${link.hash}`;
  // never report a weaker link than the one asked for
  if (expiresAt && link?.expires_at === null) fail(`the share link has no expiry (requested ${expiresAt}); revoke or edit it: ${url}`);
  if (password && link?.password === null) fail(`the share link has no password; revoke or edit it: ${url}`);
  if (!allowDownload && link?.allow_download === true) fail(`the share link allows downloads; revoke or edit it: ${url}`);
  await setOutput("url", url);
}

// Step summary + log
if (env.GITHUB_STEP_SUMMARY) {
  await appendFile(env.GITHUB_STEP_SUMMARY, `### Uploaded to Drime\n\n- **file**: \`${name}\` (entry \`${entry.id}\`)\n${url ? `- **link**: ${url}\n` : ""}`);
}
console.log(url ? `Uploaded ${name} -> ${url}` : `Uploaded ${name} (entry ${entry.id})`);
