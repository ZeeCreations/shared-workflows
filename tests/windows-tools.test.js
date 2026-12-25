"use strict";
const test = require("node:test"), assert = require("node:assert"), crypto = require("node:crypto"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), zlib = require("node:zlib");
const { main, TOOLS, SEVEN } = require("../scripts/windows-tools.js");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
// A stand-in PC: "archives" are JSON lists of files; a tool starts when its file is there and says it is good.
function pc({ installed = [], bzip2 = true, free = 50e9, bad = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wt-")); const said = [], got = [];
  const env = { RUNNER_NAME: "PC-1", RUNNER_TEMP: path.join(dir, "temp"), RUNNER_TOOL_CACHE: path.join(dir, "tool"), GITHUB_PATH: path.join(dir, "path"), WINDOWS_TOOLS_ROOT: path.join(dir, "shared") };
  fs.mkdirSync(env.RUNNER_TEMP); fs.writeFileSync(env.GITHUB_PATH, "");
  const file = Buffer.from("the archive"), file2 = Buffer.from("the other archive");
  const tools = [
    { name: "Git Bash", dirs: ["bin", "usr/bin"], exe: "bin/bash.exe", installed: path.join(dir, "pf-git"), url: "https://x/Git.tar.bz2", sha256: bad ? "0".repeat(64) : sha(file) },
    { name: "GitHub CLI", dirs: ["bin"], exe: "bin/gh.exe", installed: path.join(dir, "pf-gh"), url: "https://x/gh.zip", sha256: sha(file2) },
  ];
  const seven = { name: "7-Zip", url: "https://x/7.tgz", sha256: sha(zlib.gzipSync(Buffer.from("seven"))) };
  const put = (root, exe) => { fs.mkdirSync(path.dirname(path.join(root, exe)), { recursive: true }); fs.writeFileSync(path.join(root, exe), "good"); };
  for (const t of tools) if (installed.includes(t.name)) put(t.installed, path.basename(t.exe));
  const io = {
    tar: "tar", free: () => free,
    get: async (url) => { got.push(url); return url === seven.url ? zlib.gzipSync(Buffer.from("seven")) : url.endsWith("gh.zip") ? file2 : file; },
    run: (exe, args) => {
      if (args[0] === "--version") { if (fs.readFileSync(exe, "utf8") !== "good") throw new Error("not good"); return "v1\nmore"; }
      if (exe === "tar") { if (args[1].endsWith(".bz2") && !bzip2) throw new Error("no bzip2"); put(args[3], args[1].endsWith("gh.zip") ? "bin/gh.exe" : "bin/bash.exe"); return ""; }
      put(args[3].slice(2), "bin/bash.exe"); return ""; // 7-Zip
    },
  };
  return { dir, env, tools, said, got, go: () => main({ env, io, tools, seven, log: (s) => said.push(s), platform: "win32" }), onPath: () => fs.readFileSync(env.GITHUB_PATH, "utf8").trim().split("\n") };
}

test("installed tools are used and nothing is downloaded", async () => {
  const p = pc({ installed: ["Git Bash", "GitHub CLI"] }); await p.go();
  assert.deepEqual(p.got, []); assert.deepEqual(p.onPath(), [path.join(p.dir, "pf-gh"), path.join(p.dir, "pf-git")]);
});
test("a PC without them gets one copy, which its next runner reuses", async () => {
  const p = pc(); await p.go(); assert.equal(p.got.length, 2);
  p.env.RUNNER_NAME = "PC-2"; await p.go(); assert.equal(p.got.length, 2); assert.match(p.said.at(-1), /already on this PC/);
  assert.deepEqual(fs.readdirSync(p.env.RUNNER_TEMP), []); assert.ok(!fs.readdirSync(p.env.WINDOWS_TOOLS_ROOT).some((f) => f.includes("making")));
});
test("Git's bin comes first on the PATH, so bash is never Windows' own", async () => {
  const p = pc(); await p.go(); assert.match(p.onPath().at(-1), /[\\/]bin$/); assert.ok(p.onPath().at(-1).includes(p.tools[0].sha256.slice(0, 16)));
});
test("a copy that no longer starts is replaced", async () => {
  const p = pc(); await p.go(); const exe = path.join(p.env.WINDOWS_TOOLS_ROOT, p.tools[0].sha256.slice(0, 16), "bin/bash.exe");
  fs.writeFileSync(exe, "broken"); await p.go(); assert.equal(fs.readFileSync(exe, "utf8"), "good");
});
test("a Windows whose tar can't read the Git archive (the i5) unpacks it with 7-Zip", async () => {
  const p = pc({ bzip2: false }); await p.go(); assert.ok(p.got.includes("https://x/7.tgz")); assert.match(p.said[0], /fetched once/); assert.deepEqual(fs.readdirSync(p.env.RUNNER_TEMP), []);
});
test("a download that is not the pinned file is refused and leaves nothing behind", async () => {
  const p = pc({ bad: true }); await assert.rejects(p.go(), /does not match its pinned hash/);
  assert.deepEqual(fs.readdirSync(p.env.WINDOWS_TOOLS_ROOT), []); assert.deepEqual(p.onPath(), [""]);
});
test("a full PC says so before it downloads anything", async () => {
  const p = pc({ free: 0.1e9 }); await assert.rejects(p.go(), /MACHINE-CAUSED: PC-1 has 0\.1 GB free/); assert.deepEqual(p.got, []);
});
test("no writable shared folder: the runner's own is used", async () => {
  const p = pc(); fs.writeFileSync(p.env.WINDOWS_TOOLS_ROOT, "a file, not a folder"); await p.go(); assert.ok(p.onPath()[0].startsWith(p.env.RUNNER_TOOL_CACHE));
});
test("other systems: nothing to do", async () => { assert.deepEqual(await main({ platform: "linux", log: () => {} }), []); });
test("every tool is pinned by a full hash", () => { for (const t of [...TOOLS, SEVEN]) assert.match(t.sha256, /^[0-9a-f]{64}$/); });
