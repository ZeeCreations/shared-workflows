#!/usr/bin/env node
// gh-rest — the three GitHub calls release-upload.js makes, for a runner without GitHub's gh tool.
//
// Why: BackupPerfect v0.1.0 waited 5 hours for the only MacBook, was built there, and then stopped with "spawnSync gh
// ENOENT" (run 51854862054, Dec 26 2026): that runner has no gh. Node is always there (setup-node), so the same three
// calls go straight to GitHub's API. Takes gh's own arguments and answers in gh's own words, so release-upload.js needs
// no second way of working:
//   release view <tag> -R owner/name …            → one line per asset: name, state, API address (tab-separated)
//   release upload <tag> <file> -R owner/name [--clobber]
//   api -X DELETE <path>
// Needs GH_TOKEN. Never prints it. GH_REST_API / GH_REST_UPLOADS: other addresses (tests).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const API = process.env.GH_REST_API || "https://api.github.com";
const UPLOADS = process.env.GH_REST_UPLOADS || "https://uploads.github.com";
const HEADERS = { Authorization: `Bearer ${process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ""}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-release-upload" };

async function call(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...HEADERS, ...opts.headers } });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON: the status says it */ }
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${[body?.message, ...(body?.errors || []).map((e) => e.code || e.message)].filter(Boolean).join(" ") || r.statusText}`);
  return body;
}
/** Every page of a list. */
async function all(url) {
  const out = [];
  for (let page = 1; ; page++) { const got = await call(`${url}?per_page=100&page=${page}`); out.push(...got); if (got.length < 100) return out; }
}
/** The release with this tag, a draft too (GitHub's own look-up by tag leaves drafts out). */
async function releaseOf(repo, tag) {
  for (let page = 1; ; page++) {
    const got = await call(`${API}/repos/${repo}/releases?per_page=100&page=${page}`), hit = got.find((r) => r.tag_name === tag);
    if (hit) return hit;
    if (got.length < 100) throw new Error(`release not found: ${tag} in ${repo}`);
  }
}
const assetsOf = (repo, release) => all(`${API}/repos/${repo}/releases/${release.id}/assets`);

async function upload(repo, tag, file, clobber) {
  const release = await releaseOf(repo, tag), name = path.basename(file);
  if (clobber) for (const a of await assetsOf(repo, release)) if (a.name === name) await call(`${API}/repos/${repo}/releases/assets/${a.id}`, { method: "DELETE" });
  const size = fs.statSync(file).size;
  await call(`${UPLOADS}/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, {
    method: "POST", duplex: "half", body: size ? fs.createReadStream(file) : "",
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) },
  });
}

async function main(args) {
  const at = args.indexOf("-R"), repo = at >= 0 ? args[at + 1] : process.env.GH_REPO || process.env.GITHUB_REPOSITORY || "";
  if (args[0] === "release" && args[1] === "view") {
    for (const a of await assetsOf(repo, await releaseOf(repo, args[2]))) console.log([a.name, a.state, a.url].join("\t"));
  } else if (args[0] === "release" && args[1] === "upload") await upload(repo, args[2], args[3], args.includes("--clobber"));
  else if (args[0] === "api" && args[1] === "-X" && args[2] === "DELETE") await call(`${API}/${args[3]}`, { method: "DELETE" });
  else throw new Error(`gh-rest does not know: ${args.slice(0, 2).join(" ")}`);
}
main(process.argv.slice(2)).catch((e) => { console.error(e.cause?.message ? `${e.message}: ${e.cause.message}` : e.message); process.exitCode = 1; });
