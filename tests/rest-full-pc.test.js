"use strict";
const test = require("node:test"), assert = require("node:assert");
const { restFull, wants } = require("../scripts/rest-full-pc.js");
const PC = "DESKTOP-ILE9VD2";
function world({ free, resting = false, group = resting, refuse = false }) {
  const did = [], at = "2026-12-31T13:14:00.000Z";
  const org = { request: async (m, p, o) => {
    if (m !== "GET") { did.push([m, p.replace("/orgs/ZeeCreations/actions/", ""), o?.body?.selected_repository_ids]); return refuse ? { status: 403, json: { message: "no" } } : { status: m === "POST" ? 201 : 204, json: { id: 7 } }; }
    if (p.includes("/runner-groups?")) return { status: 200, json: { runner_groups: [{ id: 1, name: "Default", default: true }, ...(group ? [{ id: 7, name: "Resting" }] : [])] } };
    if (p.includes("/runner-groups/7/runners")) return { status: 200, json: { runners: resting ? [{ id: 5, name: PC }] : [] } };
    return { status: 200, json: { runners: [{ id: 5, name: PC }, { id: 6, name: "R7-WIN11" }] } };
  } };
  const watch = { request: async () => ({ status: 200, json: { id: 99 } }) }, latest = new Map([["R7-WIN11", { free_gb: 0, at }], ...(free === undefined ? [] : [[PC, { free_gb: free, at }]])]);
  return { did, run: (e = {}) => restFull({ LABELS_TOKEN: "x", ...e }, { org, watch, latest, log: () => {} }) };
}
test("a full PC goes to a group only machine-care can use, and only that PC", async () => {
  const w = world({ free: 0 }); await w.run(); assert.deepStrictEqual(w.did, [["POST", "runner-groups", [99]], ["PUT", "runner-groups/7/runners/5", undefined]]);
  const again = world({ free: 0, group: true }); await again.run(); assert.deepStrictEqual(again.did, [["PUT", "runner-groups/7/runners/5", undefined]]);
});
test("it comes back by itself with room, and not before", async () => {
  const w = world({ free: 40, resting: true }); await w.run(); assert.deepStrictEqual(w.did, [["PUT", "runner-groups/1/runners/5", undefined]]);
  for (const o of [{ free: 10, resting: true }, { free: 0, resting: true }, { free: 10 }, { free: 40 }, {}, { resting: true }]) { const s = world(o); await s.run(); assert.deepStrictEqual(s.did, [], JSON.stringify(o)); }
  assert.strictEqual(wants(undefined), "");
});
test("dry and without the key nothing changes; a refusal is an error", async () => {
  for (const e of [{ DRY: "true" }, { LABELS_TOKEN: "" }]) { const w = world({ free: 0 }); await w.run(e); assert.deepStrictEqual(w.did, []); }
  await assert.rejects(world({ free: 0, refuse: true }).run(), /HTTP 403 no/);
});
test("the reports are read with a client that can read logs", () => {
  assert.strictEqual(typeof require("../scripts/disk-alert.js").reader("x").log, "function");
});
