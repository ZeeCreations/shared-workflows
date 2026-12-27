"use strict";
const { test } = require("node:test"); const assert = require("node:assert");
const { macLine, openAll, waitsForMac, changes, missing, OPEN, URGENT } = require("../scripts/mac-line.js");
const mac = (...extra) => ({ id: 5, name: "mac", labels: ["self-hosted", "macOS", "ARM64", ...extra].map((name) => ({ name })) });
const win = { id: 6, name: "pc", labels: [{ name: "self-hosted" }, { name: "Windows" }] };
const job = (labels, status = "queued") => ({ status, labels });
function world({ runner, jobs = {}, bad = [] }) {
  const did = [];
  const labels = { request: async (m, p, o) => { if (m === "GET") return { status: 200, json: { runners: [runner, win] } }; did.push([m, p, o?.body?.labels]); return { status: 200 }; } };
  const watch = { request: async (_m, p) => {
    const repo = p.split("/")[3]; if (bad.includes(repo)) return { status: 500 };
    return { status: 200, json: p.includes("/jobs") ? { jobs: jobs[repo] } : { workflow_runs: p.includes("status=queued") && jobs[repo] ? [{ id: 1 }] : [] } };
  } };
  return { did, run: (e = {}) => macLine({ LABELS_TOKEN: "x", ...e }, { labels, watch, log: () => {} }), labels };
}
const URL = "/orgs/ZeeCreations/actions/runners/5/labels";

test("only a waiting job that the Mac could take counts as urgent", () => {
  const macs = [mac()];
  assert.ok(waitsForMac(job(["self-hosted", "macOS"]), macs));
  for (const j of [job(["self-hosted", "macOS"], "in_progress"), job(["macos-latest"]), job(["self-hosted", "Windows"]), job(["self-hosted", "macOS", "gpu"]), job(["self-hosted", "macOS", OPEN])]) assert.ok(!waitsForMac(j, macs));
});
test("the label comes off while urgent work waits, and only the Mac is touched", async () => {
  const w = world({ runner: mac(OPEN), jobs: { [URGENT[0]]: [job(["self-hosted", "macOS"])] } });
  assert.deepStrictEqual((await w.run()).found, { [URGENT[0]]: 1 });
  assert.deepStrictEqual(w.did, [["DELETE", `${URL}/${OPEN}`, undefined]]);
});
test("it goes back on when no urgent work waits, also the first time", async () => {
  const w = world({ runner: mac(), jobs: { [URGENT[0]]: [job(["self-hosted", "macOS"], "in_progress")] } });
  await w.run(); assert.deepStrictEqual(w.did, [["POST", URL, [OPEN]]]);
});
test("nothing changes when it is right already, on a dry look, or without the key", async () => {
  const right = world({ runner: mac(OPEN) }); await right.run(); assert.deepStrictEqual(right.did, []);
  const dry = world({ runner: mac() }); assert.strictEqual((await dry.run({ DRY: "true" })).todo.length, 1); assert.deepStrictEqual(dry.did, []);
  const none = world({ runner: mac() }); assert.strictEqual(await none.run({ LABELS_TOKEN: "" }), null); assert.deepStrictEqual(none.did, []);
});
test("a program that can't be read never keeps the others out", async () => {
  const w = world({ runner: mac(), bad: URGENT }); await w.run(); assert.deepStrictEqual(w.did, [["POST", URL, [OPEN]]]);
});
test("a Watchdog that breaks opens the Mac again", async () => {
  const w = world({ runner: mac() }); await openAll({ LABELS_TOKEN: "x" }, { labels: w.labels });
  assert.deepStrictEqual(w.did, [["POST", URL, [OPEN]]]); assert.deepStrictEqual(changes([mac(OPEN)], false), []);
});
test("the Setup check accepts the label also while it is off the Mac", () => {
  const { labelVerdict } = require("../scripts/setup-route.js");
  const files = [{ name: "b.yml", text: "jobs:\n  mac:\n    runs-on: [self-hosted, macOS, mac-open]\n" }];
  assert.ok(labelVerdict(files, [{ ...mac(), status: "online" }]).ok);
  assert.ok(!labelVerdict(files, [{ ...win, status: "online" }]).ok);
});
test("the R9 gets the label for heavy Windows builds, once, and keeps what it has", async () => {
  const r9 = (...l) => ({ id: 7, name: "Alienware-R9", labels: ["self-hosted", "Windows", "builder", ...l].map((name) => ({ name })) });
  assert.deepStrictEqual(missing([r9(), win]), [{ id: 7, name: "Alienware-R9", label: "sm-build" }]); assert.deepStrictEqual(missing([r9("sm-build")]), []);
  const did = [], gh = { request: async (m, p, o) => { if (m === "GET") return { status: 200, json: { runners: [r9()] } }; did.push([m, p, o.body.labels]); return { status: 200 }; } };
  await macLine({ LABELS_TOKEN: "x" }, { labels: gh, watch: gh, log: () => {} });
  assert.deepStrictEqual(did, [["POST", "/orgs/ZeeCreations/actions/runners/7/labels", ["sm-build"]]]);
});
