#!/usr/bin/env node
// Public registry (org-secrets + public-registry brief, Zee Dec 12 2026, step 4).
// Builds ONE public, no-auth file that Software Manager reads instead of the private Vault + one GitHub API call per
// app: every app in AI-Vault programs/software-registry.json, its manifest (public fields only) and its newest public
// release with direct download links. Published by .github/workflows/public-registry.yml to this (public) repo's
// `registry` branch, served at
//   https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/public-registry.json
// Icons go beside it as icons/<id>.<ext>.
//
// Only apps whose builds are already public (the manifest names a public_repo) are published in full. Any other app is
// listed as { id, public: false, manifest_path, vault_path } so the count stays whole and Software Manager reads that one app the signed way.
// Nothing from a manifest is published unless its field is in PUBLIC_FIELDS (no vault paths, private repo names,
// notes or version sources).
//
// Env: VAULT_DIR (default "vault"), GITHUB_TOKEN (reads the -Releases repos: 1,000+ calls an hour instead of 60),
//      OUT_DIR (default "public-registry-out"), REPO (default ZeeCreations/shared-workflows, for icon URLs),
//      BRANCH (default "registry").
const fs = require("fs");
const path = require("path");

const SCHEMA = "zee-public-registry/1";
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const PUBLIC_FIELDS = ["id", "name", "kind", "version", "description", "genre", "tags", "platforms", "status", "protocol", "public_repo",
  "install", "launch", "entry", "exe", "update", "requires", "release", "data_dirs", "downloads", "checksums", "aliases", "theme", "exception", "web"];
const SKIP_ASSET = /^f-[0-9a-f]{64}$/; // delta blobs: named in the update feed, fetched by URL (download_base + name)

/** A manifest cut down to its public fields. Pure. */
function publicManifest(m) {
  const out = {};
  for (const k of PUBLIC_FIELDS) if (m[k] !== undefined) out[k] = m[k];
  return out;
}

/** The newest non-draft, non-prerelease release (tag prefix honoured), cut to what an installer/updater needs. Pure. */
function newestPublicRelease(list, repo, tagPrefix = "") {
  const ok = (Array.isArray(list) ? list : []).filter((r) => r && !r.draft && !r.prerelease && (!tagPrefix || String(r.tag_name || "").startsWith(tagPrefix)));
  if (!ok.length) return null;
  const num = (t) => String(t || "").replace(/^.*?v(?=\d)/, "").split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const cmp = (a, b) => { const x = num(a.tag_name), y = num(b.tag_name); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] ?? 0) - (x[i] ?? 0); if (d) return d; } return String(b.published_at || "").localeCompare(String(a.published_at || "")); };
  const r = ok.sort(cmp)[0];
  const tag = String(r.tag_name);
  return {
    repo, tag_name: tag, published_at: r.published_at || r.created_at || null,
    html_url: r.html_url || `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    download_base: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/`,
    assets: (r.assets || []).filter((a) => a && a.name && !SKIP_ASSET.test(a.name)).map((a) => ({
      name: a.name, size: a.size ?? null, digest: a.digest || null,
      browser_download_url: a.browser_download_url || `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(a.name)}`,
    })),
    blob_count: (r.assets || []).filter((a) => a && SKIP_ASSET.test(a.name || "")).length,
  };
}

/**
 * Build the registry. deps: { registry (parsed software-registry.json), readManifest(path) → object | throws,
 * releases(repo) → GitHub's release list (array) | null when the repo has none, iconUrl(id, manifest) → url | null, now }.
 * → { doc, problems: [words] }
 */
async function build({ registry, readManifest, releases, iconUrl = () => null, now = () => new Date() }) {
  const list = Array.isArray(registry) ? registry : Array.isArray(registry?.apps) ? registry.apps : [];
  const apps = [], problems = [];
  for (const e of list) {
    const id = String(e?.id || "");
    if (!ID_RE.test(id)) continue;
    // Where it lives in the (private) Vault: paths only, so a signed-in Software Manager can still read or fix it.
    const where = { manifest_path: String(e.manifest_path || ""), vault_path: String(e.vault_path || "") };
    let m;
    try { m = readManifest(String(e.manifest_path || "")); }
    catch (err) { problems.push(`${id}: manifest unreadable (${err.message})`); apps.push({ id, public: false, ...where, problem: "manifest unreadable" }); continue; }
    const pub = String(m?.public_repo || "").trim();
    if (!REPO_RE.test(pub)) { apps.push({ id, public: false, ...where }); continue; }
    const entry = { id, public: true, ...where, manifest: publicManifest({ ...m, id }), release: null };
    const icon = iconUrl(id, m); if (icon) entry.icon_url = icon;
    try {
      const rl = await releases(pub);
      const prefix = m.release?.tag_prefix ? String(m.release.tag_prefix) : "";
      entry.release = newestPublicRelease(rl || [], pub, prefix);
    } catch (err) { problems.push(`${id}: releases of ${pub} unreadable (${err.message})`); entry.release_error = String(err.message).slice(0, 200); }
    apps.push(entry);
  }
  const doc = { schema: SCHEMA, generated_at: now().toISOString(), protocol: String(registry?.protocol || ""), updated: String(registry?.updated || ""), count: apps.length, apps };
  return { doc, problems };
}

/** The same document minus generated_at, for "did anything change?" Pure. */
const stable = (doc) => JSON.stringify({ ...doc, generated_at: undefined });

async function main() {
  const vault = process.env.VAULT_DIR || "vault", out = process.env.OUT_DIR || "public-registry-out";
  const repo = process.env.REPO || "ZeeCreations/shared-workflows", branch = process.env.BRANCH || "registry";
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-public-registry" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const releases = async (r) => {
    const res = await fetch(`https://api.github.com/repos/${r}/releases?per_page=30`, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    return res.json();
  };
  fs.mkdirSync(path.join(out, "icons"), { recursive: true });
  const iconUrl = (id, m) => {
    const rel = String(m.icon || ""), vp = String(m.vault_path || "").replace(/^\/+|\/+$/g, "");
    if (!rel || !vp || rel.includes("..") || !/\.(png|ico|svg|jpg|jpeg|webp)$/i.test(rel)) return null;
    const src = path.join(vault, vp, rel);
    if (!fs.existsSync(src) || fs.statSync(src).size > 512 * 1024) return null;
    const name = `${id}${path.extname(rel).toLowerCase()}`;
    fs.copyFileSync(src, path.join(out, "icons", name));
    return `https://raw.githubusercontent.com/${repo}/${branch}/icons/${name}`;
  };
  const { doc, problems } = await build({ registry, readManifest: (p) => { if (!/^[\w ./-]+\.json$/.test(p) || p.includes("..")) throw new Error("bad manifest_path"); return JSON.parse(fs.readFileSync(path.join(vault, p), "utf8")); }, releases, iconUrl });
  const prev = path.join(out, "public-registry.json");
  let old = null; try { old = JSON.parse(fs.readFileSync(prev, "utf8")); } catch { /* first run */ }
  if (old && stable(old) === stable(doc)) doc.generated_at = old.generated_at; // unchanged: no new commit
  fs.writeFileSync(prev, JSON.stringify(doc, null, 1) + "\n");
  const pubN = doc.apps.filter((a) => a.public).length, relN = doc.apps.filter((a) => a.release).length;
  console.log(`public-registry.json: ${doc.count} apps, ${pubN} public, ${relN} with a release${problems.length ? `; ${problems.length} problem(s)` : ""}`);
  for (const p of problems) console.log(`::warning::${p}`);
  // A registry that lost most of its apps is never published (a half-read Vault must not empty Software Manager).
  if (!doc.count || (old?.count && doc.count < old.count * 0.8)) { console.log(`::error::Refusing to publish ${doc.count} apps (was ${old?.count ?? 0}).`); process.exit(1); }
}

module.exports = { build, publicManifest, newestPublicRelease, stable, PUBLIC_FIELDS, SCHEMA };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
