const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");
const crypto = require("crypto");
const { checkTag, checkWebBuild } = require("../scripts/web-redeploy.js");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const rel = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, assets: [], ...extra });
const m = { public_repo: "ZeeCreations/X-Releases", version: "0.2.1" };

test("redeploy guard: the newest public, registered release passes", () => {
  const r = checkTag({ tag: "v0.2.1", releases: [rel("v0.2.0"), rel("v0.2.1"), rel("v0.1.0")], manifest: m });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.version, "0.2.1");
});

test("redeploy guard: an older release is refused when a newer one is public", () => {
  const r = checkTag({ tag: "v0.2.0", releases: [rel("v0.2.0"), rel("v0.2.1")], manifest: { ...m, version: "0.2.0" } });
  assert.strictEqual(r.ok, false);
  assert.match(r.why, /newer public releases \(v0\.2\.1\)/);
});

test("redeploy guard: drafts and pre-releases neither count as the target nor as newer", () => {
  assert.strictEqual(checkTag({ tag: "v0.2.1", releases: [rel("v0.2.1"), rel("v0.3.0", { draft: true }), rel("v0.3.1", { prerelease: true })], manifest: m }).ok, true);
  assert.match(checkTag({ tag: "v0.2.1", releases: [rel("v0.2.1", { draft: true })], manifest: m }).why, /not a public release/);
});

test("redeploy guard: the Vault manifest must be registered at that version", () => {
  assert.match(checkTag({ tag: "v0.2.1", releases: [rel("v0.2.1")], manifest: { ...m, version: "0.2.0" } }).why, /registered at 0\.2\.0/);
});

// A minimal stored (method 0) zip with the given files.
function zip(files) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name), crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, n, data); centrals.push(c, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

test("redeploy guard: the web zip must match web-manifest.json and SHA256SUMS-web.txt file by file", () => {
  const files = [["index.html", Buffer.from("<html>")], ["app.js", Buffer.from("x=1")]];
  const z = zip(files);
  const wm = { zip: { name: "X-0.2.1-web.zip", sha256: sha(z) }, hosting: { headers: [{ source: "**", headers: [] }] }, files: files.map(([p, d]) => ({ path: p, size: d.length, sha256: sha(d) })) };
  const sums = `${sha(z)} *X-0.2.1-web.zip\n`;
  const ok = checkWebBuild({ zipName: "X-0.2.1-web.zip", zipBuf: z, webManifest: wm, sums });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.files.length, 2);
  assert.match(checkWebBuild({ zipName: "X-0.2.1-web.zip", zipBuf: z, webManifest: wm, sums: "" }).why, /SHA256SUMS-web/);
  const bad = { ...wm, files: [{ ...wm.files[0], sha256: "0".repeat(64) }, wm.files[1]] };
  assert.match(checkWebBuild({ zipName: "X-0.2.1-web.zip", zipBuf: z, webManifest: bad, sums }).why, /index\.html does not match/);
  assert.match(checkWebBuild({ zipName: "X-0.2.1-web.zip", zipBuf: z, webManifest: { ...wm, zip: { ...wm.zip, sha256: "1".repeat(64) } }, sums }).why, /does not match web-manifest/);
});
