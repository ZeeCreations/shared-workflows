// Setup check: a new program is set up only when runners serve its exact repo and its board card landed.
const test = require("node:test");
const assert = require("node:assert");
const { check, setupEvent } = require("../scripts/setup-check.js");
const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
const org = (labels, rec) => async (url) => (/registry\/board/.test(url) ? (rec ? res(200, rec) : res(404, {}))
  : /runner-groups\?/.test(url) ? res(200, { runner_groups: [{ id: 1, name: "Default", visibility: "all", allows_public_repositories: false }] })
  : /api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url) ? res(200, { private: true })
  : res(200, { runners: labels.map((l) => ({ name: l, status: "online", runner_group_id: 1, labels: [{ name: l }] })) }));
const base = { app: "new-app", name: "New App", repo: "ZeeCreations/New-App", env: { RUNNERS_TOKEN: "r", MASTER_BOARD_TOKEN: "b" }, url: "https://b", log: () => {} };

test("passes with both platforms served and the card landed", async () => {
  const sent = [];
  const r = await check({ ...base, fetchFn: org(["Windows", "macOS"]), push: async (ev) => { sent.push(ev); return { ok: true, status: 201 }; } });
  assert.strictEqual(r.ok, true); assert.strictEqual(sent[0].target.project_id, "sof-app-new-app"); assert.strictEqual(sent[0].data.lane, "cooking"); assert.strictEqual(sent[0].data.waiting_on, "");
});
test("fails with no Mac (and pushes nothing), with a refused push, and on bad input", async () => {
  let n = 0; const push = async () => { n++; return { ok: false, why: "HTTP 401" }; };
  assert.strictEqual((await check({ ...base, fetchFn: org(["Windows"]), push })).ok, false); assert.strictEqual(n, 0);
  assert.strictEqual((await check({ ...base, fetchFn: org(["Windows", "macOS"]), push })).ok, false); assert.strictEqual(n, 1);
  assert.strictEqual((await check({ ...base, repo: "x", push })).ok, false);
  assert.strictEqual((await check({ ...base, app: "Bad Id", push })).ok, false);
});
test("a program already on the board is not pushed over", async () => {
  const r = await check({ ...base, fetchFn: org(["Windows", "macOS"], { ok: true, version: "1.0.0", at: "x" }), push: async () => { throw new Error("pushed"); } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(setupEvent({ id: "a", name: "A", runId: "1" }).facet, "work");
});
