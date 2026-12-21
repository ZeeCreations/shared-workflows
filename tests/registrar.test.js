// node --test tests/registrar.test.js — the registrar's decisions, no network.
const test = require("node:test");
const assert = require("node:assert");
const { decide, installersOf, compareVersions } = require("../scripts/registrar.js");

const rel = (tag, names) => ({ tag_name: tag, assets: names.map((name) => ({ name })) });
const m = (version, extra = {}) => ({ version, public_repo: "ZeeCreations/App-Releases", ...extra });

test("versions", () => {
  assert.strictEqual(compareVersions("0.10.0", "0.9.9"), 1);
  assert.strictEqual(compareVersions("1.0.0", "1.0.0"), 0);
  assert.strictEqual(compareVersions("1.0.0-test.1", "1.0.0"), -1);
  assert.strictEqual(compareVersions("0.3.6-test.153", "0.3.6-test.134"), 1);
});

test("installers: Windows setup exe + Apple silicon dmg with the Intel one as extra; versions become {version}", () => {
  const i = installersOf(rel("v0.5.0", ["Batcave-Security-AI-0.5.0-Setup.exe", "Batcave-Security-AI-0.5.0-Setup.exe.blockmap", "Batcave-Security-AI-0.5.0-arm64.dmg", "Batcave-Security-AI-0.5.0-x64.dmg", "latest.yml"]).assets, "0.5.0");
  assert.deepStrictEqual(i, [
    { platform: "windows", asset_name: "Batcave-Security-AI-{version}-Setup.exe", extra_assets: "" },
    { platform: "macos", asset_name: "Batcave-Security-AI-{version}-arm64.dmg", extra_assets: "Batcave-Security-AI-{version}-x64.dmg" },
  ]);
  assert.deepStrictEqual(installersOf(rel("v1.0.0", ["App-1.0.0-win-x64.zip"]).assets, "1.0.0"), []);
});

test("decide: newer plain v-tag registers; same or older does nothing", () => {
  const r = rel("v0.9.4", ["SoftwareManager-0.9.4-setup.exe", "SoftwareManager-0.9.4-mac-arm64.dmg"]);
  const d = decide(m("0.9.3"), r);
  assert.strictEqual(d.action, "register"); assert.strictEqual(d.version, "0.9.4"); assert.strictEqual(d.installers.length, 2);
  assert.strictEqual(decide(m("0.9.4"), r).action, "current");
  assert.strictEqual(decide(m("0.9.5"), r).action, "current", "manifest ahead (release still building)");
  assert.strictEqual(decide(m("0.9.3"), null).action, "current");
});

test("decide: no public repo / no installer / prefixed newer tag → skip with words", () => {
  assert.strictEqual(decide({ version: "1.0.0" }, rel("v2.0.0", ["a.exe"])).action, "skip");
  const noInst = decide(m("0.1.0"), rel("v0.2.0", ["notes.txt"]));
  assert.strictEqual(noInst.action, "skip"); assert.match(noInst.why, /no installer/);
  const pre = decide(m("1.0.0"), rel("song-sense-v1.0.1", ["x.exe"]));
  assert.strictEqual(pre.action, "skip"); assert.match(pre.why, /by hand/);
  assert.strictEqual(decide(m("1.4.3"), rel("homebrew-catalog-v1.4.2", ["x.exe"])).action, "current");
});

test("await-registration: only manifest AND release at this version count", () => {
  const { registeredIn } = require("../scripts/await-registration.js");
  const doc = { generated_at: "t", apps: [{ id: "a", public: true, manifest: { version: "1.1.0" }, release: { tag_name: "v1.1.0" } }, { id: "b", public: false }] };
  assert.strictEqual(registeredIn(doc, "a", "1.1.0").ok, true);
  assert.match(registeredIn(doc, "a", "1.2.0").words, /waiting for 1.2.0/);
  assert.strictEqual(registeredIn(doc, "b", "1.0.0").ok, false);
  assert.match(registeredIn(doc, "c", "1.0.0").words, /not in the public registry/);
  doc.apps[0].release.tag_name = "v1.0.0";
  assert.match(registeredIn(doc, "a", "1.1.0").words, /newest public release is v1.0.0/);
});

test("decide: same version, release under 6 h old → read back each platform (Windows and Mac publish separately); older → nothing", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const r = { ...rel("v0.6.0", ["Web-AI-Hub-0.6.0-win-x64.exe", "Web-AI-Hub-0.6.0-mac-arm64.dmg"]), published_at: "2026-12-13T10:00:00Z" };
  const d = decide(m("0.6.0"), r, now);
  assert.strictEqual(d.action, "verify"); assert.deepStrictEqual(d.installers.map((i) => i.platform), ["windows", "macos"]);
  assert.strictEqual(decide(m("0.6.0"), { ...r, published_at: "2026-12-12T10:00:00Z" }, now).action, "current");
});

test("installersOf picks this version's files from a release that keeps older ones (Web AI Hub v0.6.0)", () => {
  const names = ["Web-AI-Hub-0.1.0-mac-arm64.dmg", "Web-AI-Hub-0.1.0-win-x64.exe", "Web-AI-Hub-0.5.0-win-x64.exe", "Web-AI-Hub-0.6.0-mac-arm64.dmg", "Web-AI-Hub-0.6.0-win-x64.exe", "Web-AI-Hub-0.7.0-mac-arm64.dmg"];
  const i = installersOf(names.map((name) => ({ name })), "0.6.0");
  assert.deepStrictEqual(i.map((x) => x.asset_name), ["Web-AI-Hub-{version}-win-x64.exe", "Web-AI-Hub-{version}-mac-arm64.dmg"]);
  assert.strictEqual(i[1].extra_assets, "");
});

// Kami Garden 1.2.3554 (Dec 21 2026): source-versioned app. The merge train bumps manifest.version (1.2.3556) before
// the build is public; public tags are kami-garden-v<version>; builds are -windows.zip / -mac.zip.
test("decide: source-versioned (kami-garden-v tag, zips) registers from its registration record, not manifest.version", () => {
  const kami = (extra = {}) => ({ version: "1.2.3556", public_repo: "arpeggi5150/Kami-Garden-Releases", release: { asset: "windows\\.zip$", tag_prefix: "kami-garden-v" }, ...extra });
  const r = { ...rel("kami-garden-v1.2.3554", ["KamiGarden-1.2.3554-delta-from-1.2.3553.kgdelta", "KamiGarden-1.2.3554-mac.zip", "KamiGarden-1.2.3554-web.zip", "KamiGarden-1.2.3554-windows.zip", "version.json"]), published_at: "2026-12-21T00:30:20Z" };
  const now = Date.parse("2026-12-21T03:00:00Z");
  const d = decide(kami(), r, now);
  assert.strictEqual(d.action, "register"); assert.strictEqual(d.version, "1.2.3554"); assert.strictEqual(d.tag, "kami-garden-v1.2.3554"); assert.strictEqual(d.source_versioned, true);
  assert.deepStrictEqual(d.installers, [
    { platform: "windows", asset_name: "KamiGarden-{version}-windows.zip", extra_assets: "" },
    { platform: "macos", asset_name: "KamiGarden-{version}-mac.zip", extra_assets: "" },
  ]);
  // Registered already (registry entry wins over the manifest copy, which a merge-train merge may drop).
  assert.strictEqual(decide(kami(), r, now, { registered: { version: "1.2.3554" } }).action, "verify");
  assert.strictEqual(decide(kami(), r, now + 7 * 3600000, { registered: { version: "1.2.3554" } }).action, "current");
  assert.strictEqual(decide(kami({ registered: { version: "1.2.3554" } }), r, now + 7 * 3600000).action, "current");
  // Stale registration (1.2.3553) → register the newer release.
  assert.strictEqual(decide(kami(), r, now, { registered: { version: "1.2.3553" } }).action, "register");
  // Plain "v" prefixes keep the old path (manifest ahead = release still building).
  assert.strictEqual(decide(m("0.9.5", { release: { tag_prefix: "v" } }), rel("v0.9.4", ["a-0.9.4-setup.exe"])).action, "current");
  // Zips never count for plain apps.
  assert.deepStrictEqual(installersOf(rel("v1.0.0", ["App-1.0.0-windows.zip"]).assets, "1.0.0"), []);
});

test("await-registration: source-versioned app counts its registration record and its prefixed tag", () => {
  const { registeredIn } = require("../scripts/await-registration.js");
  const app = (reg, tag) => ({ generated_at: "t", apps: [{ id: "kami-garden", public: true, manifest: { version: "1.2.3556", release: { tag_prefix: "kami-garden-v" }, registered: reg }, release: { tag_name: tag } }] });
  assert.strictEqual(registeredIn(app({ version: "1.2.3554", tag: "kami-garden-v1.2.3554" }, "kami-garden-v1.2.3554"), "kami-garden", "1.2.3554").ok, true);
  assert.match(registeredIn(app(undefined, "kami-garden-v1.2.3554"), "kami-garden", "1.2.3554").words, /registered nothing/);
  assert.match(registeredIn(app({ version: "1.2.3554", tag: "kami-garden-v1.2.3554" }, "kami-garden-v1.2.3555"), "kami-garden", "1.2.3555").words, /waiting for 1.2.3555/);
});
