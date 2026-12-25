"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { main, classify, parse } = require("../scripts/step-guard.js"); const { gate } = require("../scripts/checks-gate.js");
const { waitReady, screenWatch } = require("../scripts/test-machine.js"); const { main: watch, look, history, scan, report, TITLE } = require("../scripts/watchdog.js");
const signatures = JSON.parse(fs.readFileSync(path.join(__dirname, "../data/machine-signatures.json"), "utf8")).signatures;
const node = process.execPath; const hang = path.join(__dirname, "fixtures/hang.js");
async function guard(args, cmd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-")); const env = { RUNNER_NAME: "R-TEST", GITHUB_OUTPUT: path.join(dir, "out"), GITHUB_STEP_SUMMARY: path.join(dir, "sum"), GITHUB_ENV: path.join(dir, "env") }; const said = [];
  const r = await main([...args, "--out", dir, "--", ...cmd], { env, log: (s) => said.push(s), signatures });
  return { ...r, said: said.join("\n"), out: fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), sum: fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), handed: fs.existsSync(env.GITHUB_ENV) && fs.readFileSync(env.GITHUB_ENV, "utf8") === "GUARD_HANDED=true\n", dir };
}
const gone = async (pid) => { for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); } catch { return true; } await new Promise((r) => setTimeout(r, 100)); } return false; };

test("a hung step is ended fast, named with runner and last line, and its helpers end too", async () => {
  const t0 = Date.now(); const r = await guard(["--name", "Unit tests", "--minutes", "5", "--silent", "0.03", "--beat", "1", "--retry", "job"], [node, hang]);
  assert.ok(Date.now() - t0 < 20000); assert.equal(r.result, "machine"); assert.equal(r.code, 0);
  assert.match(r.said, /::warning title=Machine-caused, handed to the retry job::Unit tests on R-TEST, attempt 1: went silent.*opening the third window/); assert.match(r.said, /\[guard\] Unit tests: running 1 s, last output/);
  assert.match(r.out, /result=machine/); assert.ok(r.handed, "later steps of the job can tell"); assert.ok(await gone(Number(/helper (\d+)/.exec(r.said)[1])), "the helper process is gone");
});
test("output does not save a step from its hard limit", async () => {
  const r = await guard(["--name", "Chatty", "--minutes", "0.03", "--silent", "1"], [node, "-e", "setInterval(() => console.log('still here'), 100)"]);
  assert.equal(r.result, "failed"); assert.equal(r.code, 1); assert.ok(!r.handed); assert.match(r.said, /::error title=Chatty failed \(machine-caused\).*ran into its time limit/);
});
test("a product failure is never tried again", async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "g-")), "n"); const r = await guard(["--name", "T", "--minutes", "1", "--retry", "here"], [node, "-e", `require('fs').appendFileSync(${JSON.stringify(f)}, 'x'); console.log('AssertionError 0 !== 2'); process.exit(1)`]);
  assert.equal(r.code, 1); assert.equal(r.attempts.length, 1); assert.equal(fs.readFileSync(f, "utf8"), "x"); assert.match(r.said, /the test itself failed/);
});
test("a machine-caused failure is tried once more here, after the clean-up; both attempts are kept", async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "g-")), "n"); const code = `const fs=require('fs');const again=fs.existsSync(${JSON.stringify(f)});if(again)process.exit(0);console.log('MACHINE-CAUSED: the screens changed');process.exit(1)`;
  const r = await guard(["--name", "T", "--minutes", "1", "--retry", "here", "--cleanup", `"${node}" -e "require('fs').writeFileSync(${JSON.stringify(f).replace(/"/g, "'")}, '')"`], [node, "-e", code]);
  assert.equal(r.result, "passed"); assert.deepEqual(r.attempts.map((a) => a.result), ["machine", "passed"]); assert.match(r.sum, /passed on the retry/); assert.match(r.sum, /the screens changed/);
});
test("the second machine-caused failure is final", async () => {
  const r = await guard(["--name", "T", "--minutes", "1", "--retry", "here"], [node, "-e", "console.log('ENOSPC: no space left on device');process.exit(1)"]);
  assert.equal(r.code, 1); assert.equal(r.attempts.length, 2);
});
process.env.GUARD_TOKEN = "secret";
test("a slow step is flagged while it still runs", async () => {
  const r = await guard(["--name", "T", "--minutes", "1", "--normal", "0.005", "--extra", "0"], [node, "-e", "console.log('copying'); console.log('token ' + (process.env.GUARD_TOKEN || 'hidden')); setTimeout(() => {}, 2000)"]);
  assert.equal(r.code, 0); assert.equal(r.attempts[0].late, true); assert.match(r.said, /::warning title=T is running long::.*R-TEST. Last line: token hidden/);
  const quick = await guard(["--name", "T", "--minutes", "1", "--normal", "0.005"], [node, "-e", "setTimeout(() => {}, 1000)"]); assert.equal(quick.attempts[0].late, false); // at least 3 minutes over
});
test("options: a limit is required, unknown ones are refused", () => { assert.throws(() => parse(["--name", "x", "--", "a"]), /--minutes is required/); assert.throws(() => parse(["--nope", "1", "--", "a"]), /unknown/); });
test("signatures: seen failures match, ordinary ones don't", () => {
  const c = (l) => classify({ end: "exit", lines: [l], signatures }).kind;
  assert.equal(c("npm error ENOSPC: no space left on device"), "machine"); assert.equal(c("File x.ps1 cannot be loaded because running scripts is disabled on this system."), "machine");
  assert.equal(c("Expected values to be strictly equal: 0 !== 2"), "product"); assert.equal(c("not in time"), "product");
});
test("waitReady: slow passes, crashed is the app's fault, never ready is the machine's", async () => {
  let n = 0; const quiet = { everyMs: 5, log() {} }; assert.equal((await waitReady("a", () => ++n > 20, quiet)).value, true);
  await assert.rejects(waitReady("a", () => false, { ...quiet, alive: () => false }), (e) => !e.machine && /ended before/.test(e.message));
  await assert.rejects(waitReady("a", () => new Promise(() => {}), { ...quiet, ceilingMs: 60 }), /^MachineError: MACHINE-CAUSED: a was running but not ready/);
});
test("screenWatch: a changed screen is named instead of the failed check; an unchanged one is not", async () => {
  let w = 1920; const s = await screenWatch(() => [{ width: w }], { log() {} }); await s.during(async () => 1);
  await assert.rejects(s.during(async () => { throw new Error("wrong colour"); }), /wrong colour/);
  await assert.rejects(s.during(async () => { w = 1280; throw new Error("wrong colour"); }), /MACHINE-CAUSED: the screens changed/);
});
test("gate: only a passed retry clears a machine-caused step, and anything missing fails", () => {
  const m = { step: "Unit", job: "success", first: "machine", attempts: ['[{"attempt":1,"runner":"R7","result":"machine","seconds":240,"why":"went silent"}]'] };
  const good = gate([{ ...m, retry: "passed", retryJob: "success" }]); assert.ok(good.ok && good.retried); assert.match(good.text, /PASSED ON THE RETRY/); assert.match(good.text, /R7, 240 s: went silent/);
  for (const x of [{ ...m, retry: "failed", retryJob: "failure" }, { ...m, retry: "", retryJob: "skipped" }, { step: "a", job: "failure", first: "failed" }, { step: "a", job: "cancelled", first: "" }, { step: "a", job: "failure", first: "passed" }]) assert.equal(gate([x]).ok, false, JSON.stringify(x));
  assert.throws(() => gate([]), /can't pass/);
});
test("watchdog: names the step and runner past twice its usual time, and jobs nobody takes", () => {
  const now = Date.parse("2026-12-24T10:30:00Z"); const run = { name: "Windows build", head_branch: "b", created_at: "2026-12-24T09:59:00Z" };
  const usual = history([{ name: "windows", steps: [{ name: "Unit tests", conclusion: "success", started_at: "2026-12-24T05:00:00Z", completed_at: "2026-12-24T05:05:00Z" }] }]);
  const job = (started) => ({ name: "windows", status: "in_progress", runner_name: "R7-WIN11-3", html_url: "u", steps: [{ name: "Unit tests", status: "in_progress", started_at: started }] });
  assert.equal(look({ repo: "r", run, jobs: [job("2026-12-24T10:21:00Z")], now, usual }).length, 0); const [f] = look({ repo: "r", run, jobs: [job("2026-12-24T10:18:00Z")], now, usual }); assert.equal(f.step, "Unit tests"); assert.equal(f.runner, "R7-WIN11-3");
  const [q] = look({ repo: "r", run, jobs: [{ name: "plan", status: "queued", created_at: "2026-12-24T09:59:00Z", labels: ["self-hosted", "macOS"], html_url: "u" }], now, usual }); assert.equal(q.kind, "waiting"); assert.match(q.runner, /macOS/);
});
test("watchdog: one issue, no repeats, closed when clear; unreadable repos are named", async () => {
  const issues = []; const calls = []; const here = { async request(m, u, o) { calls.push(`${m} ${u}`); if (m === "GET") return { status: 200, json: issues.filter((i) => i.state !== "closed") }; if (m === "POST" && /issues$/.test(u)) { issues.push({ number: 1, ...o.body }); return { status: 201 }; } if (m === "PATCH") Object.assign(issues[0], o.body); return { status: 200 }; } };
  const f = { kind: "slow", repo: "r", run: "w", job: "j", step: "s", runner: "R7", ms: 9e5, usual: 3e5, url: "u" }; const a = { here, repo: "o/r", run: "x", log() {} };
  assert.equal(await report({ ...a, found: [f] }), "opened"); assert.equal(issues[0].title, TITLE); assert.equal(await report({ ...a, found: [f] }), "same"); assert.equal(await report({ ...a, found: [f, { ...f, step: "t" }] }), "added"); assert.equal(calls.filter((c) => /comments/.test(c)).length, 1);
  assert.equal(await report({ ...a, found: [] }), "clear"); assert.equal(issues[0].state, "closed");
  const gh = { async request(_m, u) { return /installation/.test(u) ? { status: 200, json: { repositories: [{ full_name: "o/p", pushed_at: new Date().toISOString() }] } } : { status: 403 }; } }; const s = await scan({ gh, log() {} }); assert.match(s.blind[0], /o\/p \(HTTP 403\)/);
  const now = Date.now(); const ago = (m) => new Date(now - m * 60000).toISOString(); const on = { async request(_m, u) { const json = /installation/.test(u) ? { repositories: [{ full_name: "o/p", pushed_at: ago(1) }] } : /status=in_progress/.test(u) ? { workflow_runs: [{ id: 1, workflow_id: 2, name: "Mac build" }] } : /runs\/1\/jobs/.test(u) ? { jobs: [{ name: "mac", status: "in_progress", runner_name: "Mac-1", labels: ["self-hosted", "macOS"], started_at: ago(7), html_url: "u", steps: [{ name: "Unit", status: "in_progress", started_at: ago(2) }] }] } : { workflow_runs: [] }; return { status: 200, json }; } };
  const b = await scan({ gh: on, now, log() {} }); assert.equal(b.found.length, 0); assert.deepEqual([b.busy[0].runner, b.busy[0].step, Math.round(b.busy[0].ms / 60000)], ["Mac-1", "Unit", 7]);
});
test("watchdog: looks again every 10 minutes, survives one bad look, fails when none worked", async () => {
  const waits = []; let n = 0; const wait = async (ms) => { waits.push(ms); }; const e = { ROUNDS: "3" };
  await watch({ e, wait, look1: async () => { if (++n === 2) throw new Error("HTTP 502"); } }); assert.equal(n, 3); assert.equal(waits.reduce((a, b) => a + b), 2 * 600000);
  await assert.rejects(watch({ e, wait, look1: async () => { throw new Error("no access"); } }), /no access/);
});
test("watchdog: a private program's change title never reaches the public report", async () => {
  const now = Date.parse("2026-12-24T12:00:00Z"); const at = "2026-12-24T11:00:00Z"; const step = { name: "Tests", status: "in_progress", started_at: at };
  const answer = (repo) => async (m, url) => {
    if (url.startsWith("/installation")) return { status: 200, json: { repositories: [{ full_name: "o/r", pushed_at: at, ...repo }] } };
    if (url.includes("status=in_progress")) return { status: 200, json: { workflow_runs: [{ id: 1, workflow_id: 2, name: "Secret plan", path: ".github/workflows/ci.yml@main", created_at: at }] } };
    if (url.includes("/runs?")) return { status: 200, json: { workflow_runs: [] } };
    return { status: 200, json: { jobs: [{ name: "win", status: "in_progress", runner_name: "R7", labels: ["self-hosted"], started_at: at, html_url: "u", steps: [step] }] } };
  };
  const said = async (repo) => { const sent = []; const { found, busy } = await scan({ gh: { request: answer(repo) }, now, log: () => {} });
    await report({ found, busy, repo: "o/s", run: "x", log: (t) => sent.push(t), here: { request: async (m, u, o) => { if (o) sent.push(JSON.stringify(o.body)); return { status: m === "POST" ? 201 : 200, json: [] }; } } }); return sent.join("\n"); };
  for (const repo of [{ private: true }, {}]) { const t = await said(repo); assert.doesNotMatch(t, /Secret plan/); assert.match(t, /ci\.yml/); assert.match(t, /Tests/); assert.match(t, /R7/); }
  assert.match(await said({ private: false }), /Secret plan/);
});
test("Windows refusing to start a program that was just made is the machine's fault; other spawn errors are not", () => {
  const as = (l) => classify({ end: "exit", signatures, lines: [l] }).kind;
  assert.equal(as("  ⨯ spawn UNKNOWN   failedTask=build stackTrace=Error: spawn UNKNOWN"), "machine"); assert.equal(as("Error: spawn makensis ENOENT"), "product");
});
