"use strict";
const test = require("node:test"), assert = require("node:assert"), crypto = require("node:crypto"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), zlib = require("node:zlib");
const { main, cacheDir, WIN_CODE_SIGN } = require("../scripts/electron-signing-tools.js");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
function pc({ bad = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "est-")), got = [], ran = [], said = [];
  const env = { LOCALAPPDATA: path.join(dir, "local"), RUNNER_TEMP: path.join(dir, "temp") };
  fs.mkdirSync(env.RUNNER_TEMP);
  const arc = Buffer.from("the archive"), sevenTgz = zlib.gzipSync(Buffer.from("seven"));
  const tool = { ...WIN_CODE_SIGN, url: "https://x/wcs.7z", sha256: bad ? "0".repeat(64) : sha(arc) };
  const seven = { name: "7-Zip", url: "https://x/7.tgz", sha256: sha(sevenTgz) };
  const io = {
    tar: "tar",
    get: async (url) => { got.push(url); return url === seven.url ? sevenTgz : arc; },
    run: (exe, args) => { ran.push([path.basename(exe), ...args]); if (exe !== "tar") { const out = args.find((a) => a.startsWith("-o")).slice(2); fs.writeFileSync(path.join(out, "rcedit-x64.exe"), "x"); } return ""; },
  };
  return { dir, env, got, ran, said, go: () => main({ env, io, tool, seven, log: (s) => said.push(s), platform: "win32" }) };
}

test("unpacked once into electron-builder's cache, without the macOS folder; the next run downloads nothing", async () => {
  const p = pc(); const home = await p.go();
  assert.equal(home, path.join(p.env.LOCALAPPDATA, "electron-builder", "Cache", "winCodeSign", "winCodeSign-2.6.0"));
  assert.ok(fs.existsSync(path.join(home, "rcedit-x64.exe")));
  assert.ok(p.ran.some((r) => r[0] === "7za.exe" && r.includes("-xr!darwin")));
  assert.deepEqual(fs.readdirSync(p.env.RUNNER_TEMP), []);
  await p.go(); assert.equal(p.got.length, 2); assert.match(p.said.at(-1), /already unpacked/);
});
test("a download that does not match its pinned hash is refused and nothing is left behind", async () => {
  const p = pc({ bad: true });
  await assert.rejects(p.go(), /pinned hash/);
  assert.ok(!fs.existsSync(path.join(cacheDir(p.env), "winCodeSign", "winCodeSign-2.6.0")));
});
test("ELECTRON_BUILDER_CACHE wins; not Windows does nothing", async () => {
  assert.equal(cacheDir({ ELECTRON_BUILDER_CACHE: "C:\\eb", LOCALAPPDATA: "C:\\L" }), "C:\\eb");
  assert.equal(await main({ platform: "linux", log: () => {} }), null);
});
