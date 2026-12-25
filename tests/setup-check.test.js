// Setup check: a new program is set up only when runners serve its exact repo and its board card landed.
const test = require("node:test");
const assert = require("node:assert");
const { check, setupEvent } = require("../scripts/setup-check.js");
const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
const org = (labels, rec) => async (url) => (/registry\/board/.test(url) ? (rec ? res(200, rec) : res(404, {}))
  : /runner-groups\?/.test(url) ? res(200, { runner_groups: [{ id: 1, name: "Default", visibility: "all", allows_public_repositories: false }] })
  : /api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url) ? res(200, { private: true })
  : res(200, { runners: labels.map((l) => ({ name: l, status: "online", runner_group_id: 1, labels: [{ name: l }] })) }));
const base = { app: "new-app", name: "New App", repo: "ZeeCreations/New-App", env: { RUNNERS_TOKEN: "r", MASTER_BOARD_TOKEN: "b" }, url: "https://b", route: async () => [], log: () => {} };

test("passes with both platforms served and the card landed", async () => {
  const sent = [];
  const r = await check({ ...base, fetchFn: org(["Windows", "macOS"]), push: async (ev) => { sent.push(ev); return { ok: true, status: 201 }; } });
  assert.strictEqual(r.ok, true); assert.strictEqual(sent[0].target.project_id, "sof-app-new-app"); assert.strictEqual(sent[0].data.lane, "cooking"); assert.strictEqual(sent[0].data.waiting_on, "");
});
test("fails with no Mac (and pushes a blocked card), with a refused push, and on bad input", async () => {
  let n = 0; const sent = []; const push = async (ev) => { n++; sent.push(ev); return { ok: false, why: "HTTP 401" }; };
  assert.strictEqual((await check({ ...base, fetchFn: org(["Windows"]), push })).ok, false); assert.strictEqual(n, 1);
  assert.strictEqual(sent[0].data.lane, "blocked"); assert.match(sent[0].data.next_action, /macOS/);
  assert.strictEqual((await check({ ...base, fetchFn: org(["Windows", "macOS"]), push })).ok, false); assert.strictEqual(n, 2);
  assert.strictEqual((await check({ ...base, repo: "x", push })).ok, false);
  assert.strictEqual((await check({ ...base, app: "Bad Id", push })).ok, false);
});
test("a program already on the board is not pushed over", async () => {
  const r = await check({ ...base, fetchFn: org(["Windows", "macOS"], { ok: true, version: "1.0.0", at: "x" }), push: async () => { throw new Error("pushed"); } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(setupEvent({ id: "a", name: "A", runId: "1" }).facet, "work");
});

test("a failing runner scope still fails setup, and the board gets a blocked card with the reason and the note", async () => {
  const sent = [];
  const r = await check({ ...base, note: "PR #61 merged via #82", fetchFn: org(["Windows"]), push: async (ev) => { sent.push(ev); return { ok: true, status: 200 }; } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].data.lane, "blocked");
  assert.strictEqual(sent[0].data.status_line, "PR #61 merged via #82; setup check failing: runner scope");
  assert.match(sent[0].data.next_action, /no online self-hosted runner/); assert.ok(sent[0].event_id.endsWith("-blocked"));
});

test("board: false looks and pushes no card, whatever the result", async () => {
  const push = async () => { throw new Error("pushed"); };
  assert.strictEqual((await check({ ...base, board: false, fetchFn: org(["Windows"]), push })).ok, false);
  assert.strictEqual((await check({ ...base, board: false, fetchFn: org(["Windows", "macOS"]), push })).ok, true);
});
test("a missing release route fails setup and the blocked card names it", async () => {
  const sent = [];
  const r = await check({ ...base, fetchFn: org(["Windows", "macOS"]), route: async () => [["web route", false, "no web.firebase_site"]], push: async (ev) => { sent.push(ev); return { ok: true, status: 200 }; } });
  assert.strictEqual(r.ok, false); assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].data.lane, "blocked"); assert.strictEqual(sent[0].data.status_line, "setup check failing: web route");
  assert.match(sent[0].data.next_action, /firebase_site/);
});
