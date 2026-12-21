// node --test tests/web-app-row.test.js: a release that carries the web zip (deployed and read back live by the
// publisher) registers the web face: Notion Apps row "Web App" Yes + "Web App Link", manifest web.status live; the
// gate reads both back. A release without one leaves the row's web fields alone. Notion is faked (tests/fake-notion.js).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { webLiveOf } = require("../scripts/registrar.js");

const PROJECTS = "a82389c5-a5a5-40a5-a165-3031ee325189", APPS = "429a6f3f-cca7-81ed-9e24-d9dc1be52910";
const URL_ = "https://gearperfect.web.app";
const sel = (name) => ({ type: "select", select: { name } }), txt = (t, k = "rich_text") => ({ type: k, [k]: [{ plain_text: t }] });

test("webLiveOf: only a release carrying <App>-<version>-web.zip, only with an https web.url", () => {
  const a = (...n) => n.map((name) => ({ name }));
  const m = { web: { url: URL_ } };
  assert.strictEqual(webLiveOf(m, a("GearPerfect-0.2.0-win-x64.exe", "GearPerfect-0.2.0-web.zip"), "0.2.0"), URL_);
  assert.strictEqual(webLiveOf(m, a("GearPerfect-0.2.0-win-x64.exe"), "0.2.0"), "");
  assert.strictEqual(webLiveOf(m, a("GearPerfect-0.1.0-web.zip"), "0.2.0"), "", "another version's zip proves nothing");
  assert.strictEqual(webLiveOf({}, a("GearPerfect-0.2.0-web.zip"), "0.2.0"), "", "no web.url in the manifest");
  assert.strictEqual(webLiveOf({ web: { url: "http://x.web.app" } }, a("X-0.2.0-web.zip"), "0.2.0"), "");
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webrow-"));
  const vault = path.join(dir, "vault");
  fs.mkdirSync(path.join(vault, "programs/gearperfect"), { recursive: true });
  fs.writeFileSync(path.join(vault, "programs/software-registry.json"), JSON.stringify({ apps: [{ id: "gearperfect", manifest_path: "programs/gearperfect/app-manifest.json", vault_path: "programs/gearperfect/" }] }));
  fs.writeFileSync(path.join(vault, "programs/gearperfect/app-manifest.json"), JSON.stringify({ id: "gearperfect", name: "GearPerfect", version: "0.1.0", platforms: ["windows", "macos"],
    web: { firebase_project: "p", firebase_site: "gearperfect", kind: "full", status: "planned", url: URL_, verified: "" } }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "gearperfect", productName: "GearPerfect", version: "0.2.0" }));
  fs.writeFileSync(path.join(dir, "host.config.json"), JSON.stringify({ appName: "GearPerfect", releasesRepo: "ZeeCreations/GearPerfect-Releases", privateRepo: "ZeeCreations/GearPerfect", vaultPath: "programs/gearperfect/" }));
  const state = path.join(dir, "notion.json");
  fs.writeFileSync(state, JSON.stringify({ pages: [
    { id: "proj-1", db: PROJECTS, properties: { Name: txt("GearPerfect", "title"), "Registry ID": txt("gearperfect"), "Vault Path": txt("programs/gearperfect/") } },
    { id: "app-1", db: APPS, properties: { Name: txt("GearPerfect", "title"), "Web App": sel("No") } },
  ] }));
  return { dir, vault, state };
}
const run = (script, s, extra) => spawnSync(process.execPath, ["--require", path.join(__dirname, "fake-notion.js"), path.join(__dirname, "../scripts", script)], {
  cwd: s.dir, encoding: "utf8",
  env: { ...process.env, FAKE_NOTION_STATE: s.state, NOTION_TOKEN: "fake", APP_SLUG: "gearperfect", PLATFORM: "windows", ASSET_NAME: "GearPerfect-{version}-win-x64.exe", VAULT_DIR: s.vault, DRY_RUN: "false", GITHUB_ENV: "", CHECKSUMS: "false", ...extra },
});
const appRow = (s) => JSON.parse(fs.readFileSync(s.state, "utf8")).pages.find((p) => p.id === "app-1").properties;

test("web release: register sets Web App Yes + link and the manifest web live; the gate reads them back", () => {
  const s = setup();
  const r = run("register.js", s, { WEB_URL: URL_ });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const row = appRow(s);
  assert.strictEqual(row["Web App"].select.name, "Yes");
  assert.strictEqual(row["Web App Link"].url, URL_);
  const m = JSON.parse(fs.readFileSync(path.join(s.vault, "programs/gearperfect/app-manifest.json"), "utf8"));
  assert.strictEqual(m.web.status, "live");
  assert.match(m.web.verified, /read back live by the central publisher/);
  assert.strictEqual(m.web.firebase_site, "gearperfect", "the deploy route stays");
  assert.ok(m.platforms.includes("web"));
  const g = run("gate.js", s, { WEB_URL: URL_ });
  assert.strictEqual(g.status, 0, g.stdout + g.stderr);
  assert.match(g.stdout, /PASS Apps row Web App Link/);
});

test("the gate fails a web release whose Apps row still says Web App No (the Dec 21 GearPerfect gap)", () => {
  const s = setup();
  assert.strictEqual(run("register.js", s, {}).status, 0);   // registered the old way: no web fields
  const g = run("gate.js", s, { WEB_URL: URL_ });
  assert.notStrictEqual(g.status, 0);
  assert.match(g.stdout + g.stderr, /Apps row Web App/);
});

test("no web zip in the release: the row's web fields are left as they are", () => {
  const s = setup();
  assert.strictEqual(run("register.js", s, {}).status, 0);
  const row = appRow(s);
  assert.strictEqual(row["Web App"].select.name, "No");
  assert.strictEqual(row["Web App Link"], undefined);
  assert.strictEqual(run("gate.js", s, {}).status, 0);
});
