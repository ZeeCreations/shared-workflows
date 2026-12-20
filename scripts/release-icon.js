"use strict";
// The app's own icon, read from its newest PUBLIC release file (Zee Dec 20 2026: "each app shows its accurate original
// icon from its manifest/feed, not a generic placeholder"). Used by public-registry.js when the manifest names no icon
// file in the Vault (most apps keep their icon in their own source repo, build/icon.*, which the registry cannot read).
// Only a few KB are read, with HTTP Range requests, never the whole installer:
//   Windows .exe: the PE resource section (RT_GROUP_ICON → RT_ICON, the first group = the exe's own icon), biggest image.
//   Mac .zip:     <Name>.app/Contents/Resources/*.icns from the zip's directory, the biggest PNG inside it.
// A generic stand-in (Electron's default icon, NSIS's default installer icon, the stock "download" setup icon) is NOT
// the app's icon: it is reported as generic and the app keeps the letter tile.
const zlib = require("node:zlib");
const crypto = require("node:crypto");

// sha256 of the extracted image bytes. Found Dec 20 2026 in the live releases (see the PR): Legal Case Manager's Mac zip
// (Electron default, 1024 px), Kami Garden Content Editor + Legal Case Manager Windows installers (NSIS default, 48 px),
// Song Sense + Homebrew Catalog Setup.exe (stock download-arrow setup icon, 256 px), Song Sense portable.exe (PyInstaller's
// default Python icon), Kami Garden Content Editor 2.0.0 .exe (stock installer icon, 32 px). Add a line here when a
// new stand-in turns up (the registry then reads every release again: the memo key carries GENERIC.size).
const GENERIC = new Map([
  ["3919b11194f130d310dfe08bdce2891c5b64f2703107f53a5a1cbc016fdb609f", "PyInstaller's default Python icon"],
  ["0b6e943dff6c52caad183b238f9c1ea01e74c288b9fdce4c78a589afc2000f9e", "a stock installer icon"],
  ["f9c359d4049912debb8906ce09c0e6aaf6b681387ed14338eaeff1a485856637", "Electron's default icon"],
  ["ffd2ef3dbabbd38ace0630c0a7cac30192719d4aaf2cd5c13be4d1e0e9dcfd98", "the NSIS installer's default icon"],
  ["463eae02434b126bc01fc4aa5b1efd88fcb53313b05d180a199bfe064273cefd", "a stock setup (download arrow) icon"],
]);
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

async function range(url, start, end, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end}` }, redirect: "follow" });
  if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (res.status === 200) return buf.subarray(start, end + 1); // server ignored Range (tests / small files)
  return buf;
}
async function size(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { Range: "bytes=0-0" }, redirect: "follow" });
  const cr = res.headers.get("content-range"); await res.arrayBuffer().catch(() => {});
  const m = /\/(\d+)$/.exec(cr || ""); if (m) return Number(m[1]);
  throw new Error("no size");
}

// ---------------------------------------------------------------- PE (.exe)
async function iconFromExe(url, fetchImpl = fetch) {
  const head = await range(url, 0, 4095, fetchImpl);
  if (head.readUInt16LE(0) !== 0x5a4d) throw new Error("not an exe");
  const pe = head.readUInt32LE(0x3c);
  if (head.readUInt32LE(pe) !== 0x4550) throw new Error("no PE header");
  const nsec = head.readUInt16LE(pe + 6), optSize = head.readUInt16LE(pe + 20), opt = pe + 24;
  const magic = head.readUInt16LE(opt), dd = opt + (magic === 0x20b ? 112 : 96);
  const rsrcRva = head.readUInt32LE(dd + 2 * 8), rsrcSize = head.readUInt32LE(dd + 2 * 8 + 4);
  if (!rsrcRva) return null;
  let sec = null;
  for (let i = 0, o = opt + optSize; i < nsec; i++, o += 40) {
    const va = head.readUInt32LE(o + 12), vs = Math.max(head.readUInt32LE(o + 8), head.readUInt32LE(o + 16)), raw = head.readUInt32LE(o + 20);
    if (rsrcRva >= va && rsrcRva < va + vs) sec = { va, raw, len: head.readUInt32LE(o + 16) };
  }
  if (!sec || sec.len > 64 * 1024 * 1024) throw new Error("no resource section");
  const r = await range(url, sec.raw, sec.raw + sec.len - 1, fetchImpl);
  const at = (rva) => rva - sec.va; // rva → offset in r
  const dir = (off) => { const n = r.readUInt16LE(off + 12) + r.readUInt16LE(off + 14), out = []; for (let i = 0; i < n; i++) { const e = off + 16 + i * 8; const id = r.readUInt32LE(e), to = r.readUInt32LE(e + 4); out.push({ id: id & 0x80000000 ? null : id, sub: !!(to & 0x80000000), off: to & 0x7fffffff }); } return out; };
  const leaf = (e) => { let x = e; while (x.sub) x = dir(x.off)[0]; const rva = r.readUInt32LE(x.off), len = r.readUInt32LE(x.off + 4); return r.subarray(at(rva), at(rva) + len); };
  const top = dir(0);
  const icons = new Map();
  const rtIcon = top.find((e) => e.id === 3), rtGroup = top.find((e) => e.id === 14);
  if (!rtIcon || !rtGroup) return null;
  for (const e of dir(rtIcon.off)) icons.set(e.id, leaf(e));
  const group = leaf(dir(rtGroup.off)[0]); // the first icon group = the exe's own icon
  const count = group.readUInt16LE(4); let best = null;
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 14, w = group[o] || 256, h = group[o + 1] || 256, bpp = group.readUInt16LE(o + 6), id = group.readUInt16LE(o + 12);
    const data = icons.get(id); if (!data) continue;
    const score = w * h * 64 + bpp;
    if (!best || score > best.score) best = { w, h, bpp, data, score };
  }
  if (!best) return null;
  if (best.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: ".png", data: best.data, w: best.w };
  // A DIB image: wrap it as a one-image .ico file.
  const hdr = Buffer.alloc(22); hdr.writeUInt16LE(1, 2); hdr.writeUInt16LE(1, 4);
  hdr[6] = best.w >= 256 ? 0 : best.w; hdr[7] = best.h >= 256 ? 0 : best.h; hdr.writeUInt16LE(1, 10); hdr.writeUInt16LE(best.bpp, 12); hdr.writeUInt32LE(best.data.length, 14); hdr.writeUInt32LE(22, 18);
  return { ext: ".ico", data: Buffer.concat([hdr, best.data]), w: best.w };
}

// ---------------------------------------------------------------- zip (.app inside)
async function iconFromZip(url, fetchImpl = fetch) {
  const total = await size(url, fetchImpl);
  const tail = await range(url, Math.max(0, total - 65557), total - 1, fetchImpl);
  let e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (e < 0) throw new Error("no zip directory");
  let cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
  const z64 = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
  if (cdOff === 0xffffffff && z64 >= 0) { cdSize = Number(tail.readBigUInt64LE(z64 + 40)); cdOff = Number(tail.readBigUInt64LE(z64 + 48)); }
  const cd = await range(url, cdOff, cdOff + cdSize - 1, fetchImpl);
  const want = [];
  for (let o = 0; o + 46 <= cd.length && cd.readUInt32LE(o) === 0x02014b50;) {
    const method = cd.readUInt16LE(o + 10), csize = cd.readUInt32LE(o + 20), nlen = cd.readUInt16LE(o + 28), xlen = cd.readUInt16LE(o + 30), clen = cd.readUInt16LE(o + 32);
    let lho = cd.readUInt32LE(o + 42); const name = cd.subarray(o + 46, o + 46 + nlen).toString("utf8");
    if (lho === 0xffffffff) { const x = cd.subarray(o + 46 + nlen, o + 46 + nlen + xlen); for (let p = 0; p + 4 <= x.length;) { const id = x.readUInt16LE(p), l = x.readUInt16LE(p + 2); if (id === 1) { let q = p + 4; if (cd.readUInt32LE(o + 24) === 0xffffffff) q += 8; if (csize === 0xffffffff) q += 8; lho = Number(x.readBigUInt64LE(q)); } p += 4 + l; } }
    // The top-level app bundle's icon: <Name>.app/Contents/Resources/<file>.icns (not a helper app's).
    if (/^[^/]+\.app\/Contents\/Resources\/[^/]+\.icns$/.test(name)) want.push({ name, method, csize, lho });
    o += 46 + nlen + xlen + clen;
  }
  if (!want.length) return null;
  const f = want.find((w) => /\/(icon|AppIcon|electron)\.icns$/i.test(w.name)) || want[0];
  const lh = await range(url, f.lho, f.lho + 29, fetchImpl);
  const start = f.lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  const raw = await range(url, start, start + f.csize - 1, fetchImpl);
  const icns = f.method === 8 ? zlib.inflateRawSync(raw) : raw;
  return pngFromIcns(icns);
}
function pngFromIcns(b) {
  if (b.toString("latin1", 0, 4) !== "icns") return null;
  let best = null;
  for (let o = 8; o + 8 <= b.length;) {
    const type = b.toString("latin1", o, o + 4), len = b.readUInt32BE(o + 4); if (len < 8) break;
    const data = b.subarray(o + 8, o + len);
    if (data.subarray(0, 4).toString("latin1") === "\x89PNG" && (!best || data.length > best.data.length)) best = { ext: ".png", data, w: data.readUInt32BE(16), type };
    o += len;
  }
  return best;
}

// ---------------------------------------------------------------- one release
/** The release files to read, best first: the Windows installer, any other .exe, then a Mac .zip. Pure. */
function candidates(release) {
  const as = (release?.assets || []).filter((a) => a && a.browser_download_url && !/^f-/.test(a.name || "") && /^https:\/\/github\.com\//.test(a.browser_download_url));
  const exe = as.filter((a) => /\.exe$/i.test(a.name)).sort((a, b) => score(b.name) - score(a.name));
  const zip = as.filter((a) => /\.zip$/i.test(a.name) && !/(vst|clap|aax|au|source|src|portable)/i.test(a.name));
  return [...exe.map((a) => ({ kind: "exe", asset: a })), ...zip.map((a) => ({ kind: "zip", asset: a }))];
}
const score = (n) => (/setup|install/i.test(n) ? 3 : 0) + (/win|x64/i.test(n) ? 2 : 0) - (/portable|uninstall/i.test(n) ? 2 : 0);

/** → { ext, data, w, sha, asset } (the app's icon) | { generic: words, asset } | null (no icon in any file). Tries each
 *  candidate file in turn: a generic or missing icon in one file does not hide a real one in the next. */
async function iconFromRelease(release, { fetchImpl = fetch } = {}) {
  let generic = null;
  for (const c of candidates(release)) {
    let r = null;
    try { r = c.kind === "exe" ? await iconFromExe(c.asset.browser_download_url, fetchImpl) : await iconFromZip(c.asset.browser_download_url, fetchImpl); }
    catch { continue; } // an unreadable file: try the next one
    if (!r) continue;
    const sha = sha256(r.data);
    if (GENERIC.has(sha)) { generic ||= { generic: GENERIC.get(sha), asset: c.asset.name }; continue; }
    return { ...r, sha, asset: c.asset.name };
  }
  return generic;
}

module.exports = { iconFromExe, iconFromZip, pngFromIcns, iconFromRelease, candidates, GENERIC, sha256 };
if (require.main === module) (async () => {
  const [url, out] = process.argv.slice(2); // manual check: node scripts/release-icon.js <release file url> <out path without extension>
  const r = /\.zip$/i.test(url) ? await iconFromZip(url) : await iconFromExe(url);
  if (!r) { console.log("no icon"); return; }
  require("node:fs").writeFileSync(out + r.ext, r.data); console.log(out + r.ext, r.w, r.data.length, GENERIC.get(sha256(r.data)) || "");
})().catch((e) => { console.error(e); process.exit(1); });
