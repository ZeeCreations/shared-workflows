// Web deploy (Web Version Standard, Zee Dec 18 2026; issue #24). Called by the registrar for a public release that
// carries web-manifest.json, BEFORE the app is registered: a release whose web version does not go live is not
// registered, so the app's release run (await-registration) fails. The next registrar run tries again.
//
//   1. Read web-manifest.json from the public release (no sign-in) and check it (scripts/web.js checkWebManifest):
//      this app, this version, the shared StarNet Firebase project (never a new one), the site's own address.
//   2. Already live at this version (HTTP 200, real app title, version.json = version)? Nothing to deploy.
//   3. Otherwise download <App>-<version>-web.zip, check its size + SHA-256 and every file's SHA-256, write a
//      firebase.json for the one site (the app's own header rules only), make the Hosting site when it does not exist,
//      deploy with firebase-tools (pinned) using the org secret FIREBASE_SERVICE_ACCOUNT (a service-account key of
//      the StarNet project; lives only in this public repo's org secrets, never in an app repo).
//   4. Read the live site back until it shows this version (5 minutes at most).
//   5. Write web: { kind, url, status: "live", verified, version } and platforms + "web" into the app's manifest
//      (the registrar's Vault push commits it with the registration).
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { WEB_MANIFEST, checkWebManifest, checkLive, firebaseConfig, webField, withWeb, httpGet } = require("./web");

const FIREBASE_TOOLS = "firebase-tools@15.40.0";
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

/** Public GET as bytes (release downloads, no sign-in). */
async function getBytes(url) {
  const res = await fetch(url, { redirect: "follow" });
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
}

/** Run a command, output to the log (credentials are never on the command line). → { ok, out } */
function exec(cmd, args, { cwd, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: 10 * 60000, shell: process.platform === "win32" });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}` };
}

/** Every file in a folder, relative, "/" separated. */
function listFiles(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => f.split(path.sep).join("/")).sort();
}

/**
 * Deploy (when needed) and read back one app's web build.
 * deps: { id, manifest, release: { tag_name, assets: [{ name, browser_download_url }] }, version, today, credentials
 * (path to the service-account JSON or ""), dry, log, getJson/getBytes/get (injected for tests), exec, writeManifest,
 * pollEveryMs, pollTries }
 * → { id, version, url, site, deployed, verified } ; throws with a plain reason.
 */
async function deployWeb(d) {
  const log = d.log || console.log;
  const fetchBytes = d.getBytes || getBytes, get = d.get || httpGet, run = d.exec || exec;
  const asset = (name) => (d.release.assets || []).find((a) => a.name === name);
  const wa = asset(WEB_MANIFEST);
  if (!wa) throw new Error(`release ${d.release.tag_name} has no ${WEB_MANIFEST}`);
  const r = await fetchBytes(wa.browser_download_url);
  if (r.status !== 200) throw new Error(`${WEB_MANIFEST}: HTTP ${r.status}`);
  let wm; try { wm = JSON.parse(r.buf.toString("utf8")); } catch { throw new Error(`${WEB_MANIFEST} is not JSON`); }
  const c = checkWebManifest(wm, { id: d.id, version: d.version });
  if (!c.ok) throw new Error(c.why);
  const expect = { title: wm.expect.title, version: d.version };
  const done = (deployed, words) => {
    const field = webField(wm, d.today);
    if (!d.dry) d.writeManifest(withWeb(d.manifest, field));
    log(`  web: ${words}; manifest web field ${d.dry ? "would be " : ""}written (${field.url}, verified ${field.verified})`);
    return { id: d.id, version: d.version, url: wm.url, site: c.site, deployed, verified: field.verified };
  };

  const before = await checkLive(get, wm.url, expect);
  if (before.ok) return done(false, `already live at ${d.version} (${before.words})`);
  log(`  web: ${before.words}; deploying ${wm.zip.name} to Hosting site ${c.site} (project ${wm.firebase.project})`);
  if (d.dry) return { id: d.id, version: d.version, url: wm.url, site: c.site, deployed: false, dry: true };
  if (!d.credentials) throw new Error(`cannot deploy ${c.site}: the org secret FIREBASE_SERVICE_ACCOUNT (a service-account key of ${wm.firebase.project} with Firebase Hosting Admin) is not available to shared-workflows`);

  const za = asset(wm.zip.name);
  if (!za) throw new Error(`release ${d.release.tag_name} has no ${wm.zip.name}`);
  const z = await fetchBytes(za.browser_download_url);
  if (z.status !== 200 || z.buf.length !== wm.zip.size || sha256(z.buf) !== wm.zip.sha256) throw new Error(`${wm.zip.name}: download does not match ${WEB_MANIFEST} (HTTP ${z.status}, ${z.buf.length} bytes)`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `web-${d.id}-`));
  try {
    const pub = path.join(work, "public");
    fs.mkdirSync(pub);
    fs.writeFileSync(path.join(work, "site.zip"), z.buf);
    const u = run("unzip", ["-q", path.join(work, "site.zip"), "-d", pub]);
    if (!u.ok) throw new Error(`unzip failed: ${u.out.slice(-300)}`);
    const got = listFiles(pub), want = wm.files.map((f) => f.path).sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`zip contents differ from ${WEB_MANIFEST} (zip ${got.length} files, manifest ${want.length})`);
    for (const f of wm.files) if (sha256(fs.readFileSync(path.join(pub, f.path))) !== f.sha256) throw new Error(`${f.path}: SHA-256 differs from ${WEB_MANIFEST}`);
    fs.writeFileSync(path.join(work, "firebase.json"), JSON.stringify(firebaseConfig(wm), null, 1));
    const env = { GOOGLE_APPLICATION_CREDENTIALS: d.credentials, FIREBASE_CLI_EXPERIMENTS: "", CI: "true" };
    const fb = (...args) => run("npx", ["--yes", FIREBASE_TOOLS, ...args, "--project", wm.firebase.project, "--non-interactive"], { cwd: work, env });
    if (!fb("hosting:sites:get", c.site).ok) {
      const mk = fb("hosting:sites:create", c.site);
      if (!mk.ok) throw new Error(`Hosting site ${c.site} could not be made (${/already|taken|exists/i.test(mk.out) ? "the name is taken: pick another site name in the app" : mk.out.slice(-300).trim()})`);
      log(`  web: made Hosting site ${c.site}`);
    }
    const dep = fb("deploy", "--only", "hosting", "--message", `${d.id} v${d.version}`);
    for (const line of dep.out.split(/\r?\n/).filter((l) => /Deploy complete|Hosting URL|release complete|Error/i.test(l))) log(`    ${line.trim()}`);
    if (!dep.ok) throw new Error(`firebase deploy failed: ${dep.out.slice(-400).trim()}`);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }

  let last;
  for (let i = 0; i < (d.pollTries ?? 20); i++) {
    last = await checkLive(get, wm.url, expect);
    if (last.ok) return done(true, `deployed and read back (${last.words})`);
    await new Promise((ok) => setTimeout(ok, d.pollEveryMs ?? 15000));
  }
  throw new Error(`deployed but not read back: ${last.words}`);
}

module.exports = { deployWeb, FIREBASE_TOOLS };
