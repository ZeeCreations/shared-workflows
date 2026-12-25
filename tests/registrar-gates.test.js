// Zee hard rule, Dec 24 2026 7:23 PM: the registrar fails when runner scope or the Master Board push is missing/unverified.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { buildRepoOf, runnerStateOf, runnerScope, registrationEvent, boardGate } = require("../scripts/registrar-gates.js");

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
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
  const fetchFn = async (url, opts) => { seen.push([url, opts.headers.Authorization]); return res(200, runners(["R7-WIN11", "online", false])); };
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
  assert.strictEqual(off.ok, false); assert.match(off.why, /no online self-hosted runner/);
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
  const scopeAt = src.indexOf("const scope = await runnerScope(m);"), dryAt = src.indexOf("if (dry) {", scopeAt), failAt = src.indexOf('step: "runner scope"'), registerAt = src.indexOf('run("register.js"');
  assert.ok(scopeAt > 0 && dryAt > scopeAt && failAt > dryAt && registerAt > failAt, "scope is checked first, and a failed scope stops registering");
  assert.ok(src.indexOf("await boardGate(") > src.lastIndexOf('run("gate.js"'), "the board push comes after the read-back");
  const wf = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "public-registry.yml"), "utf8");
  for (const s of ["RUNNERS_TOKEN: ${{ secrets.RUNNERS_TOKEN }}", "MASTER_BOARD_TOKEN: ${{ secrets.MASTER_BOARD_TOKEN }}", "VAULT_APP_TOKEN: ${{ steps.vault-token.outputs.token }}"]) assert.ok(wf.includes(s), s);
});
