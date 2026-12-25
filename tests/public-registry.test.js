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

test("pre-releases: only with tests on, only when there is no full release, and marked", () => {
  const pre = [rel("command-center-v0.3.6-test.157", { prerelease: true }), rel("command-center-v0.3.6-test.158", { prerelease: true }), rel("command-center-v0.3.6-test.159", { draft: true, prerelease: true })];
  assert.strictEqual(newestPublicRelease(pre, "O/R", "command-center-v"), null); // default unchanged (registrar, publisher)
  const r = newestPublicRelease(pre, "O/R", "command-center-v", { tests: true });
  assert.strictEqual(r.tag_name, "command-center-v0.3.6-test.158"); // drafts still skipped
  assert.strictEqual(r.prerelease, true);
  const full = newestPublicRelease([...pre, rel("command-center-v0.3.5")], "O/R", "command-center-v", { tests: true });
  assert.strictEqual(full.tag_name, "command-center-v0.3.5"); // a full release always wins
  assert.strictEqual(full.prerelease, undefined);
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

// ---------------------------------------------------------------- icons (Zee Dec 20 2026: each app's own icon)
const fs = require("fs"), os = require("os"), path = require("path");
const { iconSource } = require("../scripts/public-registry.js");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pr-icons-"));
const relOf = (tag) => ({ repo: "O/App-Releases", tag_name: tag, assets: [] });

test("icons: the manifest's Vault file first (also from git when the sparse checkout left it out), then the release, else none with the reason", async () => {
  const vault = tmp(), out = tmp(); fs.mkdirSync(path.join(out, "icons"));
  fs.mkdirSync(path.join(vault, "programs/a/assets"), { recursive: true }); fs.writeFileSync(path.join(vault, "programs/a/assets/icon.png"), "A-PNG");
  const reads = [];
  const icons = iconSource({ vault, out, repo: "Z/sw", branch: "registry", log: () => {},
    gitShow: (v, p) => (p === "games/g/icon.png" ? Buffer.from("G-PNG") : null),
    fromRelease: async (rel) => { reads.push(rel.tag_name); return rel.tag_name === "v2" ? { ext: ".png", data: Buffer.from("R-PNG"), w: 256, asset: "R-Setup.exe" } : rel.tag_name === "v9" ? { generic: "Electron's default icon", asset: "x.zip" } : null; } });
  const a = await icons.url("a", { icon: "assets/icon.png", vault_path: "programs/a/" }, relOf("v2"));
  assert.strictEqual(a.source, "manifest"); assert.match(a.url, /^https:\/\/raw\.githubusercontent\.com\/Z\/sw\/registry\/icons\/a\.png\?v=[0-9a-f]{12}$/);
  assert.strictEqual(fs.readFileSync(path.join(out, "icons/a.png"), "utf8"), "A-PNG");
  const g = await icons.url("g", { icon: "icon.png", vault_path: "games/g" }, null);
  assert.strictEqual(g.source, "manifest"); assert.strictEqual(fs.readFileSync(path.join(out, "icons/g.png"), "utf8"), "G-PNG");
  // The manifest names a file that is not in the Vault (it lives in the app's own repo): the release's icon is used.
  const r = await icons.url("r", { icon: "assets/icon.png", vault_path: "programs/r/" }, relOf("v2"));
  assert.strictEqual(r.source, "release"); assert.strictEqual(fs.readFileSync(path.join(out, "icons/r.png"), "utf8"), "R-PNG");
  // Only a stand-in in the release, or no release at all: no icon, and the reason.
  const e = await icons.url("e", {}, relOf("v9"));
  assert.match(e.note, /only Electron's default icon \(x\.zip\), not an icon of its own/);
  const n = await icons.url("n", { icon: "assets/icon.png", vault_path: "programs/n/" }, null);
  assert.match(n.note, /names assets\/icon\.png, which is not in the Vault folder programs\/n\/; no public release/);
  assert.deepStrictEqual(reads, ["v2", "v9"]);
  icons.save({ apps: [{ id: "a", icon_url: a.url }, { id: "g", icon_url: g.url }, { id: "r", icon_url: r.url }] });
  // Next run: the same release is NOT read again; a new release is.
  const reads2 = [];
  const again = iconSource({ vault, out, repo: "Z/sw", branch: "registry", log: () => {}, gitShow: () => null, fromRelease: async (rel) => { reads2.push(rel.tag_name); return { ext: ".png", data: Buffer.from("R3"), w: 256, asset: "s.exe" }; } });
  const r2 = await again.url("r", { icon: "assets/icon.png", vault_path: "programs/r/" }, relOf("v2"));
  assert.strictEqual(r2.url, r.url); assert.strictEqual(r2.source, "release");
  const e2 = await again.url("e", {}, relOf("v9")); assert.match(e2.note, /Electron's default icon/);
  assert.deepStrictEqual(reads2, []);
  const r3 = await again.url("r", { icon: "assets/icon.png", vault_path: "programs/r/" }, relOf("v3"));
  assert.deepStrictEqual(reads2, ["v3"]); assert.notStrictEqual(r3.url, r.url);
  again.save({ apps: [{ id: "r", icon_url: r3.url }] });
  assert.deepStrictEqual(fs.readdirSync(path.join(out, "icons")).sort(), ["r.png", "sources.json"]); // icons no app names any more are removed
});

test("build: icon_url + icon_source per public app; icon_note says why when there is none", async () => {
  const { doc } = await build({
    registry: [{ id: "a", manifest_path: "a.json" }, { id: "b", manifest_path: "b.json" }],
    readManifest: (p) => ({ public_repo: "O/R", version: "1.0.0", id: p[0] }), releases: async () => [rel("v1.0.0")],
    iconUrl: async (id, m, release) => { assert.strictEqual(release.tag_name, "v1.0.0"); return id === "a" ? { url: "https://raw.githubusercontent.com/Z/sw/registry/icons/a.png?v=1", source: "release" } : { note: "no icon in the manifest and none in a public release" }; },
  });
  assert.deepStrictEqual(doc.apps.map((a) => [a.id, a.icon_source, a.icon_url || null, a.icon_note || null]), [
    ["a", "release", "https://raw.githubusercontent.com/Z/sw/registry/icons/a.png?v=1", null],
    ["b", "none", null, "no icon in the manifest and none in a public release"]]);
});

test("a portable -win-x64.zip is the Windows download (Arcana Suite v0.1.0, Dec 25 2026)", () => {
  const { downloadsOf } = require("../scripts/public-registry.js");
  const a = (name) => ({ name, browser_download_url: `https://x/${name}` });
  assert.deepStrictEqual(downloadsOf({ assets: [a("Arcana-Suite-0.1.0-win-x64.zip")] }, "0.1.0"), { windows: "https://x/Arcana-Suite-0.1.0-win-x64.zip" });
  // A library's tarball is its one download (PerfectCore 0.1.0 failed the read-back gate without it); apps never get one.
  const lib = { assets: [a("perfectcore-0.1.0.tgz"), a("perfectcore-0.1.0-schema-docs.zip"), a("SHA256SUMS")] };
  assert.deepStrictEqual(downloadsOf(lib, "0.1.0", "library"), { library: "https://x/perfectcore-0.1.0.tgz" });
  assert.deepStrictEqual(downloadsOf(lib, "0.1.0", "electron"), {});
});
