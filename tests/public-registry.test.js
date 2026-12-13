// node --test tests/public-registry.test.js — no network.
const test = require("node:test");
const assert = require("node:assert");
const { build, publicManifest, newestPublicRelease, stable } = require("../scripts/public-registry.js");

const sha = "a".repeat(64);
const rel = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-10T00:00:00Z",
  assets: [{ name: `App-${tag}-setup.exe`, size: 10, digest: `sha256:${sha}`, browser_download_url: `https://github.com/O/App-Releases/releases/download/${tag}/App-${tag}-setup.exe` },
    { name: "update-manifest-win-x64.json", size: 1 }, { name: `f-${sha}`, size: 5 }], ...extra });

test("only public fields leave the Vault", () => {
  const m = publicManifest({ id: "a", name: "A", version: "1.0.0", vault_path: "programs/a/", private_repo: "O/A", version_source: {}, version_note: "x", data_note: "y", install: { method: "installer" } });
  assert.deepStrictEqual(Object.keys(m).sort(), ["id", "install", "name", "version"]);
});

test("newest release: semver order, drafts/prereleases skipped, blobs left out but counted", () => {
  const r = newestPublicRelease([rel("v0.9.0"), rel("v0.10.0"), rel("v0.11.0", { prerelease: true }), rel("v0.12.0", { draft: true })], "O/App-Releases");
  assert.strictEqual(r.tag_name, "v0.10.0");
  assert.strictEqual(r.assets.length, 2);
  assert.strictEqual(r.blob_count, 1);
  assert.strictEqual(r.download_base, "https://github.com/O/App-Releases/releases/download/v0.10.0/");
  assert.ok(r.assets[1].browser_download_url.endsWith("/v0.10.0/update-manifest-win-x64.json"));
});

test("tag prefix honoured", () => {
  const r = newestPublicRelease([rel("song-v1.0.0"), rel("other-v9.0.0")], "O/R", "song-v");
  assert.strictEqual(r.tag_name, "song-v1.0.0");
});

test("build: public apps in full, others listed by id only, problems reported", async () => {
  const manifests = {
    "p/a.json": { id: "a", name: "A", kind: "electron", version: "0.10.0", public_repo: "O/App-Releases", private_repo: "O/A", vault_path: "programs/a/" },
    "p/b.json": { id: "b", name: "B", kind: "python-script", version: "1.0.0", public_repo: "", private_repo: "O/B" },
  };
  const { doc, problems } = await build({
    registry: { protocol: "app-library/1.0", updated: "2026-12-12", apps: [{ id: "a", manifest_path: "p/a.json" }, { id: "b", manifest_path: "p/b.json" }, { id: "c", manifest_path: "p/c.json" }, { id: "../x" }] },
    readManifest: (p) => { if (!manifests[p]) throw new Error("missing"); return manifests[p]; },
    releases: async () => [rel("v0.10.0")], now: () => new Date("2026-12-13T00:00:00Z"),
  });
  assert.strictEqual(doc.count, 3);
  assert.deepStrictEqual(doc.apps.map((a) => [a.id, a.public]), [["a", true], ["b", false], ["c", false]]);
  assert.strictEqual(doc.apps[0].manifest.private_repo, undefined);
  assert.strictEqual(doc.apps[0].release.tag_name, "v0.10.0");
  assert.strictEqual(doc.apps[1].manifest, undefined);
  assert.strictEqual(problems.length, 1);
  assert.ok(!JSON.stringify(doc).includes("O/B"));
  assert.strictEqual(doc.apps[1].manifest_path, "p/b.json");
});

test("a -Releases repo with no release yet: release null, not an error", async () => {
  const { doc, problems } = await build({ registry: [{ id: "a", manifest_path: "a.json" }], readManifest: () => ({ public_repo: "O/R", version: "1.0.0" }), releases: async () => null });
  assert.strictEqual(doc.apps[0].release, null); assert.strictEqual(problems.length, 0);
});

test("stable ignores generated_at", () => {
  assert.strictEqual(stable({ a: 1, generated_at: "x" }), stable({ a: 1, generated_at: "y" }));
});
