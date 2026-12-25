"use strict";
// A Mac build that joins a release after Windows was registered (KiD.17, Dec 24 2026) must be registered without a hand start.
const { test } = require("node:test");
const assert = require("node:assert");
const { decide } = require("../scripts/registrar.js");
const { registeredIn, notLinked, liveRelease } = require("../scripts/await-registration.js");

const base = (tag, f) => `https://github.com/Z/App-Releases/releases/download/${tag}/${f}`;
const exe = "App-1.1.0-win-x64.exe", dmg = "App-1.1.0-mac-arm64.dmg";
const manifest = (mac) => ({ id: "app", name: "App", kind: "electron", version: "1.1.0", public_repo: "Z/App-Releases",
  downloads: { release_page: "x", windows: base("v1.1.0", exe), mac_arm64: mac } });
const OLD = base("v1.0.0", "App-1.0.0-mac-arm64.dmg"), NEW = base("v1.1.0", dmg);
const release = (names, published_at = "2026-12-20T00:00:00Z") => ({ tag_name: "v1.1.0", published_at, assets: names.map((name) => ({ name })) });
const NOW = Date.parse("2026-12-25T00:00:00Z");

test("a late Mac build is read back and registered at any age", () => {
  const d = decide(manifest(OLD), release([exe, dmg]), NOW);
  assert.strictEqual(d.action, "verify"); assert.match(d.why, /mac-arm64\.dmg/);
  assert.deepStrictEqual(d.installers.map((i) => i.platform), ["windows", "macos"]);
});
test("a fully linked old release stays current, and so does one whose manifest keeps no links", () => {
  assert.strictEqual(decide(manifest(NEW), release([exe, dmg]), NOW).action, "current");
  assert.strictEqual(decide({ ...manifest(NEW), downloads: undefined }, release([exe, dmg]), NOW).action, "current");
});
test("two files of one kind share one link", () => {
  const m = manifest(NEW); m.downloads.mac = base("v1.1.0", "App-1.1.0-b.dmg");
  assert.strictEqual(decide(m, release([exe, dmg, "App-1.1.0-a.dmg", "App-1.1.0-b.dmg"]), NOW).action, "current");
});
test("a source-versioned app is judged by its registration record", () => {
  const m = { ...manifest(OLD), version: "1.2.0", release: { tag_prefix: "app-v" }, registered: { version: "1.1.0", tag: "app-v1.1.0", downloads: { windows: base("app-v1.1.0", "App-1.1.0-windows.zip") } } };
  const r = { ...release(["App-1.1.0-windows.zip", "App-1.1.0-mac.zip"]), tag_name: "app-v1.1.0" };
  assert.strictEqual(decide(m, r, NOW).action, "verify");
  m.registered.downloads.mac = base("app-v1.1.0", "App-1.1.0-mac.zip");
  assert.strictEqual(decide(m, r, NOW).action, "current");
});
test("the waiting release goes on until the Mac link is there too", () => {
  const doc = (mac) => ({ apps: [{ id: "app", public: true, manifest: manifest(mac), release: { repo: "Z/App-Releases", tag_name: "v1.1.0" } }] });
  assert.ok(registeredIn(doc(OLD), "app", "1.1.0").ok, "the version alone already passes");
  assert.deepStrictEqual(notLinked(doc(OLD), "app", "1.1.0", release([exe, dmg])), [dmg]);
  assert.deepStrictEqual(notLinked(doc(NEW), "app", "1.1.0", release([exe, dmg])), []);
});
test("when GitHub does not answer, the version decides as before", async () => {
  const doc = { apps: [{ id: "app", release: { repo: "Z/App-Releases", tag_name: "v1.1.0" } }] };
  assert.strictEqual(await liveRelease(doc, "app", "", async () => ({ ok: false, status: 403 })), null);
  assert.strictEqual(await liveRelease(doc, "app", "", async () => { throw new Error("offline"); }), null);
});
