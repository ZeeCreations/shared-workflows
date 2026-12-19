// node --test tests/web.test.js — web version rails (issue #24): manifest checks, gate rules, live read-back, the
// deployer with a fake Firebase CLI, the registrar's decision and await-registration. No network.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const web = require("../scripts/web.js");
const { deployWeb } = require("../scripts/web-deploy.js");
const { decide } = require("../scripts/registrar.js");
const { registeredIn } = require("../scripts/await-registration.js");
const { publicManifest } = require("../scripts/public-registry.js");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const P = web.STARNET_PROJECT;

/** A real zip of a tiny web build + its web-manifest.json (the shape tools/pack-web.mjs in GearPerfect writes). */
function webBuild(version = "0.2.0", title = "GearPerfect") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-"));
  const site = path.join(dir, "site"); fs.mkdirSync(site);
  const files = { "index.html": `<!doctype html><title>${title}</title><div id=app></div>`, "version.json": JSON.stringify({ version }), "app.js": "console.log(1)" };
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(site, f), t);
  const zipName = `${title}-${version}-web.zip`;
  execFileSync("zip", ["-q", "-r", path.join(dir, zipName), "."], { cwd: site });
  const zip = fs.readFileSync(path.join(dir, zipName));
  const wm = { format: "ps-web/1", app: "gearperfect", name: title, version, kind: "full", firebase: { project: P, site: "gearperfect" }, url: "https://gearperfect.web.app",
    expect: { title }, zip: { name: zipName, size: zip.length, sha256: sha(zip) }, hosting: { headers: [{ source: "**", headers: [{ key: "Cache-Control", value: "no-cache" }] }], trailingSlash: true },
    files: Object.entries(files).map(([p, t]) => ({ path: p, size: Buffer.byteLength(t), sha256: sha(Buffer.from(t)) })) };
  return { wm, zip, zipName, files };
}

test("checkWebManifest: this app, this version, the StarNet project, the site's own address", () => {
  const { wm } = webBuild();
  assert.deepStrictEqual(web.checkWebManifest(wm, { id: "gearperfect", version: "0.2.0" }), { ok: true, site: "gearperfect", url: "https://gearperfect.web.app" });
  const bad = (patch, re) => assert.match(web.checkWebManifest({ ...wm, ...patch }, { id: "gearperfect", version: "0.2.0" }).why, re);
  bad({ app: "patchperfect" }, /is for patchperfect/);
  bad({ version: "0.1.0" }, /says version 0.1.0/);
  bad({ firebase: { project: "my-new-project", site: "gearperfect" } }, /never a new project/);
  bad({ url: "https://evil.example.com" }, /not the site's address/);
  bad({ kind: "landing" }, /kind landing/);
  bad({ files: [{ path: "../x", sha256: "0".repeat(64) }, { path: "index.html", sha256: "0".repeat(64) }] }, /bad file entry/);
  bad({ format: "x" }, /format/);
});

test("checkLive: 200 + real title + version.json; placeholders, wrong title and old versions fail", async () => {
  const site = (pages) => async (u) => { const k = Object.keys(pages).find((p) => u.startsWith(p)); if (!k) return { status: 404, text: "" }; return pages[k]; };
  const good = site({ "https://a.web.app/version.json": { status: 200, text: '{"version":"0.2.0"}' }, "https://a.web.app/": { status: 200, text: "<title>GearPerfect</title>" } });
  assert.strictEqual((await web.checkLive(good, "https://a.web.app", { title: "GearPerfect", version: "0.2.0" })).ok, true);
  assert.match((await web.checkLive(good, "https://a.web.app", { title: "GearPerfect", version: "0.3.0" })).words, /says 0.2.0, expected 0.3.0/);
  assert.match((await web.checkLive(good, "https://a.web.app", { title: "PatchPerfect" })).words, /expected the app name/);
  const ph = site({ "https://a.web.app/": { status: 200, text: "<title>Site Not Found</title><h1>Site Not Found</h1>" } });
  assert.match((await web.checkLive(ph, "https://a.web.app", { title: "Site" })).words, /placeholder/);
  const dead = site({});
  assert.match((await web.checkLive(dead, "https://a.web.app", { title: "GearPerfect" })).words, /HTTP 404/);
  const down = async () => { throw new Error("ENOTFOUND"); };
  assert.match((await web.checkLive(down, "https://a.web.app", { title: "GearPerfect" })).words, /not reachable/);
});

test("gate rules: who must prove a live web version", () => {
  assert.strictEqual(web.webRequired({}, { releaseWeb: true }).required, true);
  assert.strictEqual(web.webRequired({ web: { url: "x" } }, {}).required, true);
  assert.strictEqual(web.webRequired({}, {}).required, false, "rolled out per release until WEB_GATE_ALL");
  assert.strictEqual(web.webRequired({}, { allApps: true }).required, true);
  assert.strictEqual(web.webRequired({ status: "Retired" }, { allApps: true }).required, false);
  assert.strictEqual(web.webRequired({ exception: "Zee Dec 18: no web for the SD card tool" }, { allApps: true }).required, false);
  assert.strictEqual(web.webRequired({ exception: { web: "hardware only" } }, { allApps: true }).required, false);
  assert.strictEqual(web.webRequired({ exception: "signed installer only" }, { allApps: true }).required, true, "an exception that is not about web does not exempt");
  const m = web.withWeb({ platforms: ["windows", "macos"] }, web.webField({ kind: "full", url: "https://g.web.app", version: "0.2.0" }, "2026-12-19"));
  assert.deepStrictEqual(m.web, { kind: "full", url: "https://g.web.app", status: "live", verified: "2026-12-19", version: "0.2.0" });
  assert.deepStrictEqual(m.platforms, ["windows", "macos", "web"]);
  assert.ok(web.webFieldChecks(m, "0.2.0").every((c) => c.ok));
  assert.deepStrictEqual(web.webFieldChecks({}, "0.2.0").map((c) => c.ok), [false]);
  assert.ok(web.webFieldChecks(m, "0.3.0").some((c) => !c.ok && c.label === "manifest web.version"));
});

test("firebaseConfig: one site, public/, only the app's own header rules", () => {
  const { wm } = webBuild();
  const c = web.firebaseConfig({ ...wm, hosting: { ...wm.hosting, headers: [...wm.hosting.headers, { source: "**", headers: [{ key: "Bad Key!", value: "x" }] }], rewrites: [{ source: "**", function: "x" }] } });
  assert.deepStrictEqual(Object.keys(c.hosting).sort(), ["headers", "ignore", "public", "site", "trailingSlash"]);
  assert.strictEqual(c.hosting.site, "gearperfect");
  assert.deepStrictEqual(c.hosting.headers[1].headers, []);
});

/** A fake world: public release downloads + a Firebase CLI that "deploys" by making the live site answer. */
function world({ siteExists = true, deployOk = true, takenName = false } = {}) {
  const b = webBuild();
  const rel = { tag_name: "v0.2.0", assets: [{ name: "web-manifest.json", browser_download_url: "R/web-manifest.json" }, { name: b.zipName, browser_download_url: `R/${b.zipName}` }, { name: "GearPerfect-0.2.0-win-x64.exe" }] };
  let live = null; const calls = [];
  const w = {
    b, rel, calls, written: null,
    getBytes: async (u) => (u === "R/web-manifest.json" ? { status: 200, buf: Buffer.from(JSON.stringify(b.wm)) } : u === `R/${b.zipName}` ? { status: 200, buf: b.zip } : { status: 404, buf: Buffer.alloc(0) }),
    get: async (u) => {
      if (!live) return { status: 404, text: "<title>Site Not Found</title>" };
      if (u.includes("/version.json")) return { status: 200, text: live["version.json"] };
      return { status: 200, text: live["index.html"] };
    },
    exec: (cmd, args, opts) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "unzip") return { ok: execFileSync("unzip", args) !== null, out: "" };
      if (args.includes("hosting:sites:get")) return { ok: siteExists, out: siteExists ? "" : "Site not found" };
      if (args.includes("hosting:sites:create")) return takenName ? { ok: false, out: "Error: site name already taken" } : { ok: true, out: "Site created" };
      if (args.includes("deploy")) {
        const fb = JSON.parse(fs.readFileSync(path.join(opts.cwd, "firebase.json"), "utf8"));
        assert.strictEqual(fb.hosting.site, "gearperfect");
        assert.strictEqual(opts.env.GOOGLE_APPLICATION_CREDENTIALS, "/tmp/sa.json");
        assert.ok(args.includes(P), "deploys to the StarNet project");
        if (deployOk) live = { "index.html": fs.readFileSync(path.join(opts.cwd, "public/index.html"), "utf8"), "version.json": fs.readFileSync(path.join(opts.cwd, "public/version.json"), "utf8") };
        return { ok: deployOk, out: deployOk ? "✔  Deploy complete!\nHosting URL: https://gearperfect.web.app" : "Error: HTTP 403 permission denied" };
      }
      return { ok: false, out: "unexpected" };
    },
  };
  w.deps = (extra = {}) => ({ id: "gearperfect", manifest: { name: "GearPerfect", platforms: ["windows", "macos"], version: "0.1.0" }, release: rel, version: "0.2.0", today: "2026-12-19",
    credentials: "/tmp/sa.json", log: () => {}, getBytes: w.getBytes, get: w.get, exec: w.exec, writeManifest: (m) => { w.written = m; }, pollEveryMs: 1, pollTries: 2, ...extra });
  return w;
}

test("deployWeb: makes the site, deploys the verified zip, reads it back, then writes the manifest web field", async () => {
  const w = world({ siteExists: false });
  const r = await deployWeb(w.deps());
  assert.deepStrictEqual(r, { id: "gearperfect", version: "0.2.0", url: "https://gearperfect.web.app", site: "gearperfect", deployed: true, verified: "2026-12-19" });
  assert.ok(w.calls.some((c) => c.includes("hosting:sites:create gearperfect")));
  assert.deepStrictEqual(w.written.web, { kind: "full", url: "https://gearperfect.web.app", status: "live", verified: "2026-12-19", version: "0.2.0" });
  assert.ok(w.written.platforms.includes("web"));
});

test("deployWeb: already live at this version → no deploy, field written", async () => {
  const w = world();
  await deployWeb(w.deps());               // first deploy makes it live
  w.calls.length = 0;
  const r = await deployWeb(w.deps());
  assert.strictEqual(r.deployed, false);
  assert.deepStrictEqual(w.calls, []);
});

test("deployWeb refuses: no secret, tampered zip, taken site name, failed deploy; nothing written", async () => {
  let w = world();
  await assert.rejects(deployWeb(w.deps({ credentials: "" })), /FIREBASE_SERVICE_ACCOUNT/);
  assert.strictEqual(w.written, null);
  w = world();
  const evil = Buffer.concat([w.b.zip, Buffer.from("x")]);
  await assert.rejects(deployWeb(w.deps({ getBytes: async (u) => (u.endsWith(".zip") ? { status: 200, buf: evil } : w.getBytes(u)) })), /does not match/);
  w = world({ siteExists: false, takenName: true });
  await assert.rejects(deployWeb(w.deps()), /name is taken/);
  w = world({ deployOk: false });
  await assert.rejects(deployWeb(w.deps()), /firebase deploy failed/);
  assert.strictEqual(w.written, null);
  w = world();
  await assert.rejects(deployWeb(w.deps({ version: "0.3.0" })), /says version 0.2.0/);
});

test("registrar: a registered release whose web build is not live yet is retried (action web)", () => {
  const rel = { tag_name: "v0.2.0", published_at: "2026-12-01T00:00:00Z", assets: [{ name: "GearPerfect-0.2.0-win-x64.exe" }, { name: "web-manifest.json" }] };
  const m = (extra) => ({ version: "0.2.0", public_repo: "ZeeCreations/GearPerfect-Releases", ...extra });
  assert.strictEqual(decide(m({}), rel).action, "web");
  assert.strictEqual(decide(m({ web: { version: "0.1.0" } }), rel).action, "web");
  assert.strictEqual(decide(m({ web: { version: "0.2.0", status: "live" } }), rel).action, "current");
  assert.strictEqual(decide(m({ version: "0.1.0" }), rel).action, "register");
  const noWeb = { ...rel, assets: [{ name: "GearPerfect-0.2.0-win-x64.exe" }] };
  assert.strictEqual(decide(m({}), noWeb).action, "current", "apps without a web build are not touched");
});

test("await-registration: a release with a web build waits for the live web field", () => {
  const doc = (web) => ({ generated_at: "t", apps: [{ id: "gearperfect", public: true, manifest: { version: "0.2.0", ...(web ? { web } : {}) }, release: { tag_name: "v0.2.0", assets: [{ name: "web-manifest.json" }] } }] });
  assert.strictEqual(registeredIn(doc(null), "gearperfect", "0.2.0").ok, false);
  assert.match(registeredIn(doc({ status: "live", version: "0.1.0" }), "gearperfect", "0.2.0").words, /waiting for it to go live/);
  const ok = registeredIn(doc({ status: "live", version: "0.2.0", url: "https://gearperfect.web.app", verified: "2026-12-19" }), "gearperfect", "0.2.0");
  assert.strictEqual(ok.ok, true); assert.match(ok.words, /web version live/);
  const plain = { generated_at: "t", apps: [{ id: "x", public: true, manifest: { version: "1.0.0" }, release: { tag_name: "v1.0.0", assets: [] } }] };
  assert.strictEqual(registeredIn(plain, "x", "1.0.0").ok, true, "apps without a web build unchanged");
});

test("public registry carries web (Software Manager: Open web version)", () => {
  assert.deepStrictEqual(publicManifest({ id: "g", web: { url: "https://g.web.app" }, private_repo: "secret" }), { id: "g", web: { url: "https://g.web.app" } });
});
