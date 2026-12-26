"use strict";
const test = require("node:test"), assert = require("node:assert");
const { wiringProblems } = require("../scripts/overseer-wiring");
const { build } = require("../scripts/public-registry");

const KID = { v: 1, clients: [{ id: "kid17-{machine}", kind: "kid17", target: "pc", config: { format: "sealed", path: { windows: "%APPDATA%/KiD.17/overseer-join/box.json", macos: "~/Library/Application Support/KiD.17/overseer-join/box.json" }, key: { windows: "%APPDATA%/KiD.17/overseer-join/key.json" } } }] };
const HUB = { v: 1, clients: [{ id: "worker-{machine}", kind: "worker", target: "pc", agent: "overseer/node-agent/main.js", config: { format: "json", path: { windows: "%APPDATA%/Web AI Hub/overseer-agent.json" }, keys: { url: "url", client: "client", token: "a.token" } } }], server: { target: "unraid", part: "overseer", feed: "update-manifest-unraid-overseer.json" } };
const change = (o, fn) => { const c = structuredClone(o); fn(c); return wiringProblems(c); };

test("the agreed blocks are accepted", () => {
  assert.deepStrictEqual(wiringProblems(KID), []);
  assert.deepStrictEqual(wiringProblems(HUB), []);
  assert.deepStrictEqual(wiringProblems({ v: 1, clients: [{ id: "board", kind: "board", target: "unraid" }], server: { target: "unraid", part: "master-board", feed: "update-unraid-core.json" } }), []);
});
test("a program that joins by itself names no file", () => {
  const join = (config) => wiringProblems({ v: 1, clients: [{ id: "kid17-{machine}", kind: "kid17", target: "pc", config }] });
  assert.deepStrictEqual(join({ format: "join" }), []);
  assert.match(join({ format: "join", path: { windows: "%APPDATA%/KiD.17/x.json" } })[0], /unknown field "path"/);
});
test("anything unknown is refused and named", () => {
  assert.match(change(HUB, (o) => { o.v = 2; })[0], /v is 2/);
  assert.match(change(HUB, (o) => { o.clients[0].kind = "owner"; })[0], /"owner" is not a client kind/);
  assert.match(change(HUB, (o) => { o.clients[0].target = "phone"; })[0], /"phone" is not pc or unraid/);
  assert.match(change(HUB, (o) => { o.clients[0].config.format = "yaml"; })[0], /unknown format "yaml"/);
  assert.match(change(HUB, (o) => { o.clients[0].token = "ovk1_x"; })[0], /unknown field "token"/);
  assert.match(change(HUB, (o) => { o.clients[0].id = "worker"; })[0], /needs \{machine\}/);
  assert.match(change(HUB, (o) => { o.server.part = "plex"; })[0], /"plex" is not one of/);
  assert.match(change(HUB, (o) => { o.server.feed = "../x.json"; })[0], /not the name of an update list/);
  assert.deepStrictEqual(change(HUB, (o) => { o.server.feed = "wah-overseer-seed.json"; }), []);
});
test("a file or script outside the app's own folders is refused", () => {
  for (const p of ["C:/Windows/x.json", "%APPDATA%/../x.json", "~/a/../../x", "/etc/passwd"]) assert.strictEqual(change(HUB, (o) => { o.clients[0].config.path.windows = p; }).length, 1, p);
  for (const a of ["../x.js", "/x.js", "a/x.exe"]) assert.strictEqual(change(HUB, (o) => { o.clients[0].agent = a; }).length, 1, a);
});
test("the public registry carries a good block and leaves a bad one out, with the reason", async () => {
  const man = { good: { id: "good", kind: "electron", version: "1.0.0", public_repo: "Z/Good-Releases", overseer: HUB }, bad: { id: "bad", kind: "electron", version: "1.0.0", public_repo: "Z/Bad-Releases", overseer: { v: 1, clients: [{ id: "x-{machine}", kind: "root", target: "pc" }] } } };
  const { doc, problems } = await build({ registry: { apps: ["good", "bad"].map((id) => ({ id, manifest_path: `${id}.json` })) }, readManifest: (p) => man[p.replace(".json", "")], releases: async () => [] });
  assert.deepStrictEqual(doc.apps[0].manifest.overseer, HUB);
  assert.strictEqual(doc.apps[1].manifest.overseer, undefined);
  assert.match(doc.apps[1].wiring_problem, /"root" is not a client kind/);
  assert.ok(problems.some((p) => /^bad: its overseer wiring is left out/.test(p)));
});
