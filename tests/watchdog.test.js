"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { scan, startRegistrar, waitingIn, waitsFor } = require("../scripts/watchdog.js");

const wf = (f) => fs.readFileSync(path.join(__dirname, "../.github/workflows", f), "utf8");
const T = "2026-12-25T07:00:00Z", LATER = "2026-12-25T07:05:00Z", BEFORE = "2026-12-25T06:55:00Z";
/** A fake GitHub for this repo: the Registrar's runs, and the starts it was asked for. */
function hub(runs = [], status = 204) {
  const starts = [];
  return { starts, request: async (method, url, { body } = {}) => (method === "GET" ? { status: 200, json: { workflow_runs: runs } } : (starts.push([url, body]), { status })) };
}
const go = (here, owed = [{ app: "my-app", since: T }]) => startRegistrar({ owed, here, repo: "o/r", log: () => {} });

test("a job names the app it waits for only while it is queued or running", () => {
  const name = "register / await-registration (my-app)";
  assert.strictEqual(waitsFor({ name, status: "queued" }), "my-app");
  assert.strictEqual(waitsFor({ name, status: "in_progress" }), "my-app");
  assert.strictEqual(waitsFor({ name, status: "completed" }), "");
  assert.strictEqual(waitsFor({ name: "register / await-registration", status: "queued" }), "");
  assert.strictEqual(waitsFor({ name: "build (my-app)", status: "queued" }), "");
});

test("a waiting release starts the Registrar once, for its app only", async () => {
  const here = hub([{ display_title: "Registrar: other-app", created_at: LATER }, { display_title: "Registrar: my-app", created_at: BEFORE }]);
  assert.deepStrictEqual(await go(here, [{ app: "my-app", since: T }, { app: "my-app", since: T }]), ["my-app"]);
  assert.deepStrictEqual(here.starts, [["/repos/o/r/actions/workflows/public-registry.yml/dispatches", { ref: "main", inputs: { only: "my-app" } }]]);
});

test("a run for the app since the job began is enough, also when it failed", async () => {
  const here = hub([{ display_title: "Registrar: my-app", created_at: LATER, conclusion: "failure" }]);
  assert.deepStrictEqual(await go(here), []);
  assert.strictEqual(here.starts.length, 0);
});

test("a refused start is not counted as started; nothing waiting asks GitHub nothing", async () => {
  assert.deepStrictEqual(await go(hub([], 403)), []);
  assert.deepStrictEqual(await startRegistrar({ owed: [], here: { request: () => assert.fail("no call expected") }, repo: "o/r" }), []);
});

test("scan finds a release that waits, with the time its job began", async () => {
  const now = Date.parse(LATER);
  const answers = {
    "/installation/repositories?per_page=100&page=1": { repositories: [{ full_name: "o/app", private: true, pushed_at: T }] },
    "/repos/o/app/actions/runs?status=in_progress&per_page=50": { workflow_runs: [{ id: 1, workflow_id: 2, path: ".github/workflows/release.yml", created_at: BEFORE }] },
    "/repos/o/app/actions/runs?status=queued&per_page=50": { workflow_runs: [] },
    "/repos/o/app/actions/runs?status=pending&per_page=50": { workflow_runs: [] },
    "/repos/o/app/actions/runs/1/jobs?per_page=100": { jobs: [{ name: "register / await-registration (my-app)", status: "queued", created_at: T, labels: ["self-hosted"] }] },
  };
  const r = await scan({ gh: { request: async (_m, url) => ({ status: 200, json: answers[url] }) }, now, log: () => {} });
  assert.deepStrictEqual(r.owed, [{ app: "my-app", since: T }]);
});

test("a run that GitHub calls pending is seen: its Mac job waits for an older one while its release waits for the Registrar", async () => {
  const jobs = [{ name: "mac", status: "pending", created_at: BEFORE }, { name: "register-windows / await-registration (my-app)", status: "in_progress", created_at: T, started_at: T }];
  const gh = { request: async (_m, p) => ({ status: 200, json: p.includes("/installation/") ? { repositories: [{ full_name: "o/app", pushed_at: T }] } : p.includes("/jobs") ? { jobs } : { workflow_runs: p.includes("status=pending") ? [{ id: 1, workflow_id: 2, path: ".github/workflows/build.yml", head_branch: "main", created_at: BEFORE }] : [] } }) };
  const full = await scan({ gh, now: Date.parse(LATER), log: () => {} });
  assert.deepStrictEqual(full.owed, [{ app: "my-app", since: T }]);
  assert.deepStrictEqual(full.active, [{ name: "o/app", branch: "main" }]);
  assert.deepStrictEqual(await waitingIn({ gh, name: "o/app", branch: "main" }), [{ app: "my-app", since: T }]);
});

test("the workflows give the names the Watchdog and the heartbeat read", () => {
  assert.match(wf("await-registration.yml"), /name: await-registration \(\$\{\{ inputs\.app_slug \}\}\)/);
  assert.match(wf("public-registry.yml"), /^run-name: .*format\('Registrar: \{0\}'/m);
  assert.match(wf("publisher-heartbeat.yml"), /!\/\^Registrar: \/\.test\(r\.display_title/);
});

test("AI-Vault: a waiting release is found, a finished one is not, and a refused read says so", async () => {
  const run = { id: 7, created_at: T }; const calls = [];
  const jobs = [{ name: "windows", status: "completed" }, { name: "await-registration / await-registration (kami-garden-menu-editor)", status: "queued", created_at: T }, { name: "x / await-registration (old-app)", status: "completed" }];
  const gh = { request: async (_m, p) => { calls.push(p); return { status: 200, json: p.includes("/jobs") ? { jobs } : { workflow_runs: [run] } }; } };
  assert.deepStrictEqual(await waitingIn({ gh, name: "arpeggi5150/AI-Vault" }), [{ app: "kami-garden-menu-editor", since: T }]);
  assert.strictEqual(calls.filter((p) => p.includes("/jobs")).length, 1); // the same run in both lists is read once
  await assert.rejects(waitingIn({ gh: { request: async () => ({ status: 403 }) }, name: "arpeggi5150/AI-Vault" }), /HTTP 403/);
});

test("an older pinned caller and a wait for the central publisher are matched to the app their repo builds", () => {
  const { homes } = require("../scripts/watchdog.js");
  const h = homes({ apps: [{ id: "kid17", manifest: { public_repo: "ZeeCreations/KiD17-Releases" } }, { id: "a", manifest: { public_repo: "o/Two-Releases" } }, { id: "b", manifest: { public_repo: "o/Two-Releases" } }, { id: "c" }] });
  assert.strictEqual(h.get("zeecreations/kid17"), "kid17");
  assert.strictEqual(h.get("o/two"), "", "a repo with several apps is not guessed");
  assert.strictEqual(waitsFor({ name: "registered / await-registration", status: "queued" }, "kid17"), "kid17");
  assert.strictEqual(waitsFor({ name: "registered / await-registration (other)", status: "queued" }, "kid17"), "other");
  const job = (status) => ({ name: "Public release", status: "in_progress", steps: [{ name: "Wait for the central publisher (public release)", status }] });
  assert.strictEqual(waitsFor(job("in_progress"), "master-board"), "master-board");
  assert.strictEqual(waitsFor(job("completed"), "master-board"), "");
});

test("a quick look runs every 2 minutes between the full ones, also after one fails", async () => {
  const { main } = require("../scripts/watchdog.js"); const did = [];
  await main({ e: { ROUNDS: "2" }, look1: async () => { did.push("full"); return { active: ["o/app"] }; }, look2: async (_e, s) => { did.push(s.active[0]); throw new Error("x"); }, wait: async (ms) => did.push(ms / 60000) });
  assert.deepStrictEqual(did, ["full", 2, "o/app", 2, "o/app", 2, "o/app", 2, "o/app", 2, "full"]);
});

test("a quick look reads the jobs of main-branch runs only", async () => {
  const calls = [];
  const gh = { request: async (_m, p) => { calls.push(p); return { status: 200, json: p.includes("/jobs") ? { jobs: [{ name: "registered / await-registration", status: "queued", created_at: T }] } : { workflow_runs: p.includes("queued") ? [] : [{ id: 1, head_branch: "main" }, { id: 2, head_branch: "claude/x" }] } }; } };
  assert.deepStrictEqual(await waitingIn({ gh, name: "o/app", home: "my-app", branch: "main" }), [{ app: "my-app", since: T }]);
  assert.deepStrictEqual(calls.filter((c) => c.includes("/jobs")), ["/repos/o/app/actions/runs/1/jobs?per_page=100"]);
});

test("a finished stage starts the Registrar while the publish job still waits for a computer", () => {
  const { owedBy } = require("../scripts/watchdog.js"), run = { event: "push", created_at: T }, at = "2026-12-26T07:16:00Z";
  const stage = (conclusion) => ({ name: "Staging draft complete", status: "completed", steps: [{ name: "Check the staging draft + upload stage-ready.json", conclusion, completed_at: at }] });
  const queued = { name: "Public release (central publisher)", status: "queued", created_at: at };
  assert.deepStrictEqual(owedBy(run, [stage("success"), queued], "vigil"), [{ app: "vigil", since: at }]);
  assert.deepStrictEqual(owedBy(run, [stage("failure"), queued], "vigil"), []);
  assert.deepStrictEqual(owedBy(run, [stage("success")], "vigil"), [], "nothing waits");
  assert.deepStrictEqual(owedBy(run, [stage("success"), queued], ""), [], "a repo with several apps is not guessed");
  assert.deepStrictEqual(owedBy({ ...run, event: "pull_request" }, [stage("success"), queued], "vigil"), []);
  const wait = { name: "registered / await-registration (vigil)", status: "queued", created_at: T };
  assert.deepStrictEqual(owedBy(run, [stage("success"), wait], "vigil"), [{ app: "vigil", since: T }], "started once, for the waiting job");
});
test("slow looks: a round that would end past 45 minutes is left to the next run, so the chain never meets the 55-minute limit", async () => {
  const { main } = require("../scripts/watchdog.js"); const M = 60000; const run = async (look) => { let t = 0; let n = 0; await main({ e: { ROUNDS: "5" }, first: async () => {}, clock: () => t, wait: async (ms) => { t += ms; }, look1: async () => { n++; t += look * M; return null; } }); return [n, t / M]; };
  assert.deepStrictEqual(await run(0.5), [5, 42.5]); // quick looks: all five, as before
  assert.deepStrictEqual(await run(2), [4, 38]);     // rounds of 12 minutes: a fifth would end at 50
  assert.deepStrictEqual(await run(4), [3, 32]);     // Dec 28 2026: rounds of 14 minutes
  assert.deepStrictEqual(await run(20), [2, 50]);
});
