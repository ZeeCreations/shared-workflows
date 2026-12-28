// node --test tests/manifest-downloads.test.js  (no network)
const test = require("node:test");
const assert = require("node:assert");
const { Readable } = require("stream");
const crypto = require("crypto");
const { downloadKey, assetList, applyDownloads, checkDownloads, sumOf } = require("../scripts/manifest-downloads");

const REPO = "ZeeCreations/Batcave-Security-AI-Releases";
const old = () => ({
  version: "0.4.0",
  downloads: {
    release_page: `https://github.com/${REPO}/releases/tag/v0.4.0`,
    windows: `https://github.com/${REPO}/releases/download/v0.4.0/Batcave-Security-AI-0.4.0-Setup.exe`,
    mac_arm64: `https://github.com/${REPO}/releases/download/v0.4.0/Batcave-Security-AI-0.4.0-arm64.dmg`,
    mac_x64: `https://github.com/${REPO}/releases/download/v0.4.0/Batcave-Security-AI-0.4.0-x64.dmg`,
  },
  checksums: { windows: { bytes: 1, sha256: "a".repeat(64) }, mac_arm64: { bytes: 1, sha256: "b".repeat(64) }, mac_x64: { bytes: 1, sha256: "c".repeat(64) } },
});

test("installer names map to manifest keys", () => {
  assert.equal(downloadKey("Batcave-Security-AI-0.5.0-Setup.exe"), "windows");
  assert.equal(downloadKey("Batcave-Security-AI-0.5.0-arm64.dmg"), "mac_arm64");
  assert.equal(downloadKey("Batcave-Security-AI-0.5.0-x64.dmg"), "mac_x64");
  assert.equal(downloadKey("Web-AI-Hub-1.0.0.dmg"), "mac");
  assert.equal(downloadKey("manifest-win.json"), null);
});

test("asset list fills {version}, splits extras, drops repeats", () => {
  assert.deepEqual(assetList("A-{version}-arm64.dmg", "A-{version}-x64.dmg, A-{version}-arm64.dmg", "0.5.0"), ["A-0.5.0-arm64.dmg", "A-0.5.0-x64.dmg"]);
});

test("a manifest left at the old links FAILS the gate", () => {
  const m = old(); m.version = "0.5.0";
  const r = checkDownloads(m, { releasesRepo: REPO, version: "0.5.0", assets: ["Batcave-Security-AI-0.5.0-Setup.exe"] });
  assert.ok(r.some((x) => !x.ok && x.label === "manifest downloads.windows"));
  assert.ok(r.some((x) => !x.ok && x.label === "manifest downloads.release_page"));
  assert.ok(r.some((x) => !x.ok && x.label === "manifest checksums.windows"));
});

test("register writes this version's links + checksums, then the gate passes", () => {
  const m = old(); m.version = "0.5.0";
  const assets = ["Batcave-Security-AI-0.5.0-arm64.dmg", "Batcave-Security-AI-0.5.0-x64.dmg"];
  const sums = { [assets[0]]: { bytes: 10, sha256: "d".repeat(64) }, [assets[1]]: { bytes: 11, sha256: "e".repeat(64) } };
  const ch = applyDownloads(m, { releasesRepo: REPO, version: "0.5.0", assets, sums });
  assert.ok(ch.length >= 5);
  assert.equal(m.downloads.mac_x64, `https://github.com/${REPO}/releases/download/v0.5.0/Batcave-Security-AI-0.5.0-x64.dmg`);
  assert.deepEqual(m.checksums.mac_arm64, { bytes: 10, sha256: "d".repeat(64), file: assets[0] });
  assert.ok(m.downloads.windows.includes("v0.4.0"), "a platform not in this call is left for its own register call");
  const r = checkDownloads(m, { releasesRepo: REPO, version: "0.5.0", assets });
  assert.ok(r.length && r.every((x) => x.ok), JSON.stringify(r.filter((x) => !x.ok)));
});

test("apps without downloads/checksums are not touched and not gated", () => {
  const m = { version: "1.0.0" };
  assert.deepEqual(applyDownloads(m, { releasesRepo: REPO, version: "1.0.0", assets: ["X-1.0.0.exe"] }), []);
  assert.deepEqual(m, { version: "1.0.0" });
  assert.deepEqual(checkDownloads(m, { releasesRepo: REPO, version: "1.0.0", assets: ["X-1.0.0.exe"] }), []);
});

test("sumOf streams size + SHA-256", async () => {
  const buf = Buffer.from("installer bytes");
  const fake = async () => ({ ok: true, status: 200, body: Readable.from([buf.subarray(0, 5), buf.subarray(5)]) });
  const s = await sumOf("https://x/y", { fetchImpl: fake });
  assert.equal(s.bytes, buf.length);
  assert.equal(s.sha256, crypto.createHash("sha256").update(buf).digest("hex"));
});

test("a VST3 plugin package zip is the Windows download; its CLAP zip is not (SolPlugs v0.1.1, Dec 28 2026)", () => {
  const { WIN_ZIP, downloadKey } = require("../scripts/manifest-downloads");
  assert.strictEqual(downloadKey("solplugs-0.1.1-windows-x64-vst3.zip"), "windows");
  assert.ok(WIN_ZIP.test("solplugs-0.1.1-windows-x64-vst3.zip"));
  assert.ok(!WIN_ZIP.test("solplugs-0.1.1-windows-x64-clap.zip"));
  assert.ok(!WIN_ZIP.test("Song-Sense-1.0.1-VST3.zip"));
});
