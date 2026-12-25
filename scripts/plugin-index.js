#!/usr/bin/env node
// Signed plugin list for Solara's package browser (Zee Dec 24 2026: every program updates by itself and can go back).
//
// SolPlugs keeps its list of plugins in arpeggi5150/SolPlugs index.json. Solara updates plugins by itself only from a list
// signed with the central update key, and that key never leaves this repo's secrets. So .github/workflows/plugin-index.yml
// reads the list, checks it here, signs the exact bytes and puts both files in ONE commit on the `registry` branch:
//   https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/solplugs/index.json  (+ .sig)
// One commit, so Solara never meets a new list with an old signature for longer than the raw cache.
//
// Checked before the key is used, so a bad list is never signed:
//   - it is a solplugs-index, format 1, with unique, plain package ids and x.y.z versions;
//   - every download is a file of a public release of one of Zee's own "-Releases" repos, over https;
//   - GitHub reports the same size and SHA-256 for that file;
//   - no package's version is older than in the list signed last (an old list cannot be signed again). A package may be
//     left out: Solara leaves what is installed alone.
"use strict";
const fs = require("fs");
const path = require("path");
const { signer, verify } = require("./feed-sign");

const SOURCE = "https://raw.githubusercontent.com/arpeggi5150/SolPlugs/main/index.json";
const DOWNLOAD = /^https:\/\/github\.com\/((?:arpeggi5150|ZeeCreations)\/[\w.-]+-Releases)\/releases\/download\/([\w.-]+)\/([\w.-]+)$/;
const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const MAX_BYTES = 5 * 1024 * 1024;

/** Is version a older than b (both x.y.z)? Pure. */
function older(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

/** The parsed list, or an Error saying what is wrong. previous: the list signed last (or null). Pure. */
function checkIndex(buf, previous) {
  if (buf.length > MAX_BYTES) throw new Error(`the list is ${buf.length} bytes, more than ${MAX_BYTES}`);
  let doc;
  try { doc = JSON.parse(buf.toString("utf8")); } catch { throw new Error("the list is not JSON"); }
  if (!doc || doc.format !== "solplugs-index" || doc.format_version !== 1) throw new Error("not a solplugs-index, format 1");
  if (!Array.isArray(doc.packages) || !doc.packages.length) throw new Error("the list has no packages");
  const seen = new Set();
  for (const p of doc.packages) {
    if (!p || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(p.id))) throw new Error(`bad package id: ${p?.id}`);
    if (seen.has(p.id)) throw new Error(`${p.id} is in the list twice`);
    seen.add(p.id);
    if (!VERSION.test(String(p.version))) throw new Error(`${p.id}: bad version ${p.version}`);
    const was = previous?.packages?.find((q) => q.id === p.id);
    if (was && older(p.version, was.version)) throw new Error(`${p.id}: ${p.version} is older than ${was.version}, which is already signed`);
    if (!Array.isArray(p.downloads) || !p.downloads.length) throw new Error(`${p.id}: no downloads`);
    for (const d of p.downloads) {
      if (!d || !DOWNLOAD.test(String(d.url))) throw new Error(`${p.id}: ${d?.url} is not a file of one of our public releases`);
      if (!/^[0-9a-f]{64}$/.test(String(d.sha256)) || !Number.isSafeInteger(d.size) || d.size <= 0) throw new Error(`${p.id}: no size or SHA-256 for ${d.url}`);
    }
  }
  return doc;
}

/** Every download is what GitHub holds. release(repo, tag) → that public release (GitHub API shape). */
async function checkDownloads(doc, release) {
  const got = new Map();
  for (const p of doc.packages) for (const d of p.downloads) {
    const [, repo, tag, name] = DOWNLOAD.exec(d.url);
    const key = `${repo} ${tag}`;
    if (!got.has(key)) got.set(key, await release(repo, tag));
    const r = got.get(key);
    if (!r || r.draft) throw new Error(`${p.id}: ${repo} has no public release ${tag}`);
    const a = (r.assets || []).find((x) => x.name === name);
    if (!a || a.state !== "uploaded") throw new Error(`${p.id}: ${name} is not in ${repo} ${tag}`);
    if (a.size !== d.size || a.digest !== `sha256:${d.sha256}`) throw new Error(`${p.id}: ${name} is not the file the list describes`);
  }
}

async function get(url, headers = {}) {
  let last;
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, 3000 * i));
    try {
      const res = await fetch(url, { headers: { "user-agent": "shared-workflows", ...headers }, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      last = new Error(`${url}: HTTP ${res.status}`);
      if (res.status === 404) break;
    } catch (e) { last = new Error(`${url}: ${e.message}`); }
  }
  throw last;
}

async function main() {
  const dir = path.join(process.env.OUT_DIR || "out", "solplugs");
  const file = path.join(dir, "index.json"), sigFile = `${file}.sig`;
  const { publicKey, sign } = signer(process.env.UPDATE_SIGNING_KEY);
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const buf = await get(process.env.SOURCE || SOURCE);
  const doc = checkIndex(buf, before && JSON.parse(before.toString("utf8")));
  await checkDownloads(doc, async (repo, tag) => JSON.parse((await get(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
    { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) })).toString("utf8")));
  const sig = sign(buf);
  if (!verify(buf, sig, publicKey)) throw new Error("the new signature does not verify");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, buf);
  fs.writeFileSync(sigFile, sig);
  console.log(`Signed ${doc.packages.map((p) => `${p.id} ${p.version}`).join(", ")} (${before && before.equals(buf) ? "unchanged" : "changed"}). Public key: ${publicKey}`);
}

module.exports = { checkIndex, checkDownloads, older };
if (require.main === module) main().catch((e) => { console.log(`::error title=Plugin list not signed::${e.message}`); process.exit(1); });
