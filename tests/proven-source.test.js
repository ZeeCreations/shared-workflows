// node --test tests/proven-source.test.js — only merged code of a listed app is signed. No network.
const test = require("node:test"), assert = require("node:assert");
const { provenSource, canAsk } = require("../scripts/proven-source.js"); const LIST = require("../data/proven-source.json");
const C = "a".repeat(40), wf = LIST.passmaster.workflow;
const ask = (over = {}, { tag = "v1.0.0", ready = {}, id = "passmaster" } = {}) => {
  const is = { version: "1.0.0", status: "ahead", run: { head_sha: C, head_branch: "main", event: "push", path: `${wf}@refs/heads/main` }, code: 200, ...over };
  const gh = { async request(_, url) {
    const ok = (json) => ({ status: is.code, json });
    if (url === "/repos/Z/App") return { status: 200, json: { default_branch: "main" } };
    if (url === `/repos/Z/App/compare/${C}...main`) return ok({ status: is.status });
    if (url === `/repos/Z/App/contents/VERSION?ref=${C}`) return ok({ content: Buffer.from(`${is.version}\n`).toString("base64") });
    if (url === "/repos/Z/App/actions/runs/7") return ok(is.run);
    throw new Error(url);
  } };
  return provenSource(gh, { id, stageRepo: "Z/App", tag, ready: { commit: C, run_id: 7, ...ready } });
};
const run = (x) => ({ run: { head_sha: C, head_branch: "main", event: "push", path: wf, ...x } });

test("merged code, its own version and its release run: signed", async () => { assert.deepStrictEqual(await ask(), { commit: C, run: 7 }); assert.ok(await ask({ status: "identical", ...run({ event: "workflow_dispatch" }) })); });
test("an app that isn't on the list goes on as before", async () => { assert.strictEqual(await ask({}, { id: "other", ready: { commit: undefined } }), null); assert.strictEqual(await ask({}, { id: "constructor" }), null); });
test("a missing permission is said in every run", async () => {
  const said = []; const gh = (code) => ({ request: async (_, u) => ({ status: /actions/.test(u) ? code : 200, json: {} }) }), o = { id: "passmaster", stageRepo: "Z/App", log: (t) => said.push(t) };
  assert.strictEqual(await canAsk(gh(200), o), true); assert.strictEqual(await canAsk(gh(403), o), false); assert.strictEqual(await canAsk(gh(403), { ...o, id: "other" }), true);
  assert.match(said[0], /can be proven/); assert.match(said[1], /::warning::.*actions\/runs.*403/); assert.strictEqual(said.length, 2);
});
test("anything else is refused, with the reason", async () => {
  await assert.rejects(ask({ status: "diverged" }), /is not on main/); await assert.rejects(ask({ status: "behind" }), /is not on main/);
  await assert.rejects(ask({}, { tag: "v9.9.9" }), /VERSION at aaaaaaa says 1\.0\.0, not 9\.9\.9/); await assert.rejects(ask({ version: "0.5.0" }, { tag: "v0.5.0" }), /before 1\.0\.0/);
  await assert.rejects(ask({}, { tag: "v1.0.0-test.1" }), /plain version/);
  for (const x of [{ head_sha: "b".repeat(40) }, { head_branch: "claude/x" }, { event: "pull_request" }, { path: ".github/workflows/checks.yml" }]) await assert.rejects(ask(run(x)), /run 7 is not/);
  await assert.rejects(ask({}, { ready: { commit: undefined } }), /which commit/); await assert.rejects(ask({}, { ready: { run_id: "7/../8" } }), /which commit/);
  await assert.rejects(ask({ code: 403 }), /could not be read \(HTTP 403\)/);
});
