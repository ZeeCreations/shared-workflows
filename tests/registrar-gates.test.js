// Zee hard rule, Dec 24 2026 7:23 PM: the registrar fails when runner scope or the Master Board push is missing/unverified.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { buildersOf, buildRepoOf, runnerStateOf, platformsOf, jobProof, runnerScope, registrationEvent, boardGate, readBoardRecord, writeBoardRecord, boardOwed } = require("../scripts/registrar-gates.js");

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
/** Org runner groups + repo visibility answered like GitHub; everything else goes to fetchFn. */
const withGroups = (fetchFn, { allowsPublic = true, isPrivate = true, visibility = "all", listed = [] } = {}) => async (url, opts) => {
  if (/\/actions\/runner-groups\?/.test(url)) return res(200, { runner_groups: [{ id: 1, name: "Default", visibility, allows_public_repositories: allowsPublic }] });
  if (/\/runner-groups\/1\/runners/.test(url)) { const r = await fetchFn(url, opts); return r; }
  if (/\/runner-groups\/1\/repositories/.test(url)) return res(200, { repositories: listed.map((f) => ({ full_name: f })) });
  if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url)) return res(200, { private: isPrivate });
  return fetchFn(url, opts);
};
const runners = (...xs) => ({ runners: xs.map(([name, status, busy]) => ({ name, status, busy, labels: [{ name: "self-hosted" }, { name: "Windows" }] })) });

test("build repo comes from the manifest; online and idle counted", () => {
  assert.strictEqual(buildRepoOf({ private_repo: "arpeggi5150/AI-Vault" }), "arpeggi5150/AI-Vault");
  assert.strictEqual(buildRepoOf({}), "");
  assert.strictEqual(buildRepoOf({ private_repo: "not a repo" }), "");
  const st = runnerStateOf(runners(["R7-WIN11", "online", true], ["R7-WIN11-AIV-2", "online", false], ["old", "offline", false]).runners);
  assert.deepStrictEqual({ total: st.total, online: st.online, idle: st.idle }, { total: 3, online: 2, idle: 1 });
});

test("runner scope: a personal repo is checked against its own runners, an org repo against the org's", async () => {
  const seen = [];
  const fetchFn = withGroups(async (url, opts) => { seen.push([url, opts.headers.Authorization]); return res(200, runners(["R7-WIN11", "online", false])); });
  const a = await runnerScope({ private_repo: "arpeggi5150/AI-Vault" }, { fetchFn, env: { VAULT_APP_TOKEN: "app", RUNNERS_TOKEN: "org" } });
  assert.strictEqual(a.ok, true); assert.strictEqual(a.scope, "repo");
  assert.strictEqual(seen[0][0], "https://api.github.com/repos/arpeggi5150/AI-Vault/actions/runners?per_page=100");
  assert.strictEqual(seen[0][1], "Bearer app");
  const b = await runnerScope({ private_repo: "ZeeCreations/Software-Manager" }, { fetchFn, env: { VAULT_APP_TOKEN: "app", RUNNERS_TOKEN: "org" } });
  assert.strictEqual(b.ok, true); assert.strictEqual(b.scope, "org");
  assert.strictEqual(seen[1][0], "https://api.github.com/orgs/ZeeCreations/actions/runners?per_page=100");
  assert.strictEqual(seen[1][1], "Bearer org");
});

test("runner scope fails when missing or unverified: no repo, no token, refused, no answer, none online", async () => {
  const ok = async () => res(200, runners(["R7-WIN11", "online", false]));
  assert.strictEqual((await runnerScope({}, { fetchFn: ok, env: { RUNNERS_TOKEN: "x" } })).ok, false);
  assert.match((await runnerScope({ private_repo: "ZeeCreations/X" }, { fetchFn: ok, env: {} })).why, /unverified/);
  assert.match((await runnerScope({ private_repo: "ZeeCreations/X" }, { fetchFn: async () => res(403, {}), env: { RUNNERS_TOKEN: "x" } })).why, /HTTP 403.*unverified/);
  assert.match((await runnerScope({ private_repo: "ZeeCreations/X" }, { fetchFn: async () => { throw new Error("down"); }, env: { RUNNERS_TOKEN: "x" } })).why, /did not answer/);
  const off = await runnerScope({ private_repo: "arpeggi5150/AI-Vault" }, { fetchFn: async () => res(200, runners(["R7-WIN11", "offline", false])), env: { VAULT_TOKEN: "t" } });
  assert.strictEqual(off.ok, false); assert.match(off.why, /Windows: no online self-hosted runner serves arpeggi5150\/AI-Vault/);
});

test("Master Board gate: only a landed push (200/201) passes; missing target or token fails", async () => {
  const ev = registrationEvent({ id: "song-sense", name: "Song Sense", version: "1.0.1", tag: "v1.0.1", repo: "ZeeCreations/Song-Sense-Releases", runId: "9", now: () => "2026-12-25T00:00:00Z" });
  assert.strictEqual(ev.schema_version, "1.0"); assert.strictEqual(ev.facet, "work"); assert.strictEqual(ev.event_id, "registrar-9-song-sense-1.0.1");
  assert.strictEqual(ev.data.lane, "done"); assert.ok(ev.evidence[0].url.endsWith("/releases/tag/v1.0.1"));
  assert.strictEqual((await boardGate(ev, { url: "https://b", token: "t", push: async () => ({ ok: true, status: 201 }) })).ok, true);
  assert.strictEqual((await boardGate(ev, { url: "https://b", token: "t", push: async () => ({ ok: false, why: "HTTP 403" }) })).ok, false);
  assert.match((await boardGate(ev, { url: "", token: "t", push: async () => ({ ok: true }) })).why, /missing/);
  assert.match((await boardGate(ev, { url: "https://b", token: "", push: async () => ({ ok: true }) })).why, /MASTER_BOARD_TOKEN/);
});

test("registrar wires both gates: scope before registering (also in a dry run), board after the read-back", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "scripts", "registrar.js"), "utf8");
  const scopeAt = src.indexOf("const scope = await runnerScope(m, {"), dryAt = src.indexOf("if (dry) {", scopeAt), failAt = src.indexOf('step: "runner scope"'), registerAt = src.indexOf('run("register.js"');
  assert.ok(scopeAt > 0 && dryAt > scopeAt && failAt > dryAt && registerAt > failAt, "scope is checked first, and a failed scope stops registering");
  assert.ok(src.lastIndexOf("await pushBoard(") > src.lastIndexOf('run("gate.js"'), "the board push comes after the read-back");
  const wf = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "public-registry.yml"), "utf8");
  for (const s of ["RUNNERS_TOKEN: ${{ secrets.RUNNERS_TOKEN }}", "MASTER_BOARD_TOKEN: ${{ secrets.MASTER_BOARD_TOKEN }}", "VAULT_APP_TOKEN: ${{ steps.vault-token.outputs.token }}"]) assert.ok(wf.includes(s), s);
});

const NOW = Date.parse("2026-12-25T03:00:00Z");
const job = (runner_name, labels, status, completed_at = null) => ({ runner_name, labels, status, completed_at });
/** AI-Vault as it is: the runner list is refused, jobs can be read. */
const vaultApi = (jobs, calls = []) => async (url, opts) => {
  calls.push(url);
  if (/\/actions\/runners/.test(url)) return res(403, {});
  if (/runs\?status=in_progress/.test(url)) return res(200, { workflow_runs: [{ id: 1 }] });
  if (/runs\?status=completed/.test(url)) return res(200, { workflow_runs: [{ id: 2 }, { id: 1 }] });
  return res(200, { jobs: jobs[/runs\/(\d+)\/jobs/.exec(url)[1]] || [] });
};
const VAULT = { private_repo: "arpeggi5150/AI-Vault" };

test("each platform needs its own runner: an online Windows machine does not serve macOS jobs", async () => {
  const both = withGroups(async () => res(200, { runners: [{ name: "R7", status: "online", labels: [{ name: "Windows" }] }, { name: "Mac", status: "offline", labels: [{ name: "macOS" }] }] }));
  const r = await runnerScope({ private_repo: "ZeeCreations/X" }, { platforms: ["windows", "mac", "web"], fetchFn: both, env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.platforms.windows.ok, true); assert.strictEqual(r.platforms.macos.ok, false);
  assert.deepStrictEqual(platformsOf(["mac", "Windows", "web", "macos"]), ["windows", "macos"]);
});

test("runner list refused: the repo's own jobs are the proof, per platform (AI-Vault run 51712353347)", async () => {
  const jobs = { 1: [job("R7-WIN11", ["self-hosted", "Windows"], "in_progress")], 2: [job("", ["self-hosted", "macOS"], "completed", "2026-12-25T02:00:00Z")] };
  const calls = [], cache = new Map(), opts = { fetchFn: vaultApi(jobs, calls), env: { VAULT_APP_TOKEN: "app" }, now: NOW, cache };
  const w = await runnerScope(VAULT, { ...opts, platforms: ["windows"] });
  assert.strictEqual(w.ok, true); assert.match(w.why, /R7-WIN11 is running a job of this repo now/);
  const n = calls.length; await runnerScope(VAULT, { ...opts, platforms: ["windows"] });
  assert.strictEqual(calls.length, n, "one run asks once per repo");
  const m = await runnerScope(VAULT, { ...opts, platforms: ["windows", "macos"] });
  assert.strictEqual(m.ok, false); assert.match(m.why, /macOS: no self-hosted runner took a job/);
  const none = await runnerScope(VAULT, { fetchFn: async () => res(403, {}), env: { VAULT_APP_TOKEN: "app" }, now: NOW });
  assert.strictEqual(none.ok, false); assert.match(none.why, /unverified/);
});

test("a Mac file built on Windows is proven by the Windows runner, only when the manifest says so (Kami Garden v1.2.3568)", async () => {
  const jobs = { 1: [job("ALIENWARE-R9-AIV-1", ["self-hosted", "Windows"], "in_progress")], 2: [] };
  const opts = { fetchFn: vaultApi(jobs), env: { VAULT_APP_TOKEN: "app" }, now: NOW, platforms: ["windows", "macos"] };
  assert.strictEqual((await runnerScope({ ...VAULT, built_on: { macos: "windows" } }, opts)).ok, true);
  assert.strictEqual((await runnerScope(VAULT, opts)).ok, false);
  // The computer that builds it must still be there.
  const gone = await runnerScope({ ...VAULT, built_on: { macos: "windows" } }, { ...opts, fetchFn: vaultApi({ 1: [], 2: [] }) });
  assert.strictEqual(gone.ok, false); assert.match(gone.why, /Windows: no self-hosted runner/);
  for (const odd of [{ macos: "linux" }, { macos: "" }, { macos: null }, "windows", ["windows"], null]) assert.deepStrictEqual(buildersOf({ built_on: odd }, ["windows", "macos"]), ["windows", "macos"]);
});

test("a job proves a runner only if self-hosted, labelled, taken by a runner, and at most 24 hours old", () => {
  const L = ["self-hosted", "Windows"], at = "2026-12-25T01:00:00Z";
  assert.strictEqual(jobProof([job("A", L, "completed", at)], "windows", NOW).name, "A");
  assert.strictEqual(jobProof([job("A", L, "completed", "2026-12-23T01:00:00Z")], "windows", NOW), null);
  assert.strictEqual(jobProof([job("", L, "completed", at), job(null, L, "queued")], "windows", NOW), null);
  assert.strictEqual(jobProof([job("GitHub Actions 1", ["windows-latest"], "completed", at)], "windows", NOW), null);
  assert.strictEqual(jobProof([job("A", ["self-hosted"], "completed", at)], "windows", NOW), null);
});

test("a failed board push stays owed until it lands; the daily audit does not push releases from before the rule", () => {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "board-"));
  assert.strictEqual(readBoardRecord(dir, "x"), null);
  writeBoardRecord(dir, "x", { version: "1.0.0", ok: false, why: "HTTP 502" });
  assert.strictEqual(boardOwed(readBoardRecord(dir, "x"), "1.0.0", { audit: true }), true);
  writeBoardRecord(dir, "x", { version: "1.0.0", ok: true });
  assert.strictEqual(boardOwed(readBoardRecord(dir, "x"), "1.0.0"), false);
  assert.strictEqual(boardOwed(readBoardRecord(dir, "x"), "1.0.1", { audit: true }), true);
  assert.strictEqual(boardOwed(null, "1.0.0"), true); assert.strictEqual(boardOwed(null, "1.0.0", { audit: true }), false);
  fs.rmSync(dir, { recursive: true });
});

test("runner group access: a public repo is not served by a group that refuses public repos (Dec 25 2026, PR #61)", async () => {
  const list = async () => res(200, { runners: [{ name: "DESKTOP-ILE9VD2", status: "online", busy: false, runner_group_id: 1, labels: [{ name: "self-hosted" }, { name: "Windows" }] }] });
  const pub = await runnerScope({ private_repo: "ZeeCreations/shared-workflows" }, { fetchFn: withGroups(list, { allowsPublic: false, isPrivate: false }), env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(pub.ok, false); assert.match(pub.why, /no online self-hosted runner serves ZeeCreations\/shared-workflows .*does not allow public repositories/);
  const priv = await runnerScope({ private_repo: "ZeeCreations/Software-Manager" }, { fetchFn: withGroups(list, { allowsPublic: false, isPrivate: true }), env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(priv.ok, true);
  const notListed = await runnerScope({ private_repo: "ZeeCreations/X" }, { fetchFn: withGroups(list, { visibility: "selected", listed: ["ZeeCreations/Y"] }), env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(notListed.ok, false); assert.match(notListed.why, /does not list ZeeCreations\/X/);
  const groupsRefused = await runnerScope({ private_repo: "ZeeCreations/X" }, { fetchFn: async (u) => (/runner-groups/.test(u) ? res(403, {}) : list()), env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(groupsRefused.ok, false); assert.match(groupsRefused.why, /runner groups .*unverified/);
  // Setup check run 51729100546: the visibility read sent "Bearer " with no token and GitHub refused it.
  const sent = [];
  const tokenOnly = async (u, o) => { sent.push(o.headers.Authorization); if (/runner-groups\?/.test(u)) return res(200, { runner_groups: [{ id: 1, name: "Default", visibility: "all", allows_public_repositories: false }] }); if (/repos\/[^/]+\/[^/]+$/.test(u)) return o.headers.Authorization ? res(200, { private: false }) : res(401, {}); return list(); };
  const viaToken = await runnerScope({ private_repo: "ZeeCreations/shared-workflows" }, { fetchFn: tokenOnly, env: { RUNNERS_TOKEN: "x" } });
  assert.match(viaToken.why, /does not allow public repositories/); assert.ok(!sent.includes("Bearer "), "never an empty bearer");
  // Setup check run 51729583621: the org runner list has no runner_group_id; the group's own list places the runner.
  const noId = async () => res(200, { runners: [{ name: "LuisV-PC", status: "online", busy: false, labels: [{ name: "Windows" }] }] });
  const placed = await runnerScope({ private_repo: "ZeeCreations/shared-workflows" }, { fetchFn: withGroups(noId, { allowsPublic: false, isPrivate: false }), env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(placed.ok, false); assert.match(placed.why, /does not allow public repositories/);
  const orphan = await runnerScope({ private_repo: "ZeeCreations/X" }, { fetchFn: async (u) => (/runner-groups\?/.test(u) ? res(200, { runner_groups: [{ id: 1, name: "Default", visibility: "all", allows_public_repositories: true }] }) : /runner-groups\/1\/runners/.test(u) ? res(200, { runners: [] }) : /repos\/[^/]+\/[^/]+$/.test(u) ? res(200, { private: true }) : noId()), env: { RUNNERS_TOKEN: "x" } });
  assert.strictEqual(orphan.ok, false); assert.match(orphan.why, /in no runner group/);
});

test("runner scope: a personal repo the pipeline can't read says to move it into the org", async () => {
  const { personalHint } = require("../scripts/registrar-gates");
  assert.strictEqual(personalHint("arpeggi5150/AI-Vault"), "");
  assert.strictEqual(personalHint("ZeeCreations/Brain-Garden"), "");
  assert.match(personalHint("arpeggi5150/Systems-Buddy"), /personal-account repo: .*move it and its -Releases repo into ZeeCreations/);
  const r = await runnerScope({ private_repo: "arpeggi5150/Systems-Buddy" }, { fetchFn: async () => ({ ok: false, status: 404, json: async () => ({}) }), env: { VAULT_TOKEN: "t" } });
  assert.strictEqual(r.ok, false); assert.match(r.why, /HTTP 404.*personal-account repo/);
});

test("repo visibility: GitHub's rate limit without a token does not fail the scope while the run's own token answers (run 51745966976)", async () => {
  const list = async () => res(200, { runners: [{ name: "R7-WIN11", status: "online", busy: false, runner_group_id: 1, labels: [{ name: "self-hosted" }, { name: "Windows" }] }] });
  const answer = (run) => async (u, o) => (/runner-groups\?/.test(u) ? res(200, { runner_groups: [{ id: 1, name: "Default", visibility: "all", allows_public_repositories: false }] }) : /repos\/[^/]+\/[^/]+$/.test(u) ? (o.headers.Authorization === "Bearer run" ? run : res(403, {})) : list());
  const m = { private_repo: "ZeeCreations/RoomPerfect" };
  assert.strictEqual((await runnerScope(m, { fetchFn: answer(res(404, {})), env: { RUNNERS_TOKEN: "x", GITHUB_TOKEN: "run" } })).ok, true);
  assert.match((await runnerScope(m, { fetchFn: answer(res(200, { private: false })), env: { RUNNERS_TOKEN: "x", GITHUB_TOKEN: "run" } })).why, /does not allow public repositories/);
  assert.match((await runnerScope(m, { fetchFn: answer(res(404, {})), env: { RUNNERS_TOKEN: "x" } })).why, /could not tell whether .*403/);
});

test("an audit of one program pushes the card of a release from before the rule; the daily audit does not", () => {
  const src = fs.readFileSync(path.join(__dirname, "../scripts/registrar.js"), "utf8");
  assert.match(src, /boardOwed\(readBoardRecord\(outDir, id\), d\.version, \{ audit: audit && !only \}\)/);
});

test("embedded engine: the Vault registration is read back and its board card is the Registrar's (Sound Engine Suite, Dec 25 2026)", () => {
  const { embeddedReadBack } = require("../scripts/registrar-gates");
  const m = { id: "sound-engine-suite", kind: "embedded-engine", version: "0.2.0", hosts: ["tabgarden"], public_repo: null };
  const e = { id: "sound-engine-suite" };
  assert.deepStrictEqual(embeddedReadBack(m, e, "0.2.0\n").ok, true);
  assert.match(embeddedReadBack(m, null, "0.2.0").why, /software-registry/);
  assert.match(embeddedReadBack({ ...m, hosts: [] }, e, null).why, /host/);
  assert.match(embeddedReadBack(m, e, "0.3.0").why, /not VERSION 0\.3\.0/);
  assert.strictEqual(embeddedReadBack({ ...m, kind: "library" }, e, null).ok, false);
  const ev = registrationEvent({ id: "sound-engine-suite", name: "Sound Engine Suite", version: "0.2.0", tag: "", repo: null, runId: "9", statusLine: "registered v0.2.0 (embedded engine)", evidence: [{ url: "https://x/app-manifest.json", label: "app-manifest.json" }] });
  assert.strictEqual(ev.target.project_id, "sof-app-sound-engine-suite");
  assert.strictEqual(ev.data.status_line, "registered v0.2.0 (embedded engine)");
  assert.strictEqual(ev.evidence[0].label, "app-manifest.json");
  // Owed until a push for this version lands, also on the daily run (no release run exists to push it).
  assert.strictEqual(boardOwed(null, "0.2.0"), true);
  assert.strictEqual(boardOwed({ ok: true, version: "0.2.0" }, "0.2.0"), false);
  assert.strictEqual(boardOwed({ ok: true, version: "0.2.0" }, "0.3.0"), true);
  const src = fs.readFileSync(path.join(__dirname, "..", "scripts", "registrar.js"), "utf8");
  assert.ok(src.indexOf('m.kind === "embedded-engine"') < src.indexOf('if (!REPO_RE.test(String(m.public_repo || ""))) continue;'), "embedded engines are handled before repo-less manifests are skipped");
});

test("a release that can't be registered is told on its card, once per cause", () => {
  const { failureEvent, failureTold, registrationEvent } = require("../scripts/registrar-gates");
  const f = { id: "kami-garden-loot-editor", version: "0.1.2", step: "one library", error: "its manifest doesn't say how it works with the one library (one_library)" }, ev = failureEvent(f, { name: "Loot Editor", repo: "ZeeCreations/X-Releases" });
  assert.equal(ev.data.lane, "blocked"); assert.match(ev.data.status_line, /^v0\.1\.2 is built but not registered/); assert.match(ev.data.waiting_on, /^one library: its manifest/); assert.match(ev.data.next_action, /Nothing for Zee/);
  assert.equal(ev.target.project_id, "sof-app-kami-garden-loot-editor");
  const rec = { ok: true, why: ev.data.waiting_on, status: ev.data.status_line };
  assert.ok(failureTold(rec, ev)); assert.ok(!failureTold({ ...rec, ok: false }, ev)); assert.ok(!failureTold(rec, failureEvent({ ...f, error: "something else" }))); assert.ok(!failureTold(rec, failureEvent({ ...f, version: "0.1.3" }))); assert.ok(!failureTold(null, ev));
  assert.equal(registrationEvent({ id: f.id, version: "0.1.2" }).data.waiting_on, "");
});
test("the board not answering, GitHub not answering and the registry itself get no card", () => {
  const { failureEvent } = require("../scripts/registrar-gates");
  for (const f of [{ id: "a", step: "Master Board push: unreachable" }, { id: "a", step: "read releases", error: "HTTP 502" }, { id: "software-registry", step: "x" }]) assert.equal(failureEvent(f), null);
});
test("a long cause is cut at a word", () => {
  const w = require("../scripts/registrar-gates").failureEvent({ id: "a", version: "1.0.0", step: "register", error: "word ".repeat(80) }).data.waiting_on; assert.ok(w.length <= 200 && /word…$/.test(w), w);
});
