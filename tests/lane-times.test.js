"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { releaseOf, sizesOf, withBlock, row, START, END } = require("../scripts/lane-times.js");
const at = (m) => new Date(Date.parse("2026-12-24T10:00:00Z") + m * 60000).toISOString();
const job = (name, c, s, e, conclusion = "success", steps = []) => ({ name, created_at: at(c), started_at: at(s), completed_at: at(e), conclusion, steps });
const run = (jobs, more = {}) => ({ run: { head_sha: "abcdef1234", created_at: at(0), run_attempt: 1, html_url: "u", ...more }, jobs });
const done = job("registered / await-registration (x)", 30, 30, 31);

test("the Windows and Mac runs of one commit are one release", () => {
  const t = releaseOf([run([job("windows", 0, 5, 15, "success", [{ name: "Build", started_at: at(5), completed_at: at(12) }])]), run([job("mac", 0, 20, 30), done])]);
  assert.deepStrictEqual([t.wall, t.waiting, t.machine].map((x) => x / 60000), [31, 25, 21]);
  assert.strictEqual(t.slowest.name, "Build");
});
test("no registration, a failed one or a re-run is not a measured release", () => {
  assert.strictEqual(releaseOf([run([job("windows", 0, 1, 2)])]), null);
  assert.strictEqual(releaseOf([run([{ ...done, conclusion: "failure" }])]), null);
  assert.strictEqual(releaseOf([run([done], { run_attempt: 2 })]), null);
});
test("sizes come from the release of those runs; without one they are unmeasured", () => {
  const f = "f-" + "a".repeat(64), assets = [{ name: f, size: 2e6 }, { name: "b".repeat(64) + ".bin", size: 1e6 }, { name: "A.exe", size: 5e6 }, { name: "notes.txt", size: 9 }];
  const t = releaseOf([run([done])]);
  assert.deepStrictEqual(sizesOf(t, [{ tag_name: "v1", published_at: at(20), assets }]), { tag: "v1", update: 3e6, installers: 5e6 });
  assert.strictEqual(sizesOf(t, [{ tag_name: "v0", published_at: at(-20), assets }]), null);
  assert.match(row("X", { ...t, sizes: null }), /unmeasured \/ unmeasured/); assert.match(row("X", null), /unmeasured/);
});
test("only the block between the markers changes", () => {
  const a = withBlock(`before\n${START}\nold\n${END}\nafter`, "new");
  assert.strictEqual(a, `before\n${START}\nnew\n${END}\nafter`); assert.strictEqual(withBlock(a, "new"), a);
  assert.match(withBlock("text", "new"), /^text\n\n<!--/);
});
