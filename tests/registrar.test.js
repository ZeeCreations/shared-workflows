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
