"use strict";
// Git Bash and the GitHub CLI for a Windows runner that has none, so a job can run on ANY of the build PCs and not only
// on the one where they were installed by hand (Software-Manager issue #82). First written for the Perfect apps
// (tools/ci-windows-tools.mjs); here once for every program.
// - An installed copy is used first and nothing is downloaded.
// - Otherwise one portable copy per PC, shared by all its runners: official release, checked against its pinned hash.
// - Nothing is installed, no setting is changed, no administrator is needed.
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");

const TOOLS = [
  { name: "Git Bash", dirs: ["bin", "usr/bin", "cmd"], exe: "bin/bash.exe", installed: "C:\\Program Files\\Git\\bin",
    url: "https://github.com/git-for-windows/git/releases/download/v2.47.1.windows.1/Git-2.47.1-64-bit.tar.bz2",
    sha256: "45d2bdc96712b0ab785c307461429cf5bd744227108805edaaec7517432db54c" },
  { name: "GitHub CLI", dirs: ["bin"], exe: "bin/gh.exe", installed: "C:\\Program Files\\GitHub CLI",
    url: "https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip",
    sha256: "da7eaeb29cd9251cc477402681efc72ac2283ced94e63a69c1e3bc9aca99eb9b" },
];
// Windows 10's own tar has no bzip2 (the i5): 7-Zip unpacks the Git archive there.
const SEVEN = { name: "7-Zip", url: "https://registry.npmjs.org/7zip-bin/-/7zip-bin-5.2.0.tgz", sha256: "04f9738ee00be8be53f5d06254a9e6e4b5117b17f8b74058477d870e62764a7d" };
const TAR = "C:\\Windows\\System32\\tar.exe";
const ROOM = 1.5e9; // the Git archive plus its unpacked folder, with some to spare

const real = {
  run: (exe, args) => execFileSync(exe, args, { encoding: "utf8", stdio: "pipe", windowsHide: true, maxBuffer: 1 << 28 }),
  get: async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`); return Buffer.from(await r.arrayBuffer()); },
  free: (dir) => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; },
  tar: TAR,
};

const lastLines = (e) => String((e && (e.stderr || e.message)) || e).trim().split("\n").slice(-2).join(" ");
const works = (io, exe) => { try { return io.run(exe, ["--version"]).split("\n")[0].trim() || "ok"; } catch { return null; } };

async function download(io, t) {
  const data = await io.get(t.url), got = crypto.createHash("sha256").update(data).digest("hex");
  if (got !== t.sha256) throw new Error(`${t.name}: the download does not match its pinned hash (${got})`);
  return data;
}

async function unpack(io, archive, to) {
  // tar may complain about a few links a service account may not make; whether the tool starts decides, not tar's answer.
  try { io.run(io.tar, ["-xf", archive, "-C", to]); return ""; } catch (e) { return lastLines(e); }
}

async function unpackWith7Zip(io, seven, archive, to, temp) {
  const dir = path.join(temp, "wt-7zip"); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  try {
    const plain = path.join(dir, "7zip.tar"); fs.writeFileSync(plain, zlib.gunzipSync(await download(io, seven)));
    io.run(io.tar, ["-xf", plain, "-C", dir]);
    const za = path.join(dir, "package", "win", "x64", "7za.exe"), x = (from, out) => { try { io.run(za, ["x", "-y", "-bd", `-o${out}`, from]); } catch (e) { return lastLines(e); } return ""; };
    return [x(archive, dir), x(path.join(dir, path.basename(archive, ".bz2")), to)].filter(Boolean).join(" ");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The first folder this account can write to: the PC's shared one, else this runner's own. */
function pickRoot(roots) {
  for (const r of roots.filter(Boolean)) {
    try { fs.mkdirSync(r, { recursive: true }); const f = path.join(r, `.w-${process.pid}`); fs.writeFileSync(f, ""); fs.rmSync(f); return r; } catch { /* the next one */ }
  }
  throw new Error("no folder on this PC can keep the tools");
}

async function provide(t, { env, io, log, roots, seven }) {
  const file = path.basename(t.exe);
  if (works(io, path.join(t.installed, file))) { log(`${t.name}: installed on this PC`); return [t.installed]; }
  const root = pickRoot(roots), id = t.sha256.slice(0, 16), home = path.join(root, id);
  for (const have of [home, path.join(env.RUNNER_TOOL_CACHE || root, "perfect-suite", id)]) {
    const v = works(io, path.join(have, t.exe));
    if (v) { log(`${t.name}: portable copy already on this PC, ${v}`); return t.dirs.map((d) => path.join(have, d)); }
  }
  const free = io.free(root);
  if (free < ROOM) throw new Error(`MACHINE-CAUSED: ${env.RUNNER_NAME || "this PC"} has ${(free / 1e9).toFixed(1)} GB free and ${t.name} needs ${(ROOM / 1e9).toFixed(1)}`);
  const t0 = Date.now(), making = `${home}.making-${env.RUNNER_NAME || "r"}-${process.pid}`, archive = path.join(env.RUNNER_TEMP, path.basename(t.url));
  try {
    fs.mkdirSync(making, { recursive: true }); fs.writeFileSync(archive, await download(io, t));
    let said = await unpack(io, archive, making);
    if (!works(io, path.join(making, t.exe)) && archive.endsWith(".bz2")) said = await unpackWith7Zip(io, seven, archive, making, env.RUNNER_TEMP);
    if (!works(io, path.join(making, t.exe))) throw new Error(`${t.name} does not start after unpacking. ${said}`);
    // Two runners on one PC may get here together: the first to finish wins, the other uses that copy.
    try { fs.renameSync(making, home); } catch (e) { if (!works(io, path.join(home, t.exe))) { fs.rmSync(home, { recursive: true, force: true }); fs.renameSync(making, home); } }
  } finally { fs.rmSync(making, { recursive: true, force: true }); fs.rmSync(archive, { force: true }); }
  log(`${t.name}: fetched once for this PC in ${Math.round((Date.now() - t0) / 1000)} s, ${works(io, path.join(home, t.exe))}`);
  return t.dirs.map((d) => path.join(home, d));
}

async function main({ env = process.env, io = real, log = console.log, tools = TOOLS, seven = SEVEN, platform = process.platform } = {}) {
  if (platform !== "win32") { log("windows-tools: not Windows, nothing to do"); return []; }
  const roots = [env.WINDOWS_TOOLS_ROOT || "C:\\sm-cache\\tools", env.RUNNER_TOOL_CACHE && path.join(env.RUNNER_TOOL_CACHE, "windows-tools")];
  const all = [];
  for (const t of tools) all.push(...await provide(t, { env, io, log, roots, seven }));
  // The runner puts the last line first on the PATH, so Git's own bin has to be written last: before Windows' bash (WSL).
  for (const d of [...all].reverse()) fs.appendFileSync(env.GITHUB_PATH, `${d}\n`);
  return all;
}

module.exports = { main, TOOLS, SEVEN };
