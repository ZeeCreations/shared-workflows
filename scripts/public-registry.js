#!/usr/bin/env node
// Public registry (org-secrets + public-registry brief, Zee Dec 12 2026, step 4).
// Builds ONE public, no-auth file that Software Manager reads instead of the private Vault + one GitHub API call per
// app: every app in AI-Vault programs/software-registry.json, its manifest (public fields only) and its newest public
// release with direct download links. Published by .github/workflows/public-registry.yml to this (public) repo's
// `registry` branch, served at
//   https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/public-registry.json
// Icons go beside it as icons/<id>.<ext>, each app's OWN icon (Zee Dec 20 2026), in this order:
//   1. "manifest": the file the manifest's `icon` names inside the app's Vault folder (read from git when the sparse
//      checkout left it out, e.g. games/; up to 2 MB, Software Manager's own limit);
//   2. "release":  the icon inside the app's newest public release file (.exe resources / Mac .zip .icns), read with
//      HTTP Range requests (scripts/release-icon.js), only again when the release changes (icons/sources.json);
//   3. "none":     no original icon exists (or only a generic stand-in such as Electron's default): no icon_url, and
//      icon_note says why, so Software Manager shows its letter tile and can say so.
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
const { WIN_ZIP } = require("./manifest-downloads");
const { wiringProblems } = require("./overseer-wiring");
const path = require("path");

const SCHEMA = "zee-public-registry/1";
// Registry redesign (issue #55, Zee lock Dec 22 2026, "100x rule"): this ONE file holds everything every reader needs,
// so no reader ever opens a manifest or calls the GitHub API per app. Schema stays major 1 (old readers keep working:
// every new field is additive); SCHEMA_VERSION says which fields exist. Readers refuse an unknown MAJOR.
const SCHEMA_VERSION = "1.3.0"; // 1.3: platform_releases (a platform whose newest build is in an earlier release); 1.2: manifest.overseer (scripts/overseer-wiring.js)
// Card fields baked for apps whose builds are NOT public (no description, install details or repo names).
const PRIVATE_CARD = ["name", "kind", "version", "genre", "platforms", "status"];
const crypto = require("crypto");

/** The closed genre lists (data/genres.json) → { game, app, all }. Pure. */
function genreLists(data = {}) {
  const clean = (a) => (Array.isArray(a) ? a.map((g) => String(g).trim()).filter(Boolean) : []);
  const game = clean(data.game), app = clean(data.app);
  return { game, app, all: [...new Set([...game, ...app])] };
}
function loadGenres(file = path.join(__dirname, "..", "data", "genres.json")) { return genreLists(JSON.parse(fs.readFileSync(file, "utf8"))); }
/** One manifest's genre against the closed lists → { genre, ok, problem }. Pure. */
function checkGenre(m, lists) {
  const g = typeof m?.genre === "string" ? m.genre.trim() : "";
  if (!g) return { genre: null, ok: false, problem: "no genre" };
  if (!lists.all.includes(g)) return { genre: g, ok: false, problem: `genre "${g}" is not on the closed list` };
  return { genre: g, ok: true, problem: null };
}
/** Direct download link per platform from the release (the same choice the Registrar makes). Pure. */
function downloadsOf(release, version, kind) {
  if (!release?.assets?.length) return {};
  const names = release.assets.map((a) => a.name);
  const url = (n) => release.assets.find((a) => a.name === n)?.browser_download_url || null;
  const v = String(version || "");
  const pick = (re, prefer) => { const c = names.filter((n) => re.test(n) && !/blockmap|^(windows|macos|mac|linux)-/i.test(n)); return (v && c.find((n) => n.includes(v) && (!prefer || prefer.test(n)))) || (prefer && c.find((n) => prefer.test(n))) || c[0] || null; };
  const out = {};
  const win = pick(/\.(exe|msi)$/i, /setup/i) || pick(WIN_ZIP);
  const mac = pick(/\.dmg$/i, /arm64|aarch64/i) || pick(/-mac(os)?(-arm64|-aarch64)?\.zip$/i);
  const lin = pick(/\.(AppImage|deb)$/i);
  const web = pick(/-web\.zip$/i);
  if (win) out.windows = url(win);
  if (mac) out.macos = url(mac);
  if (lin) out.linux = url(lin);
  if (web) out.web_zip = url(web);
  // A library (kind "library", e.g. PerfectCore) has no installer: its versioned package tarball is the download.
  const lib = kind === "library" ? pick(/\.tgz$/i) : null;
  if (lib) out.library = url(lib);
  return out;
}
/** Windows goes public without waiting for the Mac (README), so for a while the newest release has no file for one of the
 *  app's platforms. That platform's newest build is then in an earlier full release: → { macos: { version, download,
 *  release } }. A reader on that platform offers this one, never "no build". Empty when nothing lags. Pure. */
function platformReleases(list, repo, tagPrefix, newest, kind) {
  const out = {}; if (!newest) return out;
  const verOf = (tag) => String(tag || "").replace(/^.*?v(?=\d)/, ""), have = downloadsOf(newest, verOf(newest.tag_name), kind);
  let rest = (Array.isArray(list) ? list : []).filter((r) => r && !r.prerelease && r.tag_name !== newest.tag_name);
  for (let r; rest.length && (r = newestPublicRelease(rest, repo, tagPrefix)); rest = rest.filter((x) => x.tag_name !== r.tag_name)) {
    const v = verOf(r.tag_name), d = downloadsOf(r, v, kind);
    for (const p of ["windows", "macos"]) if (d[p] && !have[p] && !out[p]) out[p] = { version: v, download: d[p], release: r };
    if (["windows", "macos"].every((p) => have[p] || out[p])) break;
  }
  return out;
}
/** The flat, complete record every reader uses (issue #55 §1). Pure. */
function cardOf(entry, m, lists) {
  const g = checkGenre(m, lists);
  const c = { name: String(m?.name || entry.id), genre: g.genre, genre_ok: g.ok, kind: m?.kind ?? null, version: m?.version ?? null,
    platforms: Array.isArray(m?.platforms) ? m.platforms : [], status: m?.status ?? null };
  if (entry.public) {
    c.description = String(m?.description || "");
    c.downloads = downloadsOf(entry.release, String(entry.release?.tag_name || "").replace(/^.*?v(?=\d)/, ""), m?.kind);
    for (const [p, x] of Object.entries(entry.platform_releases || {})) c.downloads[p] = x.download; // its newest build there
    c.web_url = /^https:\/\//.test(String(m?.web?.url || "")) ? String(m.web.url) : null;
  }
  if (!g.ok) c.genre_problem = g.problem;
  return c;
}
/** Content fingerprint: sha256 of the document minus generated_at/fingerprint (same content → same fingerprint). Pure. */
function fingerprintOf(doc) {
  const body = JSON.stringify({ ...doc, generated_at: undefined, fingerprint: undefined });
  return crypto.createHash("sha256").update(body).digest("hex");
}
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const PUBLIC_FIELDS = ["id", "name", "kind", "version", "description", "genre", "tags", "platforms", "status", "protocol", "public_repo",
  "install", "launch", "entry", "exe", "update", "requires", "release", "data_dirs", "downloads", "checksums", "aliases", "theme", "exception", "registered", "overseer"];
const SKIP_ASSET = /^f-[0-9a-f]{64}$/; // delta blobs: named in the update feed, fetched by URL (download_base + name)

/** A manifest cut down to its public fields. Pure. */
function publicManifest(m) {
  const out = {};
  for (const k of PUBLIC_FIELDS) if (m[k] !== undefined) out[k] = m[k];
  return out;
}

/** The newest non-draft, non-prerelease release (tag prefix honoured), cut to what an installer/updater needs. Pure.
 *  opts.tests (Zee, Dec 24 2026: Software Manager shows pre-releases, marked "test"): when an app has no full release,
 *  its newest pre-release is given instead, with prerelease: true so Software Manager can mark it. A full release always wins. */
function newestPublicRelease(list, repo, tagPrefix = "", opts = {}) {
  const usable = (Array.isArray(list) ? list : []).filter((r) => r && !r.draft && (!tagPrefix || String(r.tag_name || "").startsWith(tagPrefix)));
  let ok = usable.filter((r) => !r.prerelease);
  if (!ok.length && opts.tests) ok = usable.filter((r) => r.prerelease);
  if (!ok.length) return null;
  const num = (t) => String(t || "").replace(/^.*?v(?=\d)/, "").split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const cmp = (a, b) => { const x = num(a.tag_name), y = num(b.tag_name); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] ?? 0) - (x[i] ?? 0); if (d) return d; } return String(b.published_at || "").localeCompare(String(a.published_at || "")); };
  const r = ok.sort(cmp)[0];
  const tag = String(r.tag_name);
  return {
    repo, tag_name: tag, published_at: r.published_at || r.created_at || null, ...(r.prerelease ? { prerelease: true } : {}),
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
 * releases(repo) → GitHub's release list (array) | null when the repo has none, iconUrl(id, manifest, release) → url | { url, source } | { note } (async ok), now }.
 * → { doc, problems: [words] }
 */
async function build({ registry, readManifest, releases, iconUrl = () => null, now = () => new Date(), genres = { game: [], app: [] } }) {
  const lists = genreLists(genres);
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
    if (!REPO_RE.test(pub)) {
      const card = cardOf({ id, public: false }, m, lists);
      for (const k of Object.keys(card)) if (!PRIVATE_CARD.includes(k) && !k.startsWith("genre")) delete card[k];
      apps.push({ id, public: false, ...where, ...card });
      continue;
    }
    const entry = { id, public: true, ...where, manifest: publicManifest({ ...m, id }), release: null };
    const wiring = m.overseer === undefined ? [] : wiringProblems(m.overseer);
    if (wiring.length) { delete entry.manifest.overseer; entry.wiring_problem = wiring[0]; problems.push(`${id}: its overseer wiring is left out: ${wiring.join("; ")}`); }
    try {
      const rl = await releases(pub);
      const prefix = m.release?.tag_prefix ? String(m.release.tag_prefix) : "";
      entry.release = newestPublicRelease(rl || [], pub, prefix, { tests: true }); // pre-release (marked) only when no full release
      const plats = (Array.isArray(m.platforms) ? m.platforms : []).map((p) => (/^mac/i.test(p) ? "macos" : String(p).toLowerCase()));
      const late = Object.fromEntries(Object.entries(platformReleases(rl || [], pub, prefix, entry.release, m.kind)).filter(([p]) => plats.includes(p)));
      if (Object.keys(late).length) entry.platform_releases = late;
    } catch (err) { problems.push(`${id}: releases of ${pub} unreadable (${err.message})`); entry.release_error = String(err.message).slice(0, 200); }
    // The app's own icon: the manifest's file, else the one inside its public release (see the top of this file).
    let icon = null;
    try { icon = await iconUrl(id, m, entry.release); } catch (err) { icon = { note: `icon unreadable (${String(err.message).slice(0, 120)})` }; }
    if (typeof icon === "string") icon = { url: icon, source: "manifest" };
    if (icon?.url) { entry.icon_url = icon.url; entry.icon_source = icon.source || "manifest"; }
    else { entry.icon_source = "none"; entry.icon_note = icon?.note || "no icon in the manifest and none in a public release"; }
    Object.assign(entry, cardOf(entry, m, lists));
    apps.push(entry);
  }
  const doc = { schema: SCHEMA, schema_version: SCHEMA_VERSION, generated_at: now().toISOString(), protocol: String(registry?.protocol || ""), updated: String(registry?.updated || ""), count: apps.length,
    genres: { game: lists.game, app: lists.app }, genre_gaps: apps.filter((a) => a.genre_problem).map((a) => ({ id: a.id, problem: a.genre_problem })), apps };
  doc.fingerprint = { sha256: fingerprintOf(doc), schema: SCHEMA, schema_version: SCHEMA_VERSION };
  return { doc, problems };
}

const MAX_ICON = 2 * 1024 * 1024; // Software Manager refuses a bigger icon file (core/library.mjs)
const ICON_EXT = /\.(png|ico|svg|jpg|jpeg|webp)$/i;
/**
 * Where each app's icon comes from (deps injectable for tests). → { url(id, manifest, release) → { url, source } |
 * { note } , save(doc) }. icons/sources.json remembers which release file each "release" icon came from, so a release
 * is read again only when it changes; an icon file no app names any more is removed.
 */
function iconSource({ vault, out, repo, branch, gitShow = defaultGitShow, fromRelease = (rel) => require("./release-icon.js").iconFromRelease(rel), genericCount = () => require("./release-icon.js").GENERIC.size, log = console.log }) {
  const dir = path.join(out, "icons"), memoFile = path.join(dir, "sources.json");
  let memo = {}; try { memo = JSON.parse(fs.readFileSync(memoFile, "utf8")); } catch { /* first run */ }
  const used = new Set(["sources.json"]), next = {};
  const put = (id, ext, data) => {
    const name = `${id}${ext.toLowerCase()}`;
    for (const e of [".png", ".ico", ".svg", ".jpg", ".jpeg", ".webp"]) if (e !== ext.toLowerCase()) fs.rmSync(path.join(dir, `${id}${e}`), { force: true });
    fs.writeFileSync(path.join(dir, name), data); used.add(name);
    const v = require("crypto").createHash("sha256").update(data).digest("hex").slice(0, 12);
    return `https://raw.githubusercontent.com/${repo}/${branch}/icons/${name}?v=${v}`; // ?v= changes with the picture
  };
  const url = async (id, m, release) => {
    // 1. The manifest's own file in the Vault.
    const rel = String(m.icon || "").replace(/\\/g, "/"), vp = String(m.vault_path || "").replace(/^\/+|\/+$/g, "");
    let note = "";
    if (rel && vp && !rel.includes("..") && !/^([a-z]+:|\/)/i.test(rel) && ICON_EXT.test(rel)) {
      const src = path.join(vault, vp, rel);
      let data = null;
      if (fs.existsSync(src)) data = fs.readFileSync(src);
      else data = gitShow(vault, `${vp}/${rel}`); // outside the sparse checkout (games/): fetch just that blob
      if (data && data.length && data.length <= MAX_ICON) return { url: put(id, path.extname(rel), data), source: "manifest" };
      note = data ? `the manifest's icon (${rel}) is over 2 MB` : `the manifest names ${rel}, which is not in the Vault folder ${vp}/`;
    }
    // 2. The icon inside its newest public release (read again only when that release changes).
    if (release?.tag_name) {
      const key = `${release.repo || ""}@${release.tag_name}#${genericCount()}`;
      const was = memo[id];
      if (was?.key === key && (was.file ? fs.existsSync(path.join(dir, was.file)) : true)) {
        next[id] = was;
        if (was.file) { used.add(was.file); return { url: `https://raw.githubusercontent.com/${repo}/${branch}/icons/${was.file}?v=${was.v}`, source: "release" }; }
        return { note: [note, was.note].filter(Boolean).join("; ") };
      }
      const r = await fromRelease(release);
      if (r?.data && r.data.length <= MAX_ICON) {
        const u = put(id, r.ext, r.data), file = `${id}${r.ext}`;
        next[id] = { key, file, v: new URL(u).searchParams.get("v"), from: r.asset };
        log(`icon ${id}: from ${release.tag_name} ${r.asset} (${r.w || "?"} px)`);
        return { url: u, source: "release" };
      }
      const why = r?.generic ? `its release ${release.tag_name} carries only ${r.generic} (${r.asset}), not an icon of its own` : `no icon inside its release ${release.tag_name}`;
      next[id] = { key, note: why };
      return { note: [note, why].filter(Boolean).join("; ") };
    }
    return { note: note ? `${note}; no public release to read one from` : "no icon in the manifest and no public release to read one from" };
  };
  const save = (doc) => {
    const keep = new Set(doc.apps.filter((a) => a.icon_url).map((a) => path.basename(new URL(a.icon_url).pathname)));
    for (const f of fs.readdirSync(dir)) if (!used.has(f) && !keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
    fs.writeFileSync(memoFile, JSON.stringify(next, null, 1) + "\n");
  };
  return { url, save };
}
function defaultGitShow(vault, p) {
  try { return require("child_process").execFileSync("git", ["-C", vault, "cat-file", "blob", `HEAD:${p}`], { maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
}

/** The same document minus generated_at, for "did anything change?" Pure. */
const stable = (doc) => JSON.stringify({ ...doc, generated_at: undefined, fingerprint: doc.fingerprint ? { ...doc.fingerprint, generated_at: undefined } : undefined });
/** The tiny no-change file beside the registry (public-registry.fp.json): a reader that only wants "changed?" reads
 *  this (well under 1 KB) instead of the catalog. Pure. */
const fpFile = (doc) => ({ schema: doc.schema, schema_version: doc.schema_version, sha256: doc.fingerprint?.sha256, generated_at: doc.generated_at, count: doc.count });

async function main() {
  const vault = process.env.VAULT_DIR || "vault", out = process.env.OUT_DIR || "public-registry-out";
  const repo = process.env.REPO || "ZeeCreations/shared-workflows", branch = process.env.BRANCH || "registry";
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-public-registry" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const releases = async (r) => {
    const res = await fetch(`https://api.github.com/repos/${r}/releases?per_page=100`, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    return res.json();
  };
  fs.mkdirSync(path.join(out, "icons"), { recursive: true });
  const icons = iconSource({ vault, out, repo, branch });
  const { doc, problems } = await build({ registry, readManifest: (p) => { if (!/^[\w ./-]+\.json$/.test(p) || p.includes("..")) throw new Error("bad manifest_path"); return JSON.parse(fs.readFileSync(path.join(vault, p), "utf8")); }, releases, iconUrl: icons.url, genres: JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "genres.json"), "utf8")) });
  const prev = path.join(out, "public-registry.json");
  let old = null; try { old = JSON.parse(fs.readFileSync(prev, "utf8")); } catch { /* first run */ }
  if (old && stable(old) === stable(doc)) doc.generated_at = old.generated_at; // unchanged: no new commit
  doc.fingerprint.generated_at = doc.generated_at;
  // Compact (no indent): the file is read by programs, and at 9,000 apps every byte is paid 9,000 times.
  fs.writeFileSync(prev, JSON.stringify(doc) + "\n");
  fs.writeFileSync(path.join(out, "public-registry.fp.json"), JSON.stringify(fpFile(doc)) + "\n");
  icons.save(doc);
  const pubN = doc.apps.filter((a) => a.public).length, relN = doc.apps.filter((a) => a.release).length;
  console.log(`public-registry.json: ${doc.count} apps, ${pubN} public, ${relN} with a release${problems.length ? `; ${problems.length} problem(s)` : ""}`);
  for (const p of problems) console.log(`::warning::${p}`);
  // Issue #55: every app's genre is baked here and checked against the closed lists (data/genres.json).
  console.log(`genres: ${doc.count - doc.genre_gaps.length} of ${doc.count} on the closed list`);
  for (const g of doc.genre_gaps) console.log(`::warning::genre: ${g.id}: ${g.problem}`);
  // A registry that lost most of its apps is never published (a half-read Vault must not empty Software Manager).
  if (!doc.count || (old?.count && doc.count < old.count * 0.8)) { console.log(`::error::Refusing to publish ${doc.count} apps (was ${old?.count ?? 0}).`); process.exit(1); }
}

module.exports = { build, publicManifest, newestPublicRelease, stable, iconSource, PUBLIC_FIELDS, SCHEMA, SCHEMA_VERSION, genreLists, loadGenres, checkGenre, downloadsOf, platformReleases, cardOf, fingerprintOf, fpFile };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
