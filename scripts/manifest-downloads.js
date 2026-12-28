// Download links + checksums inside an app manifest (Batcave v0.5.0 pipeline switch, Dec 13 2026).
//
// Before this, register.js set manifest.version but left manifest.downloads pointing at the OLD release, so a
// manifest could say 0.5.0 and still hand out the 0.4.0 installer. Now register.js writes the links (and the size +
// SHA-256, when the manifest keeps checksums) for every asset it was given, and gate.js fails the run when they do
// not match this version. Apps whose manifest has no "downloads" / "checksums" object are not touched.
//
// Plain CommonJS, no dependencies.
const crypto = require("crypto");

/** A portable Windows build: -windows.zip, -win.zip, -win-x64.zip, -win-arm64.zip. The one rule for the Registrar, the
 *  manifest links and the public registry. */
// A VST3 plugin package (SolPlugs: <name>-<version>-windows-x64-vst3.zip) counts as the Windows download too (Dec 28 2026,
// SolPlugs v0.1.1: "its release has no installer the Registrar knows"). The CLAP zip beside it is not picked.
const WIN_ZIP = /-win(dows)?(-x64|-arm64)?(-vst3)?\.zip$/i;

/** Which manifest key an installer name belongs to. null = not an installer we know. */
function downloadKey(asset) {
  const a = String(asset || "").toLowerCase();
  if (/\.(exe|msi|msix)$/.test(a) || WIN_ZIP.test(a)) return "windows";
  if (/\.(dmg|pkg)$/.test(a) || /mac.*\.zip$/.test(a)) {
    if (/arm64|aarch64|apple-?silicon/.test(a)) return "mac_arm64";
    if (/x64|x86_64|intel/.test(a)) return "mac_x64";
    return "mac";
  }
  if (/\.(appimage|deb|rpm)$/.test(a)) return "linux";
  // A library (kind "library", e.g. PerfectCore): the versioned package tarball is its one download.
  if (/\.tgz$/.test(a)) return "library";
  return null;
}

/** Release page + file links. tag defaults to the plain v<version>; source-versioned apps pass their own (Kami Garden:
 *  kami-garden-v<version>, Dec 21 2026). */
function releaseUrls(releasesRepo, version, tag = `v${version}`) {
  const base = `https://github.com/${releasesRepo}/releases`;
  return { page: `${base}/tag/${tag}`, file: (name) => `${base}/download/${tag}/${name}` };
}

/** Asset names from ASSET_NAME + EXTRA_ASSETS (comma or newline separated), {version} filled in, no repeats. */
function assetList(main, extra, version) {
  const out = [];
  for (const raw of [main, ...String(extra || "").split(/[,\n]/)]) {
    const n = String(raw || "").trim().replaceAll("{version}", version);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Write this version's links (and checksums, when given) into the manifest. Returns the list of changes.
 * @param {object} manifest   changed in place
 * @param {{releasesRepo:string, version:string, assets:string[], sums?:Object<string,{bytes:number, sha256:string}>}} o
 */
function applyDownloads(manifest, { releasesRepo, version, tag, assets, sums = {} }) {
  const changes = [];
  if (!releasesRepo) return changes;
  const u = releaseUrls(releasesRepo, version, tag);
  if (manifest.downloads && typeof manifest.downloads === "object") {
    if ("release_page" in manifest.downloads && manifest.downloads.release_page !== u.page) {
      manifest.downloads.release_page = u.page;
      changes.push(`downloads.release_page -> ${u.page}`);
    }
    for (const a of assets) {
      const k = downloadKey(a);
      if (!k) continue;
      if (manifest.downloads[k] !== u.file(a)) {
        manifest.downloads[k] = u.file(a);
        changes.push(`downloads.${k} -> ${a}`);
      }
    }
  }
  if (manifest.checksums && typeof manifest.checksums === "object") {
    for (const a of assets) {
      const k = downloadKey(a);
      if (!k || !sums[a]) continue;
      manifest.checksums[k] = { bytes: sums[a].bytes, sha256: sums[a].sha256, file: a };
      changes.push(`checksums.${k} -> ${sums[a].bytes} bytes ${sums[a].sha256.slice(0, 12)}…`);
    }
  }
  return changes;
}

/** Gate: the manifest's links (and checksum file names) must be this version's. Returns [{ok,label,detail}]. */
function checkDownloads(manifest, { releasesRepo, version, tag, assets }) {
  const out = [];
  if (!manifest || !releasesRepo) return out;
  const u = releaseUrls(releasesRepo, version, tag);
  const d = manifest.downloads;
  if (d && typeof d === "object") {
    if ("release_page" in d) out.push({ ok: d.release_page === u.page, label: "manifest downloads.release_page", detail: `manifest=${d.release_page} expected=${u.page}` });
    for (const a of assets) {
      const k = downloadKey(a);
      if (!k) continue;
      out.push({ ok: d[k] === u.file(a), label: `manifest downloads.${k}`, detail: `manifest=${d[k] || "(empty)"} expected=${u.file(a)}` });
    }
  }
  const c = manifest.checksums;
  if (c && typeof c === "object") {
    for (const a of assets) {
      const k = downloadKey(a);
      if (!k || !(k in c)) continue;
      const ok = c[k] && c[k].file === a && /^[0-9a-f]{64}$/.test(c[k].sha256 || "") && Number(c[k].bytes) > 0;
      out.push({ ok, label: `manifest checksums.${k}`, detail: `file=${(c[k] && c[k].file) || "(none, stale)"} expected=${a}` });
    }
  }
  return out;
}

/** Size + SHA-256 of a public release file, streamed (installers are ~200 MB). */
async function sumOf(url, { fetchImpl = fetch, tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetchImpl(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const h = crypto.createHash("sha256");
      let bytes = 0;
      for await (const chunk of res.body) { h.update(chunk); bytes += chunk.length; }
      return { bytes, sha256: h.digest("hex") };
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw last;
}

module.exports = { WIN_ZIP, downloadKey, releaseUrls, assetList, applyDownloads, checkDownloads, sumOf };
