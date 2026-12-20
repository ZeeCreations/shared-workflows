// node --test tests/release-icon.test.js — the release-file icon reader on synthetic files, no network.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { iconFromExe, iconFromZip, pngFromIcns, iconFromRelease, candidates, GENERIC } = require("../scripts/release-icon.js");

const PNG = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]), Buffer.from([0, 0, 1, 0, 0, 0, 1, 0]), Buffer.alloc(n, 7)]);
const DIB = Buffer.alloc(40 + 16 * 16 * 4, 3); // a 16 px 32-bit image as stored in RT_ICON

/** A minimal PE32 file: one .rsrc section with an icon group of two images (16 px DIB, 256 px PNG) + junk after it. */
function makeExe(images) {
  const va = 0x1000, raw = 0x400;
  // resource tree: root → (3 RT_ICON, 14 RT_GROUP_ICON) → id → lang → data entry
  const parts = []; let off = 0;
  const dirAt = (n) => { const b = Buffer.alloc(16 + n * 8); b.writeUInt16LE(n, 14); return b; };
  const root = dirAt(2), iconDir = dirAt(images.length), groupDir = dirAt(1);
  const langs = [], datas = [], blobs = [];
  const layout = [root, iconDir, groupDir];
  for (let i = 0; i < images.length + 1; i++) { langs.push(dirAt(1)); datas.push(Buffer.alloc(16)); }
  const group = Buffer.alloc(6 + images.length * 14); group.writeUInt16LE(1, 2); group.writeUInt16LE(images.length, 4);
  images.forEach((im, i) => { const o = 6 + i * 14; group[o] = im.w >= 256 ? 0 : im.w; group[o + 1] = im.w >= 256 ? 0 : im.w; group.writeUInt16LE(32, o + 6); group.writeUInt32LE(im.data.length, o + 8); group.writeUInt16LE(i + 1, o + 12); });
  const all = [...layout, ...langs, ...datas]; const pos = new Map(); for (const b of all) { pos.set(b, off); off += b.length; }
  const blobAt = []; for (const b of [...images.map((x) => x.data), group]) { blobAt.push(off); blobs.push(b); off += b.length; }
  const sub = (b) => (0x80000000 | pos.get(b)) >>> 0;
  root.writeUInt32LE(3, 16); root.writeUInt32LE(sub(iconDir), 20); root.writeUInt32LE(14, 24); root.writeUInt32LE(sub(groupDir), 28);
  images.forEach((_, i) => { iconDir.writeUInt32LE(i + 1, 16 + i * 8); iconDir.writeUInt32LE(sub(langs[i]), 20 + i * 8); });
  groupDir.writeUInt32LE(1, 16); groupDir.writeUInt32LE(sub(langs[images.length]), 20);
  langs.forEach((l, i) => { l.writeUInt32LE(1033, 16); l.writeUInt32LE(pos.get(datas[i]), 20); datas[i].writeUInt32LE(va + blobAt[i], 0); datas[i].writeUInt32LE(blobs[i].length, 4); });
  const rsrc = Buffer.concat([...all, ...blobs]);
  const head = Buffer.alloc(raw); head.writeUInt16LE(0x5a4d, 0); head.writeUInt32LE(0x40, 0x3c); head.writeUInt32LE(0x4550, 0x40);
  head.writeUInt16LE(1, 0x46); head.writeUInt16LE(224, 0x54); const opt = 0x58; head.writeUInt16LE(0x10b, opt);
  head.writeUInt32LE(va, opt + 96 + 16); head.writeUInt32LE(rsrc.length, opt + 96 + 20);
  const sec = opt + 224; head.write(".rsrc", sec); head.writeUInt32LE(rsrc.length, sec + 8); head.writeUInt32LE(va, sec + 12); head.writeUInt32LE(rsrc.length, sec + 16); head.writeUInt32LE(raw, sec + 20);
  return Buffer.concat([head, rsrc, Buffer.alloc(200000, 0xee)]); // the installer payload after it
}
/** A zip with stored + deflated entries, like a Mac .app zip. */
function makeZip(entries) {
  const locals = [], central = []; let off = 0;
  for (const [name, data, deflate] of entries) {
    const body = deflate ? zlib.deflateRawSync(data) : data, n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(deflate ? 8 : 0, 10); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, body); central.push(ch, n); off += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const icns = (pngs) => { const parts = pngs.map(([t, d]) => { const h = Buffer.alloc(8); h.write(t, 0, "latin1"); h.writeUInt32BE(d.length + 8, 4); return Buffer.concat([h, d]); }); const b = Buffer.concat(parts), h = Buffer.alloc(8); h.write("icns", 0, "latin1"); h.writeUInt32BE(b.length + 8, 4); return Buffer.concat([h, b]); };

/** A stand-in server: honours Range like GitHub's release downloads, and counts the bytes it sent. */
function server(files) {
  const s = { sent: 0, calls: 0 };
  s.fetch = async (url, o = {}) => {
    s.calls++;
    const f = files[url]; if (!f) return new Response("no", { status: 404 });
    const m = /bytes=(\d+)-(\d+)/.exec(o.headers?.Range || ""); if (!m) { s.sent += f.length; return new Response(f, { status: 200 }); }
    const a = Number(m[1]), b = Math.min(Number(m[2]), f.length - 1), part = f.subarray(a, b + 1); s.sent += part.length;
    return new Response(part, { status: 206, headers: { "content-range": `bytes ${a}-${b}/${f.length}` } });
  };
  return s;
}

test("exe: the biggest image of the exe's own icon group, read with ranges (never the whole file)", async () => {
  const big = PNG(300), exe = makeExe([{ w: 16, data: DIB }, { w: 256, data: big }]);
  const S = server({ "https://github.com/O/R/releases/download/v1/App-Setup.exe": exe });
  const r = await iconFromExe("https://github.com/O/R/releases/download/v1/App-Setup.exe", S.fetch);
  assert.strictEqual(r.ext, ".png"); assert.ok(r.data.equals(big)); assert.strictEqual(r.w, 256);
  assert.ok(S.sent < 20000, `sent ${S.sent} of ${exe.length}`);
});

test("exe: a DIB-only icon comes back as a one-image .ico", async () => {
  const S = server({ "u.exe": makeExe([{ w: 16, data: DIB }]) });
  const r = await iconFromExe("u.exe", S.fetch);
  assert.strictEqual(r.ext, ".ico"); assert.strictEqual(r.data.readUInt16LE(2), 1); assert.strictEqual(r.data.readUInt32LE(14), DIB.length); assert.ok(r.data.subarray(22).equals(DIB));
});

test("exe: not an exe → throws; no icon resources → null", async () => {
  await assert.rejects(iconFromExe("x", server({ x: Buffer.alloc(5000) }).fetch), /not an exe/);
});

test("zip: the top app bundle's .icns (not a helper's), biggest PNG inside", async () => {
  const small = PNG(50), large = PNG(900);
  const zip = makeZip([
    ["App.app/Contents/Frameworks/Helper.app/Contents/Resources/helper.icns", icns([["ic10", PNG(2000)]]), false],
    ["App.app/Contents/Resources/icon.icns", icns([["ic07", small], ["ic10", large]]), true],
    ["App.app/Contents/MacOS/App", Buffer.alloc(300000, 1), false],
  ]);
  const S = server({ "a.zip": zip });
  const r = await iconFromZip("a.zip", S.fetch);
  assert.strictEqual(r.ext, ".png"); assert.ok(r.data.equals(large)); assert.ok(S.sent < 100000, `sent ${S.sent} of ${zip.length}`);
  assert.strictEqual(pngFromIcns(Buffer.from("nope")), null);
});

test("release: installer first; a generic stand-in is skipped for the next file, and reported when nothing better exists", async () => {
  const real = PNG(120);
  const generic = PNG(10); // a stand-in stored as a PNG image, like the real ones
  const genericSha = crypto.createHash("sha256").update(generic).digest("hex");
  GENERIC.set(genericSha, "a test stand-in");
  try {
    const base = "https://github.com/O/R/releases/download/v1/";
    const rel = { tag_name: "v1", assets: [{ name: "f-" + "a".repeat(64), browser_download_url: base + "f" }, { name: "App-portable.exe", browser_download_url: base + "p.exe" }, { name: "App-Setup.exe", browser_download_url: base + "s.exe" }, { name: "App-mac.zip", browser_download_url: base + "m.zip" }] };
    assert.deepStrictEqual(candidates(rel).map((c) => c.asset.name), ["App-Setup.exe", "App-portable.exe", "App-mac.zip"]);
    // Setup.exe carries the stand-in (as a PNG image), portable.exe the real icon.
    const S = server({ [base + "s.exe"]: makeExe([{ w: 256, data: generic }]), [base + "p.exe"]: makeExe([{ w: 256, data: real }]) });
    const r = await iconFromRelease(rel, { fetchImpl: S.fetch });
    assert.strictEqual(r.asset, "App-portable.exe"); assert.ok(r.data.equals(real));
    // Only the stand-in anywhere → reported, never used.
    const S2 = server({ [base + "s.exe"]: makeExe([{ w: 256, data: generic }]) });
    const g = await iconFromRelease(rel, { fetchImpl: S2.fetch });
    assert.deepStrictEqual(g, { generic: "a test stand-in", asset: "App-Setup.exe" });
    // Nothing readable → null.
    assert.strictEqual(await iconFromRelease(rel, { fetchImpl: server({}).fetch }), null);
  } finally { GENERIC.delete(genericSha); }
});

test("the stand-ins found in the live releases are listed (Electron, NSIS, setup arrow, PyInstaller, stock installer)", () => {
  assert.ok(GENERIC.size >= 5);
  for (const w of ["Electron", "NSIS", "PyInstaller"]) assert.ok([...GENERIC.values()].some((v) => v.includes(w)), w);
});
