"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { run, morePlaces, checkouts, winDisk, roboParse } = require("../.github/actions/machine-care/index.js");
const { parse, reports, wrong, tell, TITLE } = require("../scripts/disk-alert.js");
const LATER = 8 * 3600e3, hash = "a".repeat(64);

function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-")), said = [];
  const put = (dir, ...files) => { for (const f of files) { const p = path.join(root, dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); } };
  const go = (o = {}, env = {}) => run({ roots: [root], now: Date.now() + LATER, free: () => 150e9, home: path.join(root, "home"), log: (s) => said.push(s), env: { RUNNER_NAME: "PC-1", ...env }, ...o });
  return { root, said, put, go, has: (n) => fs.existsSync(path.join(root, n)) };
}

test("old leftovers of the known tests go", () => {
  const m = machine();
  m.put("kid17-upd-Mepk0j", "KiD.17.app/Contents/a", "next.app/a", "data/app.log", "data-refuse-0/x"); m.put("wah-upd-a1B2c3", "install/a", "next/a"); m.put("feed-Zz9Zz9", `f-${hash}`, "update-manifest-darwin-arm64.json");
  m.put("cp-smoke-abc123", "dist/a", "selftest.json", "home/a"); m.put("ps-su-abc123", "Programs/a", "data/a", "release/a", "builds/a"); m.put("ps-ut-abc123", "Programs/a", "marker.json");
  assert.equal(m.go().removed, 6); assert.deepEqual(fs.readdirSync(m.root), []);
});
test("a running job's folder stays: changed in the last 7 hours", () => {
  const m = machine(); m.put("kid17-upd-Mepk0j", "install/a");
  const r = m.go({ now: Date.now() + 6 * 3600e3 }); assert.equal(r.removed, 0); assert.equal(r.kept, 1); assert.ok(m.has("kid17-upd-Mepk0j"));
});
test("a folder that holds anything else stays, and so does every other name", () => {
  const m = machine(); m.put("feed-abc123", `f-${hash}`, "notes.txt"); m.put("kid17-upd-abc123", "My photos/a"); m.put("feed-back", "a"); m.put("feed", "a"); m.put("kid17-updates", "a"); m.put("holiday", "a");
  assert.equal(m.go().removed, 0); assert.ok(m.said.some((x) => x.includes('not make: "notes.txt"')));
  for (const n of ["feed-abc123/notes.txt", "kid17-upd-abc123/My photos/a", "feed-back/a", "feed/a", "kid17-updates/a", "holiday/a"]) assert.ok(m.has(n), n);
});
test("a link is never followed", { skip: process.platform === "win32" }, () => {
  const m = machine(), other = machine(); other.put("install", "keep"); fs.symlinkSync(other.root, path.join(m.root, "kid17-upd-abc123"));
  m.put("wah-upd-abc123", "data/a"); fs.symlinkSync(path.join(other.root, "install"), path.join(m.root, "wah-upd-abc123", "install"));
  assert.equal(m.go().removed, 1); assert.ok(other.has("install/keep"));
});
test("report mode removes nothing", () => {
  const m = machine(); m.put("wah-upd-abc123", "install/a"); assert.equal(m.go({}, { INPUT_MODE: "report" }).removed, 0); assert.ok(m.has("wah-upd-abc123/install/a"));
});
test("report mode looks at the data of programs this runner builds, never at anybody else's", () => {
  const m = machine(); m.put("runner/_work/Kid17/Kid17", "a"); m.put("runner/_diag", "a.log"); m.put("home/Library/Application Support/KiD 17", "a"); m.put("home/Library/Application Support/Private", "a");
  const all = morePlaces({ RUNNER_WORKSPACE: path.join(m.root, "runner/_work/Kid17") }, path.join(m.root, "home"), "darwin").map((d) => path.basename(d));
  assert.ok(all.includes("_diag") && all.includes("KiD 17")); assert.ok(!all.includes("Private") && !all.includes("_work"));
});
test("report mode counts loose files in a temp folder", () => {
  const m = machine(); m.put(".", "big.dmg"); m.go({}, { INPUT_MODE: "report" }); assert.ok(m.said.some((x) => x.endsWith(`${m.root} (loose files)`))); assert.ok(m.has("big.dmg"));
});
test("report mode also lists the build caches, and removes nothing there", () => {
  const m = machine(), c = machine(); c.put("electron", "a.zip"); const caches = [path.join(c.root, "electron"), path.join(c.root, "none")];
  m.go({ caches }, { INPUT_MODE: "report" }); assert.ok(m.said.some((x) => x.endsWith(caches[0]))); assert.ok(!m.said.some((x) => x.endsWith("none"))); assert.ok(c.has("electron/a.zip"));
});
test("a low disk warns, and disk-alert can read the report", () => {
  const m = machine(); m.go({ free: () => 2e8 }); assert.ok(m.said.some((s) => s.startsWith("::warning")));
  const p = parse(`2026-12-25T00:00:00Z ${m.said.find((s) => s.startsWith("MACHINE-CARE"))}\n`); assert.deepEqual([p.machine, p.free_gb, p.low], ["PC-1", 0.2, true]);
  assert.equal(parse('MACHINE-CARE {"machine":"x](http://evil)","free_gb":1,"at":"2026-12-25"}'), null); assert.equal(parse("nothing"), null);
});
test("disk-alert keeps the newest report per PC", async () => {
  const line = (machine, h, free) => `MACHINE-CARE ${JSON.stringify({ machine, at: `2026-12-25T0${h}:00:00Z`, free_gb: free, low: free < 15 })}`;
  const logs = { 1: line("R7-WIN11-2", 5, 90), 2: line("R7-WIN11", 1, 3), 3: line("Zees-MacBook-Neo", 5, 4) };
  const gh = { log: async (_, id) => logs[id], request: async (_, p) => ({ status: 200, json: p.includes("/workflows/") ? { workflow_runs: [{ id: 9 }] } : { jobs: [1, 2, 3].map((id) => ({ id, status: "completed", runner_name: "r", html_url: `u${id}` })) } }) };
  const latest = await reports(gh); assert.equal(latest.get("R7-WIN11").free_gb, 90);
  const now = Date.parse("2026-12-25T06:00:00Z"), bad = wrong(latest, now, ["Zees-MacBook-Neo", "R7-WIN11"]); assert.equal(bad.length, 1); assert.match(bad[0], /Zees-MacBook-Neo.*4 GB/);
  assert.equal(wrong(latest, now + 48 * 3600e3, ["Zees-MacBook-Neo", "R7-WIN11"]).length, 2); assert.equal(wrong(new Map(), now).length, 3);
});
test("one issue: opened, changed in place, closed", async () => {
  const calls = []; let open = []; const here = { request: async (method, p, o) => { calls.push([method, o?.body]); return { status: method === "POST" ? 201 : 200, json: open }; } };
  const a = { latest: new Map(), here, repo: "o/r", run: "u" };
  assert.equal(await tell({ ...a, lines: ["- low"] }), "opened"); assert.equal(calls[1][1].assignees, undefined);
  open = [{ title: TITLE, number: 4 }]; assert.equal(await tell({ ...a, lines: ["- low"] }), "same"); assert.equal(await tell({ ...a, lines: [] }), "closed"); assert.equal(calls.at(-1)[1].state, "closed");
});
test("below 100 GB, day-old built files of other programs go; sources, tracked files and this job's program stay", () => {
  const { execFileSync } = require("node:child_process"), m = machine(), DAY = 25 * 3600e3;
  for (const n of ["App", "Busy"]) {
    m.put(`${n}/${n}`, "dist/a", "node_modules/a", "src/a", "apps/x/out/a", "release/notes.md"); m.put(`${n}/${n}`, ".gitignore");
    const repo = path.join(m.root, n, n); fs.writeFileSync(path.join(repo, ".gitignore"), "dist/\nout/\nnode_modules/\n");
    execFileSync("git", ["-C", repo, "init", "-q"]); execFileSync("git", ["-C", repo, "add", "src", "release"]);
  }
  const env = { RUNNER_WORKSPACE: path.join(m.root, "Busy") }, later = Date.now() + DAY;
  const free = () => 90e9;
  assert.equal(m.go({ now: later, free: () => 120e9 }, env).removed, 0); assert.equal(m.go({ free }, env).removed, 0, "younger than a day");
  assert.equal(m.go({ now: later, free }, { ...env, INPUT_MODE: "report" }).removed, 0);
  assert.equal(m.go({ now: later, free }, env).removed, 2);
  for (const n of ["dist", "apps/x/out"]) { assert.ok(!m.has(`App/App/${n}`), n); assert.ok(m.has(`Busy/Busy/${n}/a`), n); }
  for (const n of ["node_modules/a", "src/a", "release/notes.md"]) assert.ok(m.has(`App/App/${n}`), n);
});
test("below 60 GB, every folder git ignores goes from idle checkouts, with old Go cache files and runner logs", () => {
  const { execFileSync } = require("node:child_process"), m = machine(), hex = `${"b".repeat(64)}-d`, go = process.platform === "darwin" ? "home/Library/Caches/go-build" : process.platform === "win32" ? "home/go-build" : "home/.cache/go-build";
  for (const n of ["App", "Busy"]) {
    m.put(`runner/_work/${n}/${n}`, "node_modules/a", "src/a", "own/.git/HEAD", "notes/a"); const repo = path.join(m.root, "runner/_work", n, n);
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\nown/\n"); execFileSync("git", ["-C", repo, "init", "-q"]); execFileSync("git", ["-C", repo, "add", "src"]);
  }
  m.put(go, `bb/${hex}`, "README", "bb/other"); m.put("runner/_diag", "Worker_1.log", "Worker_2.log", "notes.txt"); m.put("runner", ".runner");
  const old = new Date(Date.now() - 9 * 24 * 3600e3); for (const f of [`${go}/bb/${hex}`, `${go}/README`, `${go}/bb/other`, "runner/_diag/Worker_1.log", "runner/_diag/notes.txt"]) fs.utimesSync(path.join(m.root, f), old, old);
  const env = { RUNNER_WORKSPACE: path.join(m.root, "runner/_work/Busy"), LOCALAPPDATA: path.join(m.root, "home") }, free = () => 20e9, w = "runner/_work";
  assert.equal(m.go({ now: Date.now() + 6 * 3600e3, free, }, { ...env, INPUT_MODE: "report" }).removed, 0); assert.ok(m.has(`${go}/bb/${hex}`));
  m.go({ now: Date.now() + 6 * 3600e3, free }, env); assert.ok(m.has(`${w}/App/App/node_modules/a`), "used less than 7 hours ago");
  assert.ok(!m.has(`${go}/bb/${hex}`)); assert.ok(!m.has("runner/_diag/Worker_1.log"));
  m.go({ now: Date.now() + LATER, free: () => 70e9 }, env); assert.ok(m.has(`${w}/App/App/node_modules/a`), "enough space");
  m.go({ now: Date.now() + LATER, free }, env); assert.ok(!m.has(`${w}/App/App/node_modules`));
  for (const n of [`${w}/App/App/src/a`, `${w}/App/App/notes/a`, `${w}/App/App/own/.git/HEAD`, `${w}/Busy/Busy/node_modules/a`, `${go}/README`, `${go}/bb/other`, "runner/_diag/notes.txt", "runner/_diag/Worker_2.log", "runner/.runner"]) assert.ok(m.has(n), n);
});
test("report mode says which checkouts hold work that is nowhere else, and changes nothing", () => {
  const { execFileSync } = require("node:child_process"), m = machine(), w = path.join(m.root, "_work"), g = (r, ...a) => execFileSync("git", ["-C", r, "-c", "user.name=a", "-c", "user.email=a@b", ...a], { stdio: "ignore" });
  for (const n of ["Clean", "Own"]) {
    m.put(`_work/${n}/${n}`, "src/a", "node_modules/a"); const r = path.join(w, n, n); fs.writeFileSync(path.join(r, ".gitignore"), "node_modules/\n");
    g(r, "init", "-q"); g(r, "add", "."); g(r, "commit", "-qm", "1"); g(r, "update-ref", "refs/remotes/origin/main", "HEAD"); g(r, "checkout", "-q", "--detach");
  }
  const own = path.join(w, "Own", "Own"); fs.writeFileSync(path.join(own, "src/a"), "mine"); g(own, "stash"); fs.writeFileSync(path.join(own, "b"), "b"); g(own, "add", "b"); g(own, "commit", "-qm", "2"); fs.writeFileSync(path.join(own, "src/a"), "mine"); fs.writeFileSync(path.join(own, "new"), "n");
  m.put("_work/Plain/Plain", "a"); m.put("_work/_tool", "a");
  const got = Object.fromEntries(checkouts({ RUNNER_WORKSPACE: path.join(w, "Clean") }, Date.now(), () => {}, Date.now() + 60e3, "git").map((c) => [c.name, c]));
  const four = (c) => [c.state, c.changed, c.unknown, c.stashes, c.unpushed];
  assert.deepEqual(four(got.Clean), ["read", 0, 0, 0, 0]); assert.deepEqual(four(got.Own), ["read", 1, 1, 1, 1]); assert.equal(got.Plain.state, "no git folder"); assert.equal(got._tool, undefined);
  assert.ok(m.has("_work/Own/Own/new") && m.has("_work/Clean/Clean/node_modules/a"));
});
test("a shared-job PC that was low stays listed until it reports again, for a week at most", () => {
  const at = "2026-12-26T16:03:00.000Z", l = (free, low) => new Map([["PC", { machine: "PC", at, free_gb: free, low, kept: 0, url: "u" }]]), t = Date.parse(at), H = 3600e3;
  assert.match(wrong(l(6, true), t + 60 * H, [])[0], /had 6 GB free .* no report since/); assert.equal(wrong(l(6, true), t + 200 * H, []).length, 0); assert.equal(wrong(l(90, false), t + 60 * H, []).length, 0);
});
test("report mode on Windows: the size of each folder on the disk, and what was refused", () => {
  const out = "  ERROR 5 (0x00000005) Scanning Source Directory\r\n               Total    Copied   Skipped  Mismatch    FAILED    Extras\r\n    Dirs :         3         3         0         0         0         0\r\n   Files :         2         2         0         0         0         0\r\n   Bytes : 5000000000 5000000000         0         0         0         0\r\n";
  assert.deepEqual(roboParse(out), { bytes: 5e9, refused: 1 }); assert.equal(roboParse("nothing"), null);
  const m = machine(), asked = []; m.put("actions-runner-2/_work/_tool", "a"); m.put("actions-runner-2/_work/BurstShot", "a"); m.put("Users/Someone/Private", "a"); m.put("Games", "a");
  winDisk(m.root, (s) => m.said.push(s), Date.now() + 1e4, (d) => { asked.push(path.relative(m.root, d).replace(/\\/g, "/")); return d.endsWith("Games") ? null : { bytes: 2e9, refused: 0 }; });
  assert.deepEqual(asked, ["actions-runner-2", "actions-runner-2/_work/_tool", "Games", "Users", "Users/Someone"]);
  assert.ok(m.said.some((s) => /not measured in time: .*Games$/.test(s)));
});
test("the other runners of the PC are cleaned too, only where no job was for 7 hours, and a kept Godot cache last", () => {
  const { execFileSync } = require("node:child_process"), m = machine();
  const repo = (r, n) => { m.put(`${r}/_work/${n}/${n}`, "node_modules/a", "src/a"); m.put(r, ".runner"); const d = path.join(m.root, r, "_work", n, n); m.put(`${r}/_work/${n}/${n}`, "cache/a"); fs.writeFileSync(path.join(d, ".gitignore"), "node_modules/\ncache/\n"); execFileSync("git", ["-C", d, "init", "-q"]); return d; };
  repo("actions-runner", "Busy"); const idle = repo("actions-runner-3", "Idle"), works = repo("actions-runner-3", "Works"); repo("actions-runner-aiv", "AI-Vault"); repo("other-tool", "Mine");
  const soon = new Date(Date.now() + LATER); fs.utimesSync(path.join(works, ".git", "HEAD"), soon, soon); m.put("temp", "a");
  const env = { RUNNER_WORKSPACE: path.join(m.root, "actions-runner/_work/Busy"), RUNNER_TEMP: path.join(m.root, "temp"), LOCALAPPDATA: path.join(m.root, "home") };
  m.go({ free: () => 50e9 }, { ...env, RUNNER_TEMP: "" }); assert.ok(fs.existsSync(path.join(idle, "node_modules/a")), "no temp folder: it stays whole");
  m.go({ free: () => 50e9 }, env); assert.ok(!fs.existsSync(path.join(idle, "node_modules")) && !fs.existsSync(path.join(idle, "cache"))); assert.ok(fs.existsSync(path.join(idle, "src/a")));
  for (const n of ["actions-runner-3/_work/Works/Works", "actions-runner-aiv/_work/AI-Vault/AI-Vault", "other-tool/_work/Mine/Mine", "actions-runner/_work/Busy/Busy"]) assert.ok(m.has(`${n}/node_modules/a`), n);
  assert.deepEqual(fs.readdirSync(path.join(m.root, "temp")), ["a"]);
  m.go({ free: () => 20e9 }, env); assert.ok(!m.has("actions-runner-aiv/_work/AI-Vault/AI-Vault/node_modules"));
});
test("a downloaded SchoolOfLife update stays a week while the app that fetched it runs, and 7 hours after it ended", () => {
  const ended = require("node:child_process").spawnSync(process.execPath, ["-e", ""]).pid, H = 3600e3;
  const m = machine(), d = `SchoolOfLife-update-0.3.2-${process.pid}`, old = `SchoolOfLife-update-0.3.1-${ended}`;
  for (const x of [d, old]) m.put(x, "blobs/a", "update.json", "SchoolOfLife Updater.exe"); m.put("SchoolOfLife-update-notes", "a");
  m.go({ now: Date.now() + 6 * H }); assert.ok(m.has(d) && m.has(old));
  m.go({ now: Date.now() + 8 * H }); assert.ok(m.has(d)); assert.ok(!m.has(old));
  m.go({ now: Date.now() + 8 * 24 * H }); assert.ok(!m.has(d)); assert.ok(m.has("SchoolOfLife-update-notes/a"));
});
test("what Software Manager's tests leave goes after 7 hours; the same name with anything else in it stays", () => {
  const H = 3600e3, m = machine(), gone = ["in-place-aB3dE6", "hold-real-aB3dE6"], stay = ["in-place-zzzzz1", "hold-real-zzzzz1", "in-place-notes"];
  m.put(gone[0], "Programs/Sample/Sample.exe", "lib/a", "cache/a", "state.json"); m.put(gone[1], "bin/Runner.Worker", "ticks.txt", "other.txt"); for (const d of stay) m.put(d, "bin/a", "mine.txt");
  m.go({ now: Date.now() + 6 * H }); for (const d of gone) assert.ok(m.has(d));
  m.go({ now: Date.now() + 8 * H }); for (const d of gone) assert.ok(!m.has(d)); for (const d of stay) assert.ok(m.has(d));
});
