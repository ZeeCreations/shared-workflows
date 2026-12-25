"use strict";
// electron-builder's winCodeSign tools (rcedit), unpacked so that a runner service account can use them.
// Why (Money Grows, Dec 25 2026): electron-builder unpacks winCodeSign-2.6.0 itself on first use, and that archive holds
// macOS symlinks. A runner service running as a Windows service account (NetworkService) may not create symlinks, so
// the unpack fails ("A required privilege is not held by the client") and the Windows installer build stops before it
// can write the exe's name and icon. Here the same archive, checked against its pinned hash, is unpacked once per PC
// account without its macOS folder, into the exact cache folder electron-builder reads, so electron-builder finds it and
// never unpacks it again. Nothing is installed and no administrator is needed.
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");
const { SEVEN } = require("./windows-tools.js");

const WIN_CODE_SIGN = {
  name: "winCodeSign-2.6.0", check: "rcedit-x64.exe",
  url: "https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z",
  sha256: "cdaec7154dda7cc31f88d886e2489379a0625a737d610b5ae7f62a12f16743a4",
};
const real = {
  run: (exe, args) => execFileSync(exe, args, { encoding: "utf8", stdio: "pipe", windowsHide: true, maxBuffer: 1 << 26 }),
  get: async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`); return Buffer.from(await r.arrayBuffer()); },
  tar: "C:\\Windows\\System32\\tar.exe",
};

async function download(io, t) {
  const data = await io.get(t.url), got = crypto.createHash("sha256").update(data).digest("hex");
  if (got !== t.sha256) throw new Error(`${t.name}: the download does not match its pinned hash (${got})`);
  return data;
}

/** electron-builder's cache folder: ELECTRON_BUILDER_CACHE, else %LOCALAPPDATA%\electron-builder\Cache. Pure. */
function cacheDir(env) {
  return env.ELECTRON_BUILDER_CACHE || path.join(env.LOCALAPPDATA || "", "electron-builder", "Cache");
}

async function main({ env = process.env, io = real, log = console.log, platform = process.platform, tool = WIN_CODE_SIGN, seven = SEVEN } = {}) {
  if (platform !== "win32") { log("electron-signing-tools: not Windows, nothing to do"); return null; }
  const home = path.join(cacheDir(env), "winCodeSign", tool.name);
  if (fs.existsSync(path.join(home, tool.check))) { log(`${tool.name}: already unpacked in ${home}`); return home; }
  const temp = fs.mkdtempSync(path.join(env.RUNNER_TEMP || require("node:os").tmpdir(), "est-")), making = `${home}.making-${process.pid}`;
  try {
    // 7-Zip from its npm package (pinned, the same copy windows-tools uses): Windows' own tar cannot skip one folder of a .7z.
    const plain = path.join(temp, "7zip.tar"); fs.writeFileSync(plain, zlib.gunzipSync(await download(io, seven)));
    io.run(io.tar, ["-xf", plain, "-C", temp]);
    const za = path.join(temp, "package", "win", "x64", "7za.exe"), archive = path.join(temp, `${tool.name}.7z`);
    fs.writeFileSync(archive, await download(io, tool));
    fs.mkdirSync(making, { recursive: true });
    io.run(za, ["x", "-y", "-bd", `-o${making}`, archive, "-xr!darwin"]);
    if (!fs.existsSync(path.join(making, tool.check))) throw new Error(`${tool.name} has no ${tool.check} after unpacking`);
    // Two runners of one account may get here together: the first to finish wins, the other uses that copy.
    try { fs.renameSync(making, home); } catch { if (!fs.existsSync(path.join(home, tool.check))) throw new Error(`${tool.name} could not be put in ${home}`); }
  } finally { fs.rmSync(making, { recursive: true, force: true }); fs.rmSync(temp, { recursive: true, force: true }); }
  log(`${tool.name}: unpacked once for this account in ${home} (macOS folder left out)`);
  return home;
}

module.exports = { main, cacheDir, WIN_CODE_SIGN };
