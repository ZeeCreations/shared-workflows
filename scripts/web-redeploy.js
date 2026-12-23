#!/usr/bin/env node
// Guarded web redeploy (Zee Dec 23 2026, PatchPerfect fix A): put a PUBLIC release's own web build back on the app's
// Hosting site. Needed when an older build was deployed over a newer one (PatchPerfect: the leftover v0.2.0 draft was
// published after v0.2.1 on Dec 22 and redeployed its web zip over patchperfect-zeecreations.web.app).
//
// Guards (any one failing deploys nothing):
//   1. The tag is a public (not draft, not pre-release) release in the manifest's public_repo, and no public release
//      there has a higher version: an older build is never put back on top of a newer one.
//   2. The Vault manifest is registered at that version (manifest.version), so the site matches the registry.
//   3. The release carries <App>-<v>-web.zip and web-manifest.json; the zip's SHA-256 matches web-manifest.json and
//      SHA256SUMS-web.txt, and every file in the zip matches web-manifest.json (path, size, SHA-256), with none extra.
// Then the site is deployed with the release's own Hosting headers and read back live, byte for byte (web-deploy.js).
// Already serving exactly these files: nothing is deployed. DRY_RUN=true: check everything, deploy nothing.
// Env: APP (Vault app id), TAG (e.g. v0.2.1), VAULT_DIR, FIREBASE_SERVICE_ACCOUNT, GH_TOKEN (read), DRY_RUN.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const webDeploy = require("./web-deploy");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const verOf = (tag) => { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(tag || "")); return m ? m.slice(1).map(Number) : null; };
const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

/** Guard 1 + 2. Pure. → { ok, why, version } */
function checkTag({ tag, releases, manifest }) {
  const v = verOf(tag);
  if (!v) return { ok: false, why: `tag ${tag} is not v<major>.<minor>.<patch>` };
  const pub = (releases || []).filter((r) => !r.draft && !r.prerelease && verOf(r.tag_name));
  const rel = pub.find((r) => r.tag_name === tag);
  if (!rel) return { ok: false, why: `${tag} is not a public release in ${manifest.public_repo}` };
  const newer = pub.filter((r) => cmp(verOf(r.tag_name), v) > 0).map((r) => r.tag_name);
  if (newer.length) return { ok: false, why: `${manifest.public_repo} has newer public releases (${newer.join(", ")}): redeploying ${tag} would put an older build on top` };
  const version = v.join(".");
  if (String(manifest.version || "") !== version) return { ok: false, why: `the Vault manifest is registered at ${manifest.version || "nothing"}, not ${version}` };
  return { ok: true, version, rel };
}

/** Guard 3. Pure. → { ok, why, files, headers } */
function checkWebBuild({ zipName, zipBuf, webManifest, sums }) {
  const zs = sha(zipBuf);
  if (webManifest?.zip?.name !== zipName || webManifest.zip.sha256 !== zs) return { ok: false, why: `${zipName} SHA-256 ${zs} does not match web-manifest.json (${webManifest?.zip?.name} ${webManifest?.zip?.sha256})` };
  const line = String(sums || "").split(/\r?\n/).find((l) => l.trim().endsWith(zipName));
  if (!line || line.trim().split(/\s+/)[0] !== zs) return { ok: false, why: `${zipName} is not listed with SHA-256 ${zs} in SHA256SUMS-web.txt` };
  const files = webDeploy.readZip(zipBuf);
  const want = new Map((webManifest.files || []).map((f) => [f.path, f]));
  if (files.length !== want.size) return { ok: false, why: `the zip has ${files.length} files, web-manifest.json lists ${want.size}` };
  for (const f of files) {
    const w = want.get(f.path);
    if (!w || w.size !== f.data.length || w.sha256 !== sha(f.data)) return { ok: false, why: `${f.path} does not match web-manifest.json` };
  }
  return { ok: true, files, headers: webManifest.hosting?.headers || [] };
}

async function main() {
  const id = (process.env.APP || "").trim(), tag = (process.env.TAG || "").trim(), dry = process.env.DRY_RUN === "true";
  if (!id || !tag) throw new Error("APP and TAG are required");
  const vault = path.resolve(process.env.VAULT_DIR || "vault");
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const entry = (registry.apps || []).find((e) => e.id === id);
  if (!entry) throw new Error(`${id} is not in programs/software-registry.json`);
  const manifest = JSON.parse(fs.readFileSync(path.join(vault, entry.manifest_path), "utf8"));
  const repo = String(manifest.public_repo || "");
  const gh = async (u, accept = "application/vnd.github+json") => {
    const r = await fetch(`https://api.github.com${u}`, { headers: { Accept: accept, ...(process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}), "User-Agent": "web-redeploy" } });
    if (!r.ok) throw new Error(`GET ${u}: HTTP ${r.status}`);
    return accept.includes("json") ? r.json() : Buffer.from(await r.arrayBuffer());
  };
  const releases = [];
  for (let p = 1; p <= 10; p++) { const page = await gh(`/repos/${repo}/releases?per_page=100&page=${p}`); releases.push(...page); if (page.length < 100) break; }
  const t = checkTag({ tag, releases, manifest });
  if (!t.ok) throw new Error(`guard: ${t.why}`);
  console.log(`guard: ${id} ${tag} is the newest public release in ${repo} and the registered version (${t.version})`);
  const asset = (name) => { const a = t.rel.assets.find((x) => x.name === name); if (!a) throw new Error(`guard: ${tag} has no ${name}`); return gh(`/repos/${repo}/releases/assets/${a.id}`, "application/octet-stream"); };
  const zipName = `${manifest.name}-${t.version}-web.zip`;
  const w = checkWebBuild({ zipName, zipBuf: await asset(zipName), webManifest: JSON.parse((await asset("web-manifest.json")).toString("utf8")), sums: (await asset("SHA256SUMS-web.txt")).toString("utf8") });
  if (!w.ok) throw new Error(`guard: ${w.why}`);
  console.log(`guard: ${zipName} and its ${w.files.length} files match web-manifest.json and SHA256SUMS-web.txt`);
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT) : null;
  const target = webDeploy.target(manifest, sa);
  if (!(await webDeploy.readBack({ url: target.url, files: w.files, tries: 1 })).length) { console.log(`web: ${target.url} already serves ${tag} (all ${w.files.length} files match); nothing deployed`); return; }
  if (dry) { console.log(`dry run: would deploy ${tag} to ${target.url}`); return; }
  if (!sa) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set");
  await webDeploy.deploy({ sa, ...target, files: w.files, config: webDeploy.hostingConfig(w.headers), message: `${id} ${tag} (guarded redeploy)` });
}

module.exports = { checkTag, checkWebBuild };
if (require.main === module) main().catch((e) => { console.log(`::error::${e.message}`); process.exit(1); });
