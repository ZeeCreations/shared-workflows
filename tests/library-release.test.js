const test = require("node:test");
const assert = require("node:assert");
const { installersOf, decide } = require("../scripts/registrar.js");
const { downloadKey } = require("../scripts/manifest-downloads.js");

const assets = ["perfectcore-0.1.0.tgz", "perfectcore-schemas-0.1.0.zip", "SHA256SUMS.txt"].map((name) => ({ name }));

test("library: the versioned package tarball is its one download (platform library)", () => {
  assert.deepStrictEqual(installersOf(assets, "0.1.0", { zips: true, library: true }), [{ platform: "library", asset_name: "perfectcore-{version}.tgz", extra_assets: "" }]);
  assert.deepStrictEqual(installersOf(assets, "0.1.0", { zips: true }), []); // an app with only a tarball has no installer
  assert.strictEqual(downloadKey("perfectcore-0.1.0.tgz"), "library");
});

test("library: decide registers a new library release and skips one without a tarball", () => {
  const m = { kind: "library", public_repo: "ZeeCreations/PerfectCore-Releases", version: "0.0.0" };
  const d = decide(m, { tag_name: "v0.1.0", assets, published_at: new Date().toISOString() });
  assert.strictEqual(d.action, "register");
  assert.deepStrictEqual(d.installers.map((i) => i.platform), ["library"]);
  const none = decide(m, { tag_name: "v0.1.0", assets: [{ name: "README.md" }], published_at: new Date().toISOString() });
  assert.strictEqual(none.action, "skip");
  assert.match(none.why, /library's <name>-<version>\.tgz/);
});
