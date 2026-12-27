// node --test tests/merge-bot.test.js — the merge bot's gates and one-repo run over a fake GitHub, no network.
const test = require("node:test");
const assert = require("node:assert");
const B = require("../scripts/merge-bot.js");

const REPO = "ZeeCreations/App";
const HEAD = "a".repeat(40);
const cfg = (extra = {}) => ({
  mode: "dry-run", kill_switch: false, kill_label: "merge-bot-stop", queue_label: "merge-queue", hold_label: "hold",
  org: "ZeeCreations", self_repo: "ZeeCreations/shared-workflows", queue_actors: ["arpeggi5150"], rate: { reserve: 100 },
  audit: { store: null }, board: { target: null },
  repos: { [REPO]: { allowed_bases: ["main"], merge_method: "squash", required_checks: [{ name: "test", app_slug: "github-actions", app_id: 15368 }] } },
  ...extra,
});
const pr = (n = 1, extra = {}) => ({
  number: n, state: "open", draft: false, merged: false, body: "", mergeable: true, mergeable_state: "clean",
  labels: [{ name: "merge-queue" }], head: { sha: HEAD, ref: "feature", repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } }, ...extra,
});
const committed = (sha = HEAD, date = "2026-12-20T10:00:00Z") => ({ event: "committed", sha, committer: { date } });
const labeled = (who = "arpeggi5150", at = "2026-12-20T11:00:00Z", name = "merge-queue") => ({ event: "labeled", actor: { login: who }, label: { name }, created_at: at });
const run = (extra = {}) => ({ id: 1, name: "test", head_sha: HEAD, status: "completed", conclusion: "success", completed_at: "2026-12-20T10:30:00Z", app: { slug: "github-actions", id: 15368 }, ...extra });
const rc = () => cfg().repos[REPO];

// ---------- config ----------
test("config: shipped config is valid, dry-run, and manages nothing yet", () => {
  const shipped = require("../merge-bot/config.json");
  assert.deepStrictEqual(B.validateConfig(shipped), []);
  assert.strictEqual(shipped.mode, "dry-run");
});
test("config: live without an audit store is refused; bad check entries are refused", () => {
  assert.match(B.validateConfig(cfg({ mode: "live" })).join(), /audit\.store/);
  const bad = cfg(); bad.repos[REPO].required_checks = [{ name: "test" }];
  assert.match(B.validateConfig(bad).join(), /app_slug/);
  assert.match(B.validateConfig(cfg({ repos: { "Other/x": { allowed_bases: ["main"] } } })).join(), /not in ZeeCreations/);
});
test("enrollment: only listed repos, never shared-workflows", () => {
  const c = cfg(); c.repos["ZeeCreations/shared-workflows"] = { allowed_bases: ["main"] };
  assert.deepStrictEqual(B.managedRepos(c), [REPO]);
});

// ---------- Merge-After ----------
test("Merge-After: strict syntax, org only, one predecessor", () => {
  const o = { org: "ZeeCreations", self: { repo: REPO, number: 5 } };
  assert.deepStrictEqual(B.parseMergeAfter("x\nMerge-After: ZeeCreations/Software-Manager#39\n", o).ref, { repo: "ZeeCreations/Software-Manager", number: 39 });
  assert.strictEqual(B.parseMergeAfter("no marker", o).ref, null);
  assert.match(B.parseMergeAfter("Merge-After: ZeeCreations/App #3", o).reason, /malformed/);
  assert.match(B.parseMergeAfter("merge-after: ZeeCreations/App#3", o).reason, /malformed/);
  assert.match(B.parseMergeAfter("Merge-After: Evil/App#3", o).reason, /outside ZeeCreations/);
  assert.match(B.parseMergeAfter("Merge-After: ZeeCreations/App#3\nMerge-After: ZeeCreations/App#4", o).reason, /more than one/);
  assert.ok(B.parseMergeAfter("Merge-After: ZeeCreations/App#3\nMerge-After: ZeeCreations/App#3", o).ok, "the same marker twice is one predecessor");
  assert.match(B.parseMergeAfter("Merge-After: ZeeCreations/App#5", o).reason, /circular/);
});
test("predecessor: merged passes, open waits, closed-not-merged blocks, circular blocks, unreadable blocks", async () => {
  const db = {};
  const get = async (r, n) => db[`${r}#${n}`] || null;
  const p = pr(2, { body: "Merge-After: ZeeCreations/App#1" });
  db[`${REPO}#1`] = pr(1, { merged: true, state: "closed" });
  assert.ok((await B.predecessorGate(p, cfg(), get)).ok);
  db[`${REPO}#1`] = pr(1);
  const w = await B.predecessorGate(p, cfg(), get); assert.strictEqual(w.kind, "wait");
  db[`${REPO}#1`] = pr(1, { state: "closed", merged: false });
  assert.match((await B.predecessorGate(p, cfg(), get)).reason, /closed without merging/);
  db[`${REPO}#1`] = pr(1, { body: "Merge-After: ZeeCreations/App#2" });
  assert.match((await B.predecessorGate(p, cfg(), get)).reason, /circular/);
  delete db[`${REPO}#1`];
  assert.match((await B.predecessorGate(p, cfg(), get)).reason, /could not be read/);
  db[`${REPO}#1`] = pr(1, { merged: "true" });
  assert.strictEqual((await B.predecessorGate(p, cfg(), get)).kind, "wait", "merged must be exactly true");
});

// ---------- queue label ----------
test("queue: allowlisted label after the last push passes", () => {
  const q = B.queueGate(pr(), [committed(), labeled()], cfg());
  assert.ok(q.ok); assert.strictEqual(q.queued_by, "arpeggi5150");
});
test("queue: unauthorized labeler refused", () => {
  assert.match(B.queueGate(pr(), [committed(), labeled("mallory")], cfg()).reason, /mallory.*not in queue_actors/);
});
test("queue: push after the label refused until re-queued", () => {
  const later = committed("b".repeat(40), "2026-12-20T12:00:00Z");
  assert.match(B.queueGate(pr(1, { head: { sha: "b".repeat(40), repo: { full_name: REPO } } }), [committed(), labeled(), later], cfg()).reason, /push came after/);
  assert.match(B.queueGate(pr(), [committed(), labeled(), { event: "head_ref_force_pushed" }], cfg()).reason, /push came after/);
  const requeued = [committed(), labeled(), later, labeled("arpeggi5150", "2026-12-20T13:00:00Z")];
  assert.ok(B.queueGate(pr(1, { head: { sha: "b".repeat(40), repo: { full_name: REPO } } }), requeued, cfg()).ok);
});
test("queue: removed label, missing label, forward-dated commit", () => {
  assert.match(B.queueGate(pr(), [committed(), labeled(), { event: "unlabeled", label: { name: "merge-queue" } }], cfg()).reason, /removed/);
  assert.strictEqual(B.queueGate(pr(1, { labels: [] }), [], cfg()).kind, "skip");
  assert.match(B.queueGate(pr(), [committed(HEAD, "2026-12-21T00:00:00Z"), labeled()], cfg()).reason, /dated after/);
});

// ---------- pull request / mergeable ----------
test("pr: draft, hold, fork, base", () => {
  assert.strictEqual(B.prGate(pr(1, { draft: true }), cfg(), rc()).kind, "skip");
  assert.strictEqual(B.prGate(pr(1, { labels: [{ name: "merge-queue" }, { name: "hold" }] }), cfg(), rc()).kind, "skip");
  assert.match(B.prGate(pr(1, { head: { sha: HEAD, repo: { full_name: "someone/App" } } }), cfg(), rc()).reason, /fork/);
  assert.match(B.prGate(pr(1, { head: { sha: HEAD, repo: null } }), cfg(), rc()).reason, /fork/);
  assert.match(B.prGate(pr(1, { base: { ref: "dev", repo: { full_name: REPO } } }), cfg(), rc()).reason, /not an allowed base/);
});
test("mergeable: null defers, conflict blocks, only clean passes", () => {
  assert.strictEqual(B.mergeableGate(pr(1, { mergeable: null })).kind, "wait");
  assert.strictEqual(B.mergeableGate(pr(1, { mergeable_state: "unknown" })).kind, "wait");
  assert.match(B.mergeableGate(pr(1, { mergeable: false, mergeable_state: "dirty" })).reason, /conflict/);
  assert.match(B.mergeableGate(pr(1, { mergeable_state: "blocked" })).reason, /blocked/);
  assert.ok(B.mergeableGate(pr()).ok);
});

// ---------- checks ----------
const cg = (runs, extra = {}) => B.checksGate({ headSha: HEAD, runs, statuses: [], files: [{ filename: "src/a.js", status: "modified" }], rc: { ...rc(), ...extra } });
test("checks: green passes; red, queued, missing block or wait", () => {
  assert.ok(cg([run()]).ok);
  assert.match(cg([run({ conclusion: "failure" })]).reason, /failure/);
  assert.match(cg([run({ conclusion: "cancelled" })]).reason, /cancelled/);
  assert.match(cg([run({ conclusion: "skipped" })]).reason, /skipped/);
  assert.strictEqual(cg([run({ status: "queued", conclusion: null })]).kind, "wait");
  assert.strictEqual(cg([]).kind, "wait");
});
test("checks: spoofed name from the wrong App blocks", () => {
  assert.match(cg([run(), run({ id: 2, app: { slug: "evil-app", id: 999 } })]).reason, /spoofed/);
  assert.match(cg([run({ app: { slug: "github-actions", id: 1 } })]).reason, /spoofed/);
});
test("checks: duplicates block unless latest-completed policy", () => {
  const two = [run({ id: 1, conclusion: "failure", completed_at: "2026-12-20T10:00:00Z" }), run({ id: 2, completed_at: "2026-12-20T11:00:00Z" })];
  assert.match(cg(two).reason, /ambiguous/);
  assert.ok(cg(two, { duplicate_checks: "latest-completed" }).ok);
  assert.match(cg([two[1], { ...two[0], completed_at: "2026-12-20T12:00:00Z" }], { duplicate_checks: "latest-completed" }).reason, /failure/);
});
test("checks: all-success policy (push + pull_request runs of one job)", () => {
  const two = [run({ id: 1 }), run({ id: 2 })];
  assert.ok(cg(two, { duplicate_checks: "all-success" }).ok);
  assert.match(cg([run({ id: 1 }), run({ id: 2, conclusion: "failure" })], { duplicate_checks: "all-success" }).reason, /one of 2 runs\) concluded failure/);
  assert.strictEqual(cg([run({ id: 1 }), run({ id: 2, status: "in_progress", conclusion: null })], { duplicate_checks: "all-success" }).kind, "wait");
  assert.match(cg([run(), run({ id: 3, app: { slug: "evil", id: 9 } })], { duplicate_checks: "all-success" }).reason, /spoofed/);
});
test("checks: run on another commit blocks", () => {
  assert.match(cg([run({ head_sha: "c".repeat(40) })]).reason, /another commit/);
});
test("checks: empty config fails closed except explicit docs-only", () => {
  const x = (names, docs) => B.checksGate({ headSha: HEAD, runs: [], statuses: [], files: names.map((filename) => ({ filename, status: "modified" })), rc: { allowed_bases: ["main"], required_checks: [], docs_only_paths: docs } });
  assert.match(x(["README.md"], undefined).reason, /fail closed/);
  assert.ok(x(["README.md", "docs/a/b.md"], ["*.md", "docs/**"]).ok);
  assert.match(x(["README.md", "src/x.js"], ["*.md", "docs/**"]).reason, /fail closed/);
  assert.match(x([], ["*.md"]).reason, /fail closed/);
});
test("checks: legacy status only by named creator", () => {
  const r = { ...rc(), required_checks: [{ status: "ci/legacy", creator: "ci-bot" }] };
  const s = (login, state = "success") => ({ context: "ci/legacy", state, creator: { login } });
  assert.ok(B.checksGate({ headSha: HEAD, runs: [], statuses: [s("ci-bot")], files: [], rc: r }).ok);
  assert.match(B.checksGate({ headSha: HEAD, runs: [], statuses: [s("ci-bot"), s("mallory")], files: [], rc: r }).reason, /spoofed/);
  assert.match(B.checksGate({ headSha: HEAD, runs: [], statuses: [s("ci-bot", "failure")], files: [], rc: r }).reason, /failure/);
});

// ---------- whole run over a fake GitHub ----------
function fake({ prs = {}, timelines = {}, runs = [], killIssues = [], remaining = 4000, mergeStatus = 200, onMerge, headAfter, files = [{ filename: "src/a.js", status: "modified" }], pushAt = "2026-12-20T10:30:00Z", pushSha, changeAfter } = {}) {
  const calls = [];
  const rate = { remaining, reset: 1, limit: 5000 };
  let prReads = {};
  const reply = (status, json) => ({ status, json, text: JSON.stringify(json) });
  const request = async (method, url, opts = {}) => {
    calls.push(`${method} ${url}`);
    let m;
    if ((m = /\/issues\?state=open&labels=merge-bot-stop/.exec(url))) return reply(200, killIssues);
    if ((m = /\/repos\/(.+)\/pulls\?state=open/.exec(url))) return reply(200, Object.values(prs).filter((p) => p.state === "open" && p.base.repo.full_name === m[1]).map((p) => ({ number: p.number, labels: p.labels })));
    if ((m = /\/repos\/(.+)\/pulls\/(\d+)\/merge$/.exec(url))) {
      const p = prs[`${m[1]}#${m[2]}`];
      if (onMerge) onMerge(opts.body);
      if (mergeStatus === 200 && opts.body.sha === p.head.sha) { p.merged = true; p.state = "closed"; p.merge_commit_sha = "m".repeat(40); return reply(200, { merged: true }); }
      return reply(mergeStatus === 200 ? 409 : mergeStatus, { message: "Head branch was modified" });
    }
    if ((m = /\/repos\/(.+)\/pulls\/(\d+)\/files/.exec(url))) return reply(200, files);
    if (/\/activity\?/.test(url)) { const k = Object.keys(prs)[0]; return reply(200, [{ after: pushSha || prs[k].head.sha, timestamp: pushAt, activity_type: "push" }]); }
    if ((m = /\/repos\/(.+)\/pulls\/(\d+)$/.exec(url))) {
      const k = `${m[1]}#${m[2]}`; prReads[k] = (prReads[k] || 0) + 1;
      if (headAfter && prReads[k] > 1 && headAfter[k]) prs[k].head = { ...prs[k].head, sha: headAfter[k] };
      if (changeAfter && prReads[k] > 1 && changeAfter[k]) Object.assign(prs[k], changeAfter[k]);
      return prs[k] ? reply(200, JSON.parse(JSON.stringify(prs[k]))) : reply(404, {});
    }
    if ((m = /\/repos\/(.+)\/issues\/(\d+)\/timeline/.exec(url))) return reply(200, timelines[`${m[1]}#${m[2]}`] || []);
    if (/check-runs/.test(url)) return reply(200, { total_count: runs.length, check_runs: runs });
    if (/statuses/.test(url)) return reply(200, []);
    return reply(404, {});
  };
  return { gh: { request, rate, rateLine: () => "" }, calls };
}
const audit = (fail = false) => { const recs = []; return { recs, async append(r) { if (fail) throw new Error("disk on fire"); recs.push(r); } }; };
const deps = (f, extra = {}) => ({ cfg: cfg(), gh: f.gh, control: f.gh, audit: audit(), log: () => {}, now: () => "T", ...extra });
const ready = (n = 1, extra = {}) => ({ prs: { [`${REPO}#${n}`]: pr(n) }, timelines: { [`${REPO}#${n}`]: [committed(), labeled()] }, runs: [run()], ...extra });

test("run: dry-run reports would-merge and calls no merge", async () => {
  const f = fake(ready());
  const out = await B.runRepo(REPO, deps(f));
  assert.strictEqual(out.results[0].decision, "would-merge");
  assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
});
test("run: live merges the pinned head and reads it back", async () => {
  let body;
  const f = fake(ready(1, { onMerge: (b) => { body = b; } }));
  const a = audit();
  const out = await B.runRepo(REPO, deps(f, { cfg: cfg({ mode: "live", audit: { store: { type: "github-contents", repo: "ZeeCreations/audit", path: "a.jsonl" } } }), audit: a }));
  assert.deepStrictEqual(body, { sha: HEAD, merge_method: "squash" });
  assert.deepStrictEqual(out.results.map((r) => r.decision), ["merging", "merged"]);
  assert.strictEqual(out.results[1].merge_commit, "m".repeat(40));
  assert.strictEqual(a.recs.length, 2);
});
const live = () => cfg({ mode: "live", audit: { store: { type: "github-contents", repo: "ZeeCreations/audit", path: "a.jsonl" } } });
test("run: audit write failure halts before the merge API", async () => {
  const f = fake(ready());
  const out = await B.runRepo(REPO, deps(f, { cfg: live(), audit: audit(true) }));
  assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
  assert.match(out.results.at(-1).reason, /audit write also failed|audit write failed/);
});
test("run: live mode refuses the local ledger", async () => {
  await assert.rejects(B.runRepo(REPO, deps(fake(ready()), { cfg: live(), audit: B.localAudit("/dev/null") })), /real audit ledger/);
});
test("run: kill switch by config, by label, and flipped mid-run", async () => {
  let f = fake(ready());
  let out = await B.runRepo(REPO, deps(f, { cfg: { ...live(), kill_switch: true } }));
  assert.match(out.results[0].reason, /kill_switch is true/);
  f = fake({ ...ready(), killIssues: [{ number: 9 }] });
  out = await B.runRepo(REPO, deps(f, { cfg: live() }));
  assert.match(out.results[0].reason, /#9 has the merge-bot-stop label/);
  // flipped after the first read: the second read (right before the merge) sees it
  f = fake(ready());
  const kills = [[], [{ number: 10 }]];
  const control = { request: async () => ({ status: 200, json: kills.shift() }) };
  out = await B.runRepo(REPO, deps(f, { cfg: live(), control }));
  assert.strictEqual(out.results.at(-1).decision, "stopped");
  assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
});
test("run: unreadable kill switch counts as on", async () => {
  const control = { request: async () => ({ status: 500, json: null }) };
  const out = await B.runRepo(REPO, deps(fake(ready()), { control }));
  assert.match(out.results[0].reason, /treated as on/);
});
test("run: head moved between gates and merge → start over, no merge", async () => {
  const f = fake({ ...ready(), headAfter: { [`${REPO}#1`]: "d".repeat(40) } });
  const out = await B.runRepo(REPO, deps(f, { cfg: live() }));
  assert.match(out.results.at(-1).reason, /head moved/);
  assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
});
test("run: a 404 listing with a fresh token is retried once (real Dec 20 dry-run, Brain-Garden/SchoolOfLife)", async () => {
  const f = fake(ready());
  let first = true;
  const gh = { ...f.gh, request: async (m, u, o) => { if (first && /pulls\?state=open/.test(u)) { first = false; return { status: 404, json: {}, text: "" }; } return f.gh.request(m, u, o); } };
  const out = await B.runRepo(REPO, deps(f, { gh, sleep: async () => {} }));
  assert.strictEqual(out.results[0].decision, "would-merge");
});
test("run: shared-workflows self-merge refused; unlisted repo ignored", async () => {
  const f = fake();
  const out = await B.runRepo("ZeeCreations/shared-workflows", deps(f));
  assert.strictEqual(out.results[0].decision, "refused");
  assert.strictEqual((await B.runRepo("ZeeCreations/Unlisted", deps(f))).results.length, 0);
  assert.strictEqual(f.calls.length, 0);
});
test("run: order — second waits for the first, then merges after it", async () => {
  const s = ready(1);
  s.prs[`${REPO}#2`] = pr(2, { body: "Merge-After: ZeeCreations/App#1" });
  s.timelines[`${REPO}#2`] = [committed(), labeled()];
  const f = fake(s);
  const a = audit();
  let out = await B.runRepo(REPO, deps(f, { cfg: live(), audit: a }));
  assert.deepStrictEqual(out.results.map((r) => [r.pr, r.decision]), [[1, "merging"], [1, "merged"]], "one merge per run: #2 not touched");
  out = await B.runRepo(REPO, deps(f, { cfg: live(), audit: a }));
  assert.deepStrictEqual(out.results.map((r) => [r.pr, r.decision]), [[2, "merging"], [2, "merged"]]);
  assert.strictEqual(out.results[0].predecessor.merged, true);
  // and while #1 is still open, #2 waits
  const s2 = ready(1); s2.prs[`${REPO}#1`].mergeable = null;
  s2.prs[`${REPO}#2`] = pr(2, { body: "Merge-After: ZeeCreations/App#1" }); s2.timelines[`${REPO}#2`] = [committed(), labeled()];
  out = await B.runRepo(REPO, deps(fake(s2), { cfg: live() }));
  assert.deepStrictEqual(out.results.map((r) => [r.pr, r.decision]), [[1, "waiting"], [2, "waiting"]]);
  assert.match(out.results[1].reason, /predecessor ZeeCreations\/App#1/);
});
test("run: negative cases each block with the reason", async () => {
  const cases = [
    [{ runs: [run({ conclusion: "failure" })] }, /concluded failure/],
    [{ prs: { [`${REPO}#1`]: pr(1, { mergeable: false, mergeable_state: "dirty" }) } }, /conflict/],
    [{ prs: { [`${REPO}#1`]: pr(1, { labels: [{ name: "merge-queue" }, { name: "hold" }] }) } }, /hold/],
    [{ timelines: { [`${REPO}#1`]: [committed(), labeled("mallory")] } }, /not in queue_actors/],
  ];
  for (const [over, re] of cases) {
    const f = fake({ ...ready(), ...over });
    const out = await B.runRepo(REPO, deps(f, { cfg: live() }));
    assert.match(out.results[0].reason, re);
    assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
  }
});
test("run: rate reserve stops the repo before it starves the publisher", async () => {
  const f = fake({ ...ready(), remaining: 50 });
  const out = await B.runRepo(REPO, deps(f, { cfg: live() }));
  assert.strictEqual(out.results.at(-1).decision, "stopped");
  assert.match(out.results.at(-1).reason, /rate reserve/);
  assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
});
test("audit: one create-only file per record (no sha, never overwrites)", async () => {
  const puts = [];
  const gh = { request: async (m, url, o) => { puts.push([m, url, o.body]); return { status: 201 }; } };
  await B.contentsAudit(gh, { repo: "ZeeCreations/merge-bot-audit", path: "ledger" }).append({ ts: "2026-12-21T01:02:03.000Z", repo: REPO, pr: 1, decision: "merged" });
  assert.strictEqual(puts.length, 1);
  assert.match(puts[0][1], /^\/repos\/ZeeCreations\/merge-bot-audit\/contents\/ledger\/2026-12-21\/2026-12-21T01-02-03-000Z-App-1-[0-9a-f]{16}\.json$/);
  assert.strictEqual(puts[0][2].sha, undefined);
  assert.strictEqual(Buffer.from(puts[0][2].content, "base64").toString(), '{"ts":"2026-12-21T01:02:03.000Z","repo":"ZeeCreations/App","pr":1,"decision":"merged"}\n');
  const exists = { request: async () => ({ status: 422 }) };
  await assert.rejects(B.contentsAudit(exists, { repo: "ZeeCreations/merge-bot-audit", path: "ledger" }).append({ repo: REPO, pr: 1, decision: "x" }), /audit write HTTP 422/);
});
test("Fable M1: head pushed after the label (backdated commit) is refused by server push time", async () => {
  const a = (after, timestamp, activity_type = "push") => [{ after, timestamp, activity_type }];
  assert.ok(B.pushGate(pr(), a(HEAD, "2026-12-20T10:30:00Z"), "2026-12-20T11:00:00Z").ok);
  assert.ok(B.pushGate(pr(), a(HEAD, "2026-12-20T10:30:00Z", "branch_creation"), "2026-12-20T11:00:00Z").ok, "a branch's first push (real RoomPerfect#4 dry-run)");
  assert.ok(B.pushGate(pr(), a(HEAD, "2026-12-20T10:30:00Z", "force_push"), "2026-12-20T11:00:00Z").ok);
  assert.match(B.pushGate(pr(), a(HEAD, "2026-12-20T10:30:00Z", "branch_deletion"), "2026-12-20T11:00:00Z").reason, /not a push/);
  assert.match(B.pushGate(pr(), a(HEAD, "2026-12-20T11:30:00Z"), "2026-12-20T11:00:00Z").reason, /pushed after the queue label/);
  assert.match(B.pushGate(pr(), a("b".repeat(40), "2026-12-20T10:00:00Z"), "2026-12-20T11:00:00Z").reason, /latest push/);
  const f = fake({ ...ready(), pushAt: "2026-12-20T12:00:00Z" });
  const out = await B.runRepo(REPO, deps(f, { cfg: live() }));
  assert.match(out.results[0].reason, /pushed after the queue label/);
  assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
});
test("Fable M2: decorated Merge-After markers fail closed", () => {
  const o = { org: "ZeeCreations", self: { repo: REPO, number: 5 } };
  for (const b of ["- Merge-After: ZeeCreations/x#5", "> Merge-After: ZeeCreations/x#5", "**Merge-After:** ZeeCreations/x#5", "`Merge-After: ZeeCreations/x#5`", "Depends: Merge-After: ZeeCreations/x#5"]) {
    assert.strictEqual(B.parseMergeAfter(b, o).kind, "block", b);
  }
});
test("Fable M5: PRs touching .github/ are never bot-merged (incl. renames out of it)", async () => {
  assert.match(B.filesGate([{ filename: ".github/workflows/mac.yml", status: "modified" }]).reason, /\.github/);
  assert.match(B.filesGate([{ filename: "x.yml", previous_filename: ".github/workflows/mac.yml", status: "renamed" }]).reason, /\.github/);
  const f = fake({ ...ready(), files: [{ filename: ".github/workflows/mac.yml", status: "modified" }] });
  const out = await B.runRepo(REPO, deps(f, { cfg: live() }));
  assert.match(out.results[0].reason, /never by the bot/);
});
test("Fable S1: docs-only refuses renames and deletions", () => {
  assert.ok(!B.docsOnly([{ filename: "docs/app.js", previous_filename: "src/app.js", status: "renamed" }], ["docs/**"]));
  assert.ok(!B.docsOnly([{ filename: "docs/a.md", status: "removed" }], ["docs/**"]));
  assert.ok(B.docsOnly([{ filename: "docs/a.md", status: "added" }], ["docs/**"]));
});
test("Fable S2: hold, unqueue or body edit during the run stops the merge", async () => {
  for (const [ch, re] of [[{ labels: [{ name: "merge-queue" }, { name: "hold" }] }, /hold/], [{ labels: [] }, /queue label removed/], [{ body: "Merge-After: ZeeCreations/App#9" }, /body changed/], [{ draft: true }, /draft/]]) {
    const f = fake({ ...ready(), changeAfter: { [`${REPO}#1`]: ch } });
    const out = await B.runRepo(REPO, deps(f, { cfg: live() }));
    assert.match(out.results.at(-1).reason, re);
    assert.ok(!f.calls.some((c) => c.startsWith("PUT")));
  }
});
test("Fable S3: audit failure after a merge is reported as merge-failed (trips the breaker)", async () => {
  let n = 0;
  const a = { async append() { if (++n === 2) throw new Error("ledger down"); } };
  const out = await B.runRepo(REPO, deps(fake(ready()), { cfg: live(), audit: a }));
  assert.strictEqual(out.results.at(-1).decision, "merge-failed");
  assert.match(out.results.at(-1).reason, /merged as m+, but the audit record after the merge failed/);
});
test("glob", () => {
  assert.ok(B.globRe("*.md").test("README.md")); assert.ok(!B.globRe("*.md").test("docs/a.md"));
  assert.ok(B.globRe("docs/**").test("docs/a/b.png")); assert.ok(B.globRe("**/*.md").test("a/b/c.md"));
});

test("board: event shape and lanes", () => {
  const ev = B.boardEvent({ repo: REPO, results: [{ pr: 1, mode: "live", decision: "merged", merge_commit: "m".repeat(40) }, { pr: 2, mode: "live", decision: "waiting", reason: "x" }] }, { runId: "7", now: () => "T" });
  assert.strictEqual(ev.schema_version, "1.0"); assert.strictEqual(ev.facet, "work"); assert.strictEqual(ev.event_id, "merge-bot-7-ZeeCreations/App");
  assert.strictEqual(ev.data.lane, "done"); assert.match(ev.data.status_line, /live: 1 merged, 1 waiting/);
  assert.strictEqual(ev.evidence[0].url, "https://github.com/ZeeCreations/App/pull/1");
  assert.strictEqual(B.boardEvent({ repo: REPO, results: [{ pr: 3, decision: "blocked", reason: "merge conflict" }] }).data.lane, "blocked");
});
test("board: push failure warns and retries, never throws", async () => {
  const logs = []; let n = 0;
  const r = await B.boardPush({}, { url: "https://mb.example.ts.net:8443", token: "t", fetchFn: async () => { n++; throw new Error("down"); }, sleep: async () => {}, log: (s) => logs.push(s) });
  assert.strictEqual(r.ok, false); assert.strictEqual(n, 3); assert.match(logs.at(-1), /failed after retries/);
  let seen;
  const ok = await B.boardPush({ a: 1 }, { url: "https://mb.example.ts.net:8443", token: "t", fetchFn: async (u, o) => { seen = [u, o.headers.authorization]; return { status: 201 }; }, log: () => {} });
  assert.ok(ok.ok); assert.deepStrictEqual(seen, ["https://mb.example.ts.net:8443/api/v1/push", "Bearer t"]);
  assert.strictEqual((await B.boardPush({}, { url: null, token: "t", log: () => {} })).why, "not configured");
});

test("board push: the board's answer counts, not the 200 alone", async () => {
  const push = (body) => B.boardPush({ target: { project_id: "x" } }, { url: "https://mb.example.ts.net:8443", token: "t", fetchFn: async () => ({ status: 200, json: async () => body }), log: () => {} });
  assert.deepStrictEqual(await push({ status: "applied", project_id: "y" }), { ok: true, status: 200, outcome: "applied", card: "y" });
  for (const status of ["triage", "ignored_out_of_order"]) { const r = await push({ status, project_id: null }); assert.strictEqual(r.ok, false); assert.match(r.why, new RegExp(status)); }
});

test("board read-back: every card of the program, no card text, and a refused read is said", async () => {
  const cards = [{ id: "sof-app-save-manager", lane: "done", decision: null, status_line: "secret" }, { id: "save-manager", lane: "waiting_zee", decision: { question: "q" } }, { id: "vigil", lane: "done" }];
  const read = (r) => B.boardRead("sof-app-save-manager", { url: "https://mb.example.ts.net:8443", token: "t", fetchFn: async () => r });
  const line = B.readLine(await read({ status: 200, json: async () => ({ cards }) }));
  assert.strictEqual(line, "Live cards read back: sof-app-save-manager [done], save-manager [waiting_zee] with an open question");
  assert.match(B.readLine(await read({ status: 403 })), /not read back: the central token may not read the board/);
});

test("board: without the read right, the board's own record of the same event is the read-back", async () => {
  const ev = { event_id: "note-1", target: { project_id: "sof-app-x" } }, sent = [];
  const back = (again) => B.boardReadBack(ev, { url: "https://mb.example.ts.net:8443", token: "t", fetchFn: async (u, o) => (u.endsWith("/board") ? { status: 403 } : (sent.push(JSON.parse(o.body)), again)) });
  const says = (body, status = 200) => ({ status, json: async () => body });
  assert.match(await back(says({ status: "duplicate", project_id: "sof-app-x", first_received_at: "T1" })), /^Push confirmed by the board: sof-app-x took this event at T1\. The live card's text was not read/);
  assert.deepStrictEqual(sent, [ev]);
  for (const bad of [says({ status: "applied", project_id: "sof-app-x" }), says({ status: "duplicate", project_id: "sof-app-y", first_received_at: "T1" }), says({}, 500)]) assert.match(await back(bad), /not read back: .*did not confirm the push either/);
});

// ---------- a waiting Mac never holds Windows back (Zee, Dec 26 2026) ----------
const both = () => ({ ...rc(), required_checks: ["windows", "mac"].map((n) => ({ name: n, app_slug: "github-actions", app_id: 15368, platform: n })) });
const win = run({ id: 2, name: "windows" }); const mac = (extra) => run({ id: 3, name: "mac", conclusion: null, ...extra });
const judge = (runs) => B.checksGate({ headSha: HEAD, runs, statuses: [], files: [], rc: both() });
test("mac: in line, running or not started doesn't hold the merge; red does; Windows always counts", () => {
  for (const s of ["queued", "in_progress"]) assert.match(judge([win, mac({ status: s })]).checks[1].later, /comes later/);
  assert.ok(judge([win]).ok);
  assert.match(judge([win, mac({ conclusion: "failure" })]).reason, /"mac" concluded failure/);
  assert.ok(judge([win, mac({ conclusion: "success" })]).ok);
  assert.strictEqual(judge([run({ name: "windows", status: "queued", conclusion: null }), mac({ status: "queued" })]).kind, "wait");
  assert.strictEqual(judge([mac({ status: "queued" })]).kind, "wait");
});
test("mac: a check without a platform still holds, and a Mac alone may not come later", () => {
  assert.strictEqual(B.checksGate({ headSha: HEAD, runs: [run({ status: "queued", conclusion: null })], statuses: [], files: [], rc: rc() }).kind, "wait");
  const c = cfg(); c.repos[REPO].required_checks[0].platform = "mac"; assert.match(B.validateConfig(c).join(), /only beside/);
  c.repos[REPO].required_checks[0].platform = "linux"; assert.match(B.validateConfig(c).join(), /"mac" or "windows"/);
});
test("run: unstable only because of the open Mac check merges; any other open or red check stops it", async () => {
  const c = live(); c.repos[REPO] = both();
  const go = async (runs) => { const f = fake({ ...ready(), prs: { [`${REPO}#1`]: pr(1, { mergeable_state: "unstable" }) }, runs }); const out = await B.runRepo(REPO, deps(f, { cfg: c })); return [out.results.at(-1), f.calls.some((x) => x.startsWith("PUT"))]; };
  let [r, put] = await go([win, mac({ status: "queued" })]); assert.strictEqual(r.decision, "merged"); assert.ok(put);
  [r, put] = await go([win, mac({ status: "queued" }), run({ id: 4, name: "web", status: "in_progress", conclusion: null })]); assert.match(r.reason, /"web" is in_progress/); assert.ok(!put);
  [r, put] = await go([win, mac({ status: "queued" }), run({ id: 4, name: "web", conclusion: "failure" })]); assert.match(r.reason, /"web" concluded failure/); assert.ok(!put);
  [r, put] = await go([win, mac({ conclusion: "failure" })]); assert.match(r.reason, /concluded failure/); assert.ok(!put);
  [r, put] = await go([win, mac({ conclusion: "success" })]); assert.match(r.reason, /no open Mac check/); assert.ok(!put);
});
