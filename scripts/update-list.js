// One reader for every ZeeCreations program's update list (docs/update-list.md). No packages, no network, writes nothing.
//
//   read(buf, { sig, key, app, version, repo, platform, arch }) -> { app, version, platform, arch, keep, fresh, files }
//       files: [{ path, size, mode?, parts: [{ sha256, size, url }] } | { path, link }]
//   missing(list, dir) -> { parts, bytes }      what an update of the program in `dir` has to download
//
// `version` is the release the list was asked for. An older list is signed just as well, so without it an old one would pass.
// The signature comes first: nothing in a list is looked at before the pinned public key has accepted its exact bytes.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/** The central publisher's key (feed-sign.js signs with it). Public. */
const CENTRAL_KEY = "GlnE0Kh+l0hls9aY3DI+aO+t9yITL/1DMwbwc9hGJ10=";
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const SYSTEM = { win: "windows", win32: "windows", windows: "windows", mac: "macos", darwin: "macos", macos: "macos" };
const SAFE = /^(?!\/)(?!.*(^|\/)\.{0,2}(\/|$))[^\\:\0-\x1f]+$/;

/** A key as 32 raw bytes or as SPKI DER, both base64. */
function signedBy(buf, sig, key) {
  try {
    const raw = Buffer.from(key, "base64");
    const der = raw.length === 32 ? Buffer.concat([SPKI, raw]) : raw;
    return crypto.verify(null, buf, crypto.createPublicKey({ key: der, format: "der", type: "spki" }), Buffer.from(String(sig).trim(), "base64"));
  } catch { return false; }
}

/** "win", "win32", "win-x64", "mac-arm64", … -> { platform: "windows" | "macos", arch or null } */
function system(l) {
  const [name, arch] = String(l.platform || l.part || "").split("-");
  return { platform: SYSTEM[name] || null, arch: l.arch || arch || null };
}

function read(buf, { sig, key = CENTRAL_KEY, app, version, repo, platform, arch = null }) {
  if (!/^\d+\.\d+\.\d+$/.test(version || "")) throw new Error("read() needs the version of the release this list came from");
  let text = buf, l;
  try { l = JSON.parse(buf.toString("utf8")); } catch { throw new Error("the update list is not JSON"); }
  // Avatar OS (KiD.17) carries its own signature around the list, made with its own key.
  if (l && l.schema === 2 && l.alg === "ed25519" && typeof l.payload === "string") { text = Buffer.from(l.payload, "utf8"); sig = l.sig; }
  if (!sig || !signedBy(text, sig, key)) throw new Error("the update list is not signed with this program's key");
  if (text !== buf) l = JSON.parse(l.payload);

  if (l.app !== undefined ? l.app !== app : text === buf) throw new Error(`the update list is for ${l.app}, not ${app}`);
  const at = system(l);
  if (at.platform !== platform || (arch && at.arch && at.arch !== arch)) throw new Error(`the update list is for ${at.platform} ${at.arch || ""}, not ${platform} ${arch || ""}`);
  if (l.version !== version) throw new Error(`the update list is for version ${l.version}, not ${version}`);
  if (!Array.isArray(l.files) || !l.files.length) throw new Error("the update list has no files");

  const name = repo.split("/")[1];
  const homes = [repo, `arpeggi5150/${name}`].map((r) => `https://github.com/${r}/releases/download/`); // the address before the move
  const base = l.base || `${homes[0]}v${l.version}/`;
  if (!homes.some((h) => base === `${h}v${l.version}/`)) throw new Error("the update list names another download folder");

  const files = [], names = new Set();
  for (const f of l.files) {
    if (!f || typeof f.path !== "string" || !SAFE.test(f.path)) throw new Error(`the update list has an unsafe path: ${String(f && f.path).slice(0, 80)}`);
    const last = files[files.length - 1], more = last && last.path === f.path && last.parts && f.link === undefined;
    if (!more) { // Windows and Mac take "A" and "a" for the same file
      if (names.has(f.path.toLowerCase())) throw new Error(`the update list has ${f.path} twice`);
      names.add(f.path.toLowerCase());
    }
    if (f.link !== undefined) {
      const to = path.posix.normalize(path.posix.join(path.posix.dirname(f.path), String(f.link)));
      if (typeof f.link !== "string" || !f.link || f.link.startsWith("/") || to === ".." || to.startsWith("../")) throw new Error(`the update list has a link that leaves the program: ${f.path}`);
      files.push({ path: f.path, link: f.link }); continue;
    }
    if (!/^[0-9a-f]{64}$/.test(f.sha256 || "") || !Number.isInteger(f.size) || f.size < 0) throw new Error(`the update list has no checksum for ${f.path}`);
    const empty = f.sha256 === EMPTY && f.size === 0; // GitHub takes no empty files; whoever installs makes them
    const url = empty ? null : f.url || `${base}f-${f.sha256}`;
    if (url && !homes.some((h) => url.startsWith(h) && /^v?[\w.-]+\/f-[0-9a-f]{64}$/.test(url.slice(h.length)) && url.endsWith(f.sha256))) throw new Error(`the update list points outside its own releases: ${f.path}`);
    const part = { sha256: f.sha256, size: f.size, url };
    if (more) { last.parts.push(part); last.size += f.size; }
    else files.push({ path: f.path, size: f.size, ...(f.mode ? { mode: f.mode } : {}), parts: empty ? [] : [part] });
  }
  // A Mac program is full of links. A list without any can update an installed program, but can't build one from nothing.
  const fresh = at.platform !== "macos" || files.some((f) => f.link);
  return { app, version: l.version, ...at, keep: Array.isArray(l.keep) ? l.keep : [], fresh, files };
}

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
/** The parts of `list` that the program in `dir` doesn't have, each one once. */
function missing(list, dir) {
  const need = new Map(), have = new Set();
  for (const f of list.files) {
    if (!f.parts || !f.parts.length) continue;
    let fd = null; try { fd = fs.openSync(path.join(dir, ...f.path.split("/")), "r"); } catch { /* not there */ }
    let at = 0;
    try {
      for (const p of f.parts) {
        const b = Buffer.alloc(p.size);
        if (fd !== null && fs.readSync(fd, b, 0, p.size, at) === p.size && sha(b) === p.sha256) have.add(p.sha256); else need.set(p.sha256, p);
        at += p.size;
      }
    } finally { if (fd !== null) fs.closeSync(fd); }
  }
  for (const s of have) need.delete(s);
  const parts = [...need.values()];
  return { parts, bytes: parts.reduce((n, p) => n + p.size, 0) };
}

module.exports = { read, missing, CENTRAL_KEY };
