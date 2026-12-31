#!/usr/bin/env node
// Central registrar (org-secrets + public-registry brief, Zee Dec 12-13 2026, option B "free central registrar").
//
// ZeeCreations is on GitHub Free, where organization secrets never reach private repos. So app repos hold NO Vault or
// Notion token: this one job, in this PUBLIC repo (which does receive the org secrets), registers every new public
// release itself:
//   1. For every app in AI-Vault programs/software-registry.json whose manifest names a public -Releases repo, read
//      that repo's newest public release (public data, no app token).
//   2. Newer than the manifest → run the SAME register.js the per-app jobs ran (manifest + downloads + checksums,
//      Notion Projects row, Notion Apps row, registry sync), once per platform the release has an installer for.
//   3. Read it back with the SAME gate.js (manifest version + links, registry entry, Projects row, Apps row). A
//      registration that does not read back is a failure.
// register.js / gate.js read the app's package.json + host.config.json from their working folder; the registrar
// writes those two small files from the manifest + release for each app (nothing is read from the private app repo).
//
// Exit 1 when any registration or read-back failed (the workflow then opens/updates the "Registrar failed" issue).
// Writes REPORT (default registrar-report.json): { at, checked, registered: [...], skipped: [...], failed: [...] }.
//
// Env: VAULT_DIR (default "vault"), NOTION_TOKEN (required unless DRY_RUN), GITHUB_TOKEN (release reads),
//      DRY_RUN ("true": decide and print, write nothing), ONLY (one app id), REPORT,
//      AUDIT ("true", registration audit, Zee Dec 21 2026 permanent rule): every app whose newest public release is
//      already registered is READ BACK as well (any age). A missing or stale registration is backfilled (register.js
//      with NO_CREATE: never a new Notion row) and read back again. Every app lands in report.audit.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { newestPublicRelease } = require("./public-registry");
const { WIN_ZIP, assetList, downloadKey } = require("./manifest-downloads");
const { runnerScope, registrationEvent, failureEvent, failureTold, boardGate, readBoardRecord, writeBoardRecord, boardOwed, embeddedReadBack } = require("./registrar-gates");
const { libraryGate } = require("./library-gate");
const { boardPush } = require("./merge-bot");

const RECENT_MS = 6 * 3600000;
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** "1.2.3" from "v1.2.3" (only plain v-tags: register.js and gate.js build download links as /download/v<version>/). */
function tagVersionPlain(tag) {
  const m = /^v(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(String(tag || ""));
  return m ? m[1] : "";
}
/** Vault-versioned app with a prefixed tag (Dec 21 2026 audit: song-sense-v1.0.1, tab-garden-v1.0.0, utility-suite-v0.1.1,
 *  money-grows-v0.1.1, homebrew-catalog-v1.4.2): the Vault manifest owns the version (nothing bumps it ahead of the
 *  build), only the tag carries a name. → { prefix: "song-sense-v", version: "1.0.1" } or null. Pure. */
function tagVersionPrefixed(tag) {
  const m = /^([A-Za-z0-9][A-Za-z0-9_.]*(?:-[A-Za-z0-9_.]+)*-v)(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(String(tag || ""));
  return m ? { prefix: m[1], version: m[2] } : null;
}
/** a > b → 1, a < b → -1, equal 0 (numeric parts; a pre-release sorts below its release). Pure. */
function compareVersions(a, b) {
  const split = (v) => { const [core, pre = ""] = String(v || "").replace(/^v/, "").split(/-(.*)/s); return { n: core.split(".").map((x) => Number(x) || 0), pre }; };
  const x = split(a), y = split(b);
  for (let i = 0; i < Math.max(x.n.length, y.n.length); i++) { const d = (x.n[i] || 0) - (y.n[i] || 0); if (d) return d > 0 ? 1 : -1; }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1; if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}
/** Source-versioned app (Kami Garden, Dec 21 2026): its own repo bumps manifest.version at merge time and tags its
 *  public builds <prefix><version> (kami-garden-v1.2.3554). The plain "v" prefix is not one. → prefix or "". Pure. */
function sourcePrefix(manifest) {
  const p = String(manifest?.release?.tag_prefix || "");
  return p && p !== "v" && /^[A-Za-z0-9_.-]+$/.test(p) ? p : "";
}
/** The installers of a release, by platform, as register.js patterns ({version} in place of the version). Pure.
 *  zips: also count <App>-<version>-windows.zip / -win[-x64].zip / -mac[-arm64].zip when there is no .exe / .dmg (portable builds).
 *  → [{ platform, asset_name, extra_assets }] (windows first, then macos). */
function installersOf(assets, version, { zips = false, library = false } = {}) {
  // <platform>-<file> assets (windows-CharacterBuilder.exe) are single files of a delta update, never the download:
  // the audit backfill once pointed the Character Builder's Apps row at one (Dec 21 2026).
  const all = (assets || []).map((a) => a && a.name).filter((n) => n && !/^(windows|macos|mac|linux)-/i.test(n));
  // Releases that keep every older installer (Web AI Hub's v0.6.0 also holds 0.1.0 … 0.7.0) must name this version's
  // file, never the first one listed: prefer names that carry the version, and only fall back when none do.
  const withVersion = all.filter((n) => n.includes(version));
  const names = withVersion.some((n) => /\.(exe|msi|dmg)$/i.test(n)) ? withVersion : all;
  const pat = (n) => n.split(version).join("{version}");
  const out = [];
  // A library (manifest kind "library", e.g. PerfectCore) has no installer: its download is the versioned package
  // tarball, registered once as platform "library" (no Windows/Mac row columns; manifest downloads.library).
  if (library) {
    const tgz = withVersion.find((n) => /\.tgz$/i.test(n));
    if (tgz) out.push({ platform: "library", asset_name: pat(tgz), extra_assets: "" });
    return out;
  }
  const exes = names.filter((n) => /\.exe$/i.test(n) && !/blockmap/i.test(n));
  const win = exes.find((n) => /setup/i.test(n)) || exes[0] || names.find((n) => /\.msi$/i.test(n)) || (zips && names.find((n) => WIN_ZIP.test(n)));
  if (win) out.push({ platform: "windows", asset_name: pat(win), extra_assets: "" });
  const dmgs = names.filter((n) => /\.dmg$/i.test(n));
  const mac = dmgs.find((n) => /arm64|aarch64/i.test(n)) || dmgs.find((n) => !/x64|intel/i.test(n)) || dmgs[0];
  if (mac) out.push({ platform: "macos", asset_name: pat(mac), extra_assets: dmgs.filter((n) => n !== mac).map(pat).join(",") });
  else if (zips) { const mz = names.find((n) => /-mac(os)?(-arm64|-aarch64)?\.zip$/i.test(n)); if (mz) out.push({ platform: "macos", asset_name: pat(mz), extra_assets: "" }); }
  return out;
}
/** The installers of a release whose link the manifest does not have yet: a Mac build that joined the release after
 *  Windows was registered (KiD.17, Dec 24 2026). Nothing for a manifest that keeps no links. Pure. → file names */
function unlinked(manifest, release, version, installers) {
  const links = sourcePrefix(manifest) ? manifest?.registered?.downloads : manifest?.downloads;
  if (!links || typeof links !== "object") return [];
  const end = (f) => `/${release.tag_name}/${f}`;
  const byKey = new Map(); // two files of one kind (two .dmg) share one link, so either one will do
  for (const f of installers.flatMap((i) => assetList(i.asset_name, i.extra_assets, version))) { const k = downloadKey(f); if (k) byKey.set(k, [...(byKey.get(k) || []), f]); }
  return [...byKey].filter(([k, fs]) => !fs.some((f) => String(links[k] || "").endsWith(end(f)))).map(([, fs]) => fs[0]);
}
/** When a release got its newest installer. The Mac's build may join long after Windows (DiskPerfect 0.1.0, Dec 29 2026:
 *  16 h, and its Mac link never reached Notion). list: GitHub's releases. Pure. → ISO date or "" */
function installerAdded(list, tag) {
  const assets = (Array.isArray(list) ? list : []).find((r) => r?.tag_name === tag)?.assets || [];
  return assets.filter((a) => /\.(exe|dmg|zip|tgz)$/i.test(a?.name || "")).map((a) => String(a.created_at || "")).sort().pop() || "";
}
/** The later of a release's publishing and its newest installer (installer_added, set by main). Pure. → ms */
const freshAt = (release) => Math.max(...[release.published_at, release.installer_added].map((t) => Date.parse(t || "")).filter(Number.isFinite));
/** What to do with one app. Pure. → { action: "register"|"verify"|"current"|"skip", why, version, tag, installers,
 *  source_versioned }. entry: its software-registry.json entry (holds registered { version, tag } for source-versioned
 *  apps). */
function decide(manifest, release, now = Date.now(), entry = null) {
  const pub = String(manifest?.public_repo || "").trim();
  if (!REPO_RE.test(pub)) return { action: "skip", why: "no public -Releases repo" };
  if (!release) return { action: "current", why: "no public release yet" };
  const sp = sourcePrefix(manifest), tagName = String(release.tag_name || "");
  if (sp && tagName.startsWith(sp)) {
    // Source-versioned: manifest.version runs ahead of the builds (merge train), so it says nothing about what is
    // registered. The registration record does (registry entry, else the manifest's own copy).
    const version = tagVersionPlain(`v${tagName.slice(sp.length)}`);
    if (!version) return { action: "skip", why: `release ${tagName} has no version after ${sp}`, tag: tagName };
    const rv = String(entry?.registered?.version || manifest?.registered?.version || "");
    const installers = installersOf(release.assets, version, { zips: true, library: manifest.kind === "library" });
    const base = { version, tag: tagName, installers, source_versioned: true };
    if (rv && compareVersions(version, rv) < 0) return { action: "current", why: `registered ${rv} > release ${version}` };
    if (rv && compareVersions(version, rv) === 0) {
      const age = now - freshAt(release);
      if (age >= 0 && age < RECENT_MS && installers.length) return { action: "verify", why: `release ${version} is under ${RECENT_MS / 3600000} h old: read back each platform`, ...base };
      const late = unlinked(manifest, release, version, installers);
      if (late.length) return { action: "verify", why: `release ${version} has ${late.join(", ")}, which the manifest does not link yet`, ...base };
      return { action: "current", why: `registered ${rv} = release ${version}` };
    }
    if (!installers.length) return { action: "skip", why: `release ${tagName} has no installer (.exe / .dmg / -windows.zip / -mac.zip, or a library's <name>-<version>.tgz)`, tag: tagName };
    return { action: "register", why: `release ${version} > registered ${rv || "none"} (source at ${manifest.version || "?"})`, ...base };
  }
  // Vault-versioned: a plain v<version> tag, or a prefixed one (<name>-v<version>). Both take the normal path (manifest
  // version, downloads, checksums rewritten); a prefixed tag only changes the links (register.js / gate.js TAG).
  const pre = tagVersionPlain(release.tag_name) ? null : tagVersionPrefixed(release.tag_name);
  const version = tagVersionPlain(release.tag_name) || (pre ? pre.version : "");
  const mv = String(manifest.version || "");
  if (!version) return { action: "skip", why: `release ${release.tag_name} has no v<version> or <name>-v<version> tag`, tag: release.tag_name };
  const tagged = pre ? { prefixed: true } : {};
  if (mv && compareVersions(version, mv) < 0) return { action: "current", why: `manifest ${mv} > release ${version} (release still building)` };
  if (mv && compareVersions(version, mv) === 0) {
    // Same version: registered already. A release only hours old may still be getting its other platform's installer
    // (Web AI Hub publishes Windows and Mac from two workflows): each platform is read back, and one that does not read
    // back is registered then. Older releases are left to the daily drift audit (no Notion calls every 5 minutes).
    const age = now - freshAt(release);
    const installers = installersOf(release.assets, version, { zips: true, library: manifest.kind === "library" });
    if (age >= 0 && age < RECENT_MS && installers.length) return { action: "verify", why: `release ${version} is under ${RECENT_MS / 3600000} h old: read back each platform`, version, tag: release.tag_name, installers, ...tagged };
    const late = unlinked(manifest, release, version, installers);
    if (late.length) return { action: "verify", why: `release ${version} has ${late.join(", ")}, which the manifest does not link yet`, version, tag: release.tag_name, installers, ...tagged };
    return { action: "current", why: `manifest ${mv} = release ${version}` };
  }
  const installers = installersOf(release.assets, version, { zips: true, library: manifest.kind === "library" });
  if (!installers.length) return { action: "skip", why: `release ${release.tag_name} has no installer (.exe / .dmg / -windows.zip / -mac.zip, or a library's <name>-<version>.tgz)`, tag: release.tag_name };
  return { action: "register", why: `release ${version} > manifest ${mv || "none"}`, version, tag: release.tag_name, installers, ...tagged };
}

/** A pushed release (app + tag) that this run could not register must say so. Without this, a push whose release was
 *  skipped, not public yet, or whose app is not in the registry was acknowledged as "already-registered" (Dec 22 2026).
 *  seen: { checked, skipped: why | "", tags: [public release tags] | null }. → the reason, or "" when all is well. Pure. */
function pushedProblem({ app, tag, checked, skipped = "", tags = null, repo = "" }) {
  if (!checked) return `${app} is not in the App Library registry with a public -Releases repo, so there is nothing to register it to`;
  if (tags && !tags.includes(tag)) return `release ${tag} is not public in ${repo || "the app's -Releases repo"}`;
  return skipped;
}

/** The live web address a release proves, or "". The central publisher deploys a staged web zip and reads every file
 *  back live BEFORE it publishes the release, so a public release that carries <App>-<version>-web.zip means the web
 *  face at the manifest's web.url is live with this version. Pure. */
function webLiveOf(manifest, assets, version) {
  const url = String(manifest?.web?.url || "");
  if (!/^https:\/\//.test(url)) return "";
  const zip = (assets || []).map((a) => a && a.name).find((n) => typeof n === "string" && n.endsWith(`-${version}-web.zip`));
  return zip ? url : "";
}

/** The board address merge-bot pushes to (merge-bot/config.json board.target). */
function boardTarget() {
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "merge-bot", "config.json"), "utf8"))?.board?.target || ""); } catch { return ""; }
}
function run(script, cwd, env) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script)], { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: 15 * 60000 });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  for (const line of out.split(/\r?\n/)) if (line) console.log(`    ${line}`);
  return { ok: r.status === 0, out };
}

/** Every release that could not be registered goes on its program's Master Board card, once per version and cause. */
async function tellStuck(failed, { registry, vault, outDir }) {
  for (const f of failed) {
    let m = {}; try { m = JSON.parse(fs.readFileSync(path.join(vault, String((registry.apps || []).find((x) => x.id === f.id)?.manifest_path || "")), "utf8")); } catch { /* its id will do */ }
    const ev = failureEvent(f, { name: m.name, repo: m.public_repo, runId: process.env.GITHUB_RUN_ID || "local" }), key = `${f.id}--failed`;
    const own = readBoardRecord(outDir, f.id);
    if (!ev || (own?.ok === false && failureTold(readBoardRecord(outDir, key), ev))) continue;
    const b = await boardGate(ev, { url: process.env.MASTER_BOARD_URL || boardTarget(), token: process.env.MASTER_BOARD_TOKEN, push: boardPush });
    console.log(`  Master Board, ${f.id} is stuck: ${b.ok ? "ok" : "FAIL"}: ${b.why}`);
    writeBoardRecord(outDir, key, { version: f.version || "", ok: b.ok, why: ev.data.waiting_on, status: ev.data.status_line, at: ev.occurred_at, run: process.env.GITHUB_RUN_ID || "local" });
    // Its card says "blocked" now, so a green one is owed again as soon as it's well, also when nothing has to be registered then.
    writeBoardRecord(outDir, f.id, { ...own, version: own?.version || f.version || "", ok: false, why: "stuck: " + ev.data.waiting_on });
  }
}

async function main() {
  const vault = path.resolve(process.env.VAULT_DIR || "vault"), dry = process.env.DRY_RUN === "true", only = (process.env.ONLY || "").trim();
  if (!dry && !process.env.NOTION_TOKEN) { console.log("::error::NOTION_TOKEN is not available to this repo (set it once as a ZeeCreations org secret)."); process.exit(1); }
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-registrar" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const audit = process.env.AUDIT === "true";
  const outDir = path.resolve(process.env.OUT_DIR || "out"), scopeCache = new Map();
  // Gate 2 (Zee hard rule, Dec 24 2026): the registration is pushed to the Master Board, and only a landed push counts.
  const pushBoard = async (id, m, d) => {
    const b = await boardGate(registrationEvent({ id, name: m.name, version: d.version, tag: d.tag, repo: m.public_repo, runId: process.env.GITHUB_RUN_ID || "local", statusLine: d.statusLine, evidence: d.evidence }), { url: process.env.MASTER_BOARD_URL || boardTarget(), token: process.env.MASTER_BOARD_TOKEN, push: boardPush });
    console.log(`  Master Board: ${b.ok ? "ok" : "FAIL"}: ${b.why}`);
    writeBoardRecord(outDir, id, { version: d.version, tag: d.tag, ok: b.ok, why: b.why, at: new Date().toISOString(), run: process.env.GITHUB_RUN_ID || "local" });
    return b;
  };
  const pushedTag = only ? (process.env.EVENT_TAG || "").trim() : "";
  const pushed = { checked: 0, skipped: "", tags: null, repo: "" };
  const report = { at: new Date().toISOString(), dry, audit, checked: 0, registered: [], skipped: [], failed: [], audit_results: [] };
  for (const e of registry.apps || []) {
    const id = String(e?.id || "");
    if (!id || (only && id !== only)) continue;
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(vault, String(e.manifest_path || "")), "utf8")); } catch { continue; }
    if (!REPO_RE.test(String(m.public_repo || "")) && m.kind === "embedded-engine") {
      // Embedded engine (no -Releases repo): read back the Vault registration, then send its board card once per version.
      report.checked++;
      let vf = null;
      const vfile = String(m.version_source?.file || "");
      if (vfile) { try { vf = fs.readFileSync(path.join(vault, String(e.vault_path || m.vault_path || ""), vfile), "utf8"); } catch { vf = null; } }
      const rb = embeddedReadBack(m, e, vf);
      console.log(`\n== ${id}: ${rb.ok ? "ok" : "FAIL"}: ${rb.why}`);
      if (!rb.ok) { report.failed.push({ id, version: rb.version, step: "embedded-engine read-back", error: rb.why }); if (audit) report.audit_results.push({ id, version: rb.version, result: "gap", why: rb.why }); continue; }
      if (!dry && boardOwed(readBoardRecord(outDir, id), rb.version)) {
        const manifestUrl = `https://github.com/ZeeCreations/AI-Vault/blob/main/${String(e.manifest_path || "")}`;
        const b = await pushBoard(id, m, { version: rb.version, tag: "", statusLine: `registered v${rb.version} (embedded engine, ships in ${m.hosts.join(", ")}; read back)`, evidence: [{ url: manifestUrl, label: "app-manifest.json" }] });
        if (!b.ok) { report.failed.push({ id, version: rb.version, step: `Master Board push: ${b.why}` }); console.log(`::error::${id} v${rb.version}: Master Board push: ${b.why}`); if (audit) report.audit_results.push({ id, version: rb.version, result: "gap", why: `Master Board push: ${b.why}` }); continue; }
      }
      if (audit) report.audit_results.push({ id, version: rb.version, result: "ok" });
      continue;
    }
    if (!REPO_RE.test(String(m.public_repo || ""))) continue;
    report.checked++;
    if (pushedTag) { pushed.checked++; pushed.repo = m.public_repo; }
    let rel = null;
    try {
      const res = await fetch(`https://api.github.com/repos/${m.public_repo}/releases?per_page=100`, { headers });
      if (res.status !== 404 && !res.ok) throw new Error(`GitHub ${res.status}`);
      const list = res.status === 404 ? [] : await res.json();
      if (pushedTag) pushed.tags = list.filter((r) => !r.draft).map((r) => String(r.tag_name));
      if (res.status !== 404) { rel = newestPublicRelease(list, m.public_repo, m.release?.tag_prefix ? String(m.release.tag_prefix) : ""); if (rel) rel.installer_added = installerAdded(list, rel.tag_name); }
    } catch (err) { report.failed.push({ id, step: "read releases", error: err.message }); console.log(`::error::${id}: could not read ${m.public_repo} releases (${err.message})`); continue; }
    let d = decide(m, rel, Date.now(), e);
    if (audit && d.action === "current" && rel) {
      // Audit: "current" by version is not proof. Read the newest public release back like a fresh one (any age).
      const far = decide(m, { ...rel, published_at: new Date(Date.now() - 1000).toISOString() }, Date.now(), e);
      if (far.action === "verify") d = { ...far, why: `audit: read back ${far.version}` };
      else report.audit_results.push({ id, result: "not checked", why: d.why });
    }
    if (d.action === "current") {
      // A run for one app says why it did nothing. Arcana Suite v0.1.0 (Dec 25 2026) had only a -win-x64.zip, was called
      // "current" in silence, and its registration and board card were never read back.
      if (only) console.log(`${id}: ${d.why}${rel && !installersOf(rel.assets, String(m.version || ""), { zips: true, library: m.kind === "library" }).length ? "; its release has no installer the Registrar knows, so nothing was read back" : ""}`);
      continue;
    }
    if (d.action === "skip") { if (pushedTag) pushed.skipped = d.why; if (d.tag) { report.skipped.push({ id, why: d.why }); console.log(`::warning::${id}: ${d.why}`); } if (audit) report.audit_results.push({ id, result: "gap", why: d.why }); continue; }
    console.log(`\n== ${id}: ${d.why} (${d.installers.map((i) => i.platform).join(" + ")})`);
    if (d.action === "verify" && !process.env.NOTION_TOKEN) continue;
    // Gate 1 (Zee hard rule, Dec 24 2026): the app's build repo must have an online runner in scope. Read-only, so a
    // dry run checks it too. A clean read-back (verify, nothing to do) is not a registration and is not gated.
    const scope = await runnerScope(m, { platforms: d.installers.map((i) => i.platform), cache: scopeCache });
    report.runner_scope = report.runner_scope || [];
    report.runner_scope.push({ id, repo: scope.repo, ok: scope.ok, online: scope.online ?? 0, idle: scope.idle ?? 0, why: scope.why });
    console.log(`  runner scope: ${scope.ok ? "ok" : "FAIL"}: ${scope.why}`);
    // Gate 2 (Zee, Dec 31 2026): it works with the one library. Only a new registration is stopped, never a read-back.
    const lib = libraryGate(m, d.version);
    console.log(`  one library: ${lib.ok ? (lib.said ? "ok" : "note") : "FAIL"}: ${lib.why}`);
    if (dry) { if (d.action === "register") report.registered.push({ id, version: d.version, tag: d.tag, dry: true, installers: d.installers, runner_scope: scope.ok, one_library: lib.ok }); continue; }
    // The two files register.js / gate.js read from "the app repo", written from the manifest + release.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `reg-${id}-`));
    const vp = String(e.vault_path || m.vault_path || `programs/${id}/`);
    fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: id, productName: m.name || id, version: d.version, description: String(m.description || "").slice(0, 500) }));
    fs.writeFileSync(path.join(work, "host.config.json"), JSON.stringify({ appName: m.name || id, releasesRepo: m.public_repo, privateRepo: m.private_repo || "", vaultPath: vp }));
    let ok = true, step = "";
    let todo = d.installers;
    // Source-versioned apps: links use the release's own tag, and register/gate keep the app's manifest as its repo wrote it.
    // Prefixed Vault-versioned tags (song-sense-v1.0.1): the normal path, links with the release's own tag.
    // The web face (Web Version Standard): register.js sets the Apps row's Web App + link and the manifest's web
    // status; gate.js reads them back.
    const webUrl = webLiveOf(m, rel.assets, d.version);
    const tagEnv = { ...(webUrl ? { WEB_URL: webUrl } : {}), ...(d.source_versioned ? { TAG: d.tag, SOURCE_VERSIONED: "true" } : d.prefixed ? { TAG: d.tag } : {}), ...(audit ? { NO_CREATE: "true" } : {}) };
    if (d.action === "verify") {
      todo = d.installers.filter((i) => { console.log(`  read back ${i.platform}`); return !run("gate.js", work, { APP_SLUG: id, PLATFORM: i.platform, ASSET_NAME: i.asset_name, EXTRA_ASSETS: i.extra_assets, VAULT_DIR: vault, ...tagEnv }).ok; });
      if (!todo.length && boardOwed(readBoardRecord(outDir, id), d.version, { audit: audit && !only })) {
        const b = await pushBoard(id, m, d);
        if (!b.ok) {
          fs.rmSync(work, { recursive: true, force: true });
          report.failed.push({ id, version: d.version, step: `Master Board push: ${b.why}` }); console.log(`::error::${id} v${d.version}: Master Board push: ${b.why}`);
          if (audit) report.audit_results.push({ id, version: d.version, result: "gap", why: `Master Board push: ${b.why}` });
          continue;
        }
      }
      if (!todo.length) { fs.rmSync(work, { recursive: true, force: true }); if (audit) report.audit_results.push({ id, version: d.version, result: "ok" }); continue; }
      console.log(`  ${todo.map((i) => i.platform).join(" + ")} did not read back: registering ${todo.length === 1 ? "it" : "them"}`);
    }
    if (!scope.ok) {
      fs.rmSync(work, { recursive: true, force: true });
      report.failed.push({ id, version: d.version, step: "runner scope", error: scope.why }); console.log(`::error::${id} v${d.version}: runner scope: ${scope.why}`);
      if (audit) report.audit_results.push({ id, version: d.version, result: "gap", why: `runner scope: ${scope.why}` });
      continue;
    }
    if (!lib.ok && d.action === "register") {
      fs.rmSync(work, { recursive: true, force: true });
      report.failed.push({ id, version: d.version, step: "one library", error: lib.why }); console.log(`::error::${id} v${d.version}: one library: ${lib.why}`);
      if (audit) report.audit_results.push({ id, version: d.version, result: "gap", why: `one library: ${lib.why}` });
      continue;
    }
    for (const i of todo) {
      const env = { APP_SLUG: id, PLATFORM: i.platform, ASSET_NAME: i.asset_name, EXTRA_ASSETS: i.extra_assets, VAULT_DIR: vault, DRY_RUN: "false", GITHUB_ENV: "", ...tagEnv };
      console.log(`  register ${i.platform} (${i.asset_name})`);
      if (!run("register.js", work, env).ok) { ok = false; step = `register ${i.platform}`; break; }
    }
    // Read-back (Z, Dec 13: "registration read-back verified"): every platform must pass the gate.
    if (ok) for (const i of todo) {
      console.log(`  read back ${i.platform}`);
      if (!run("gate.js", work, { APP_SLUG: id, PLATFORM: i.platform, ASSET_NAME: i.asset_name, EXTRA_ASSETS: i.extra_assets, VAULT_DIR: vault, ...tagEnv }).ok) { ok = false; step = `read-back ${i.platform}`; break; }
    }
    fs.rmSync(work, { recursive: true, force: true });
    if (ok) { const b = await pushBoard(id, m, d); if (!b.ok) { ok = false; step = `Master Board push: ${b.why}`; } }
    if (ok) report.registered.push({ id, version: d.version, tag: d.tag, platforms: todo.map((i) => i.platform) });
    else { report.failed.push({ id, version: d.version, step }); console.log(`::error::${id} v${d.version}: ${step} failed`); }
    if (audit) report.audit_results.push({ id, version: d.version, result: ok ? (d.action === "verify" ? "fixed (backfilled)" : "registered") : "gap", why: ok ? "" : step });
  }
  // The release that was pushed must end registered. Anything else is a failure with its reason (one alert), not a
  // silent "already registered". A failure already reported for the app keeps its own reason.
  if (pushedTag && !report.failed.length) {
    const why = pushedProblem({ app: only, tag: pushedTag, ...pushed });
    if (why) { report.failed.push({ id: only, tag: pushedTag, step: "pushed release", error: why }); console.log(`::error::${only} ${pushedTag}: ${why}`); }
  }
  // Registry guard: register.js rebuilds software-registry.json from the manifests it can see, so an entry whose
  // manifest was not checked out (Dec 13: games/ was outside the sparse clone, kami-garden + chase-bands dropped)
  // would vanish. The registrar only ever adds or updates: put any lost entry back and raise the alert.
  const regFile = path.join(vault, "programs/software-registry.json");
  const after = JSON.parse(fs.readFileSync(regFile, "utf8"));
  const kept = new Set((after.apps || []).map((x) => x.id));
  const lost = (registry.apps || []).filter((x) => !kept.has(x.id));
  if (lost.length) {
    after.apps = [...(after.apps || []), ...lost];
    fs.writeFileSync(regFile, JSON.stringify(after) + "\n");
    report.failed.push({ id: "software-registry", step: `register.js dropped ${lost.map((x) => x.id).join(", ")} (put back)` });
    console.log(`::error::register.js dropped ${lost.map((x) => x.id).join(", ")} from the registry; they were put back`);
  }
  if (!dry) await tellStuck(report.failed, { registry, vault, outDir });
  fs.writeFileSync(process.env.REPORT || "registrar-report.json", JSON.stringify(report, null, 1) + "\n");
  console.log(`\nRegistrar: ${report.checked} apps checked, ${report.registered.length} registered${dry ? " (dry run)" : ""}, ${report.skipped.length} need a hand, ${report.failed.length} failed.`);
  if (report.failed.length) process.exit(1);
}

module.exports = { tellStuck, installerAdded, decide, unlinked, pushedProblem, installersOf, webLiveOf, compareVersions, tagVersionPlain, tagVersionPrefixed, sourcePrefix };
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
