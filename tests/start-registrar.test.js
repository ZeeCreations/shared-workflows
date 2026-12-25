"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { start, main } = require("../scripts/start-registrar.js");

const answers = (list) => { const calls = []; return { calls, fetchImpl: async (url, o) => { calls.push({ url, ...o }); const a = list[Math.min(calls.length, list.length) - 1]; if (a instanceof Error) throw a; return { ok: a[0] < 300, status: a[0], text: async () => a[1] || "" }; } }; };
const go = (f) => start({ key: "k", app: "kami-garden-menu-editor", tag: "v0.1.2", fetchImpl: f.fetchImpl, sleep: async () => {} });

test("starts public-registry.yml once, scoped to the app and its tag", async () => {
  const f = answers([[204]]), r = await go(f);
  assert.ok(r.ok); assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].url, /ZeeCreations\/shared-workflows\/actions\/workflows\/public-registry\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(f.calls[0].body), { ref: "main", inputs: { only: "kami-garden-menu-editor", tag: "v0.1.2" } });
});
test("a refused key is not retried and says what is wrong", async () => {
  for (const [status, words] of [[401, /expired, revoked/], [403, /Actions: Read and write/], [404, /Actions: Read and write/]]) {
    const f = answers([[status, '{"message":"nope"}']]), r = await go(f);
    assert.equal(r.ok, false); assert.equal(f.calls.length, 1); assert.match(r.words, words); assert.match(r.words, /nope/);
  }
});
test("GitHub trouble is asked again, a bounded number of times", async () => {
  const ok = answers([[502], new Error("reset"), [204]]);
  assert.ok((await go(ok)).ok); assert.equal(ok.calls.length, 3);
  const bad = answers([[503]]);
  assert.equal((await go(bad)).ok, false); assert.equal(bad.calls.length, 3);
});
test("no key: nothing is started and the release goes on waiting", async () => { await main({ APP_SLUG: "x", START_KEY: "" }); });
test("await-registration.yml: the key is optional and only the start step sees it", () => {
  const y = fs.readFileSync(path.join(__dirname, "../.github/workflows/await-registration.yml"), "utf8");
  assert.match(y, /registrar_start_key:\n(?:\s+description: .*\n)?\s+required: false/);
  assert.equal(y.split("secrets.registrar_start_key").length - 1, 1);
  assert.ok(y.indexOf("start-registrar.js") < y.indexOf("scripts/await-registration.js"));
});
