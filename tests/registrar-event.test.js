"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const ev = require("../scripts/registrar-event.js");

test("a push names one release; a bad push is refused", () => {
  assert.deepStrictEqual(ev.parseEvent({ eventName: "repository_dispatch", payload: { client_payload: { app: "roomperfect", tag: "v1.2.3", source: "ZeeCreations/RoomPerfect-Releases" } } }),
    { app: "roomperfect", tag: "v1.2.3", source: "repository_dispatch from ZeeCreations/RoomPerfect-Releases" });
  assert.throws(() => ev.parseEvent({ eventName: "repository_dispatch", payload: { client_payload: { app: "roomperfect" } } }), /without app and tag/);
  assert.throws(() => ev.parseEvent({ eventName: "repository_dispatch", payload: { client_payload: { app: "../x", tag: "v1" } } }), /bad app id/);
  assert.throws(() => ev.parseEvent({ eventName: "repository_dispatch", payload: { client_payload: { app: "a", tag: "v1;rm -rf" } } }), /bad tag/);
  assert.deepStrictEqual(ev.parseEvent({ eventName: "schedule" }), { app: "", tag: "", source: "schedule" });
  assert.deepStrictEqual(ev.parseEvent({ eventName: "workflow_dispatch", inputs: { only: "money-grows", tag: "money-grows-v0.1.1" } }).app, "money-grows");
  assert.throws(() => ev.parseEvent({ eventName: "workflow_dispatch", inputs: { tag: "v1.0.0" } }), /without an app/);
});

test("acknowledged releases are answered from the ack (no second registration); failed ones try again", () => {
  assert.strictEqual(ev.ackPath("roomperfect", "v1.2.3"), "acks/roomperfect/v1.2.3.json");
  assert.throws(() => ev.ackPath("roomperfect", "../../x"));
  assert.strictEqual(ev.ackDecision(null, "a", "v1").done, false);
  assert.strictEqual(ev.ackDecision({ app: "a", tag: "v1", result: "registered", run: "r", at: "t" }, "a", "v1").done, true);
  assert.strictEqual(ev.ackDecision({ app: "a", tag: "v1", result: "already-registered", run: "r", at: "t" }, "a", "v1").done, true);
  assert.strictEqual(ev.ackDecision({ app: "a", tag: "v1", result: "failed", run: "r", at: "t" }, "a", "v1").done, false);
  assert.strictEqual(ev.ackDecision({ app: "a", tag: "v0", result: "registered", run: "r", at: "t" }, "a", "v1").done, false);
});

test("the ack is tied to app, tag, version and run", () => {
  const base = { app: "a", tag: "v1.0.0", run: "https://x/runs/1", at: "t", source: "s" };
  assert.deepStrictEqual(ev.buildAck({ ...base, registrar: { registered: [{ id: "a", version: "1.0.0", tag: "v1.0.0" }] } }),
    { ...base, version: "1.0.0", result: "registered" });
  assert.strictEqual(ev.buildAck({ ...base, registrar: { registered: [] } }).result, "already-registered");
  const f = ev.buildAck({ ...base, registrar: { registered: [] }, failures: [{ step: "Publisher", app: "a", tag: "v1.0.0", reason: "boom" }] });
  assert.strictEqual(f.result, "failed"); assert.strictEqual(f.failures[0].reason, "boom");
  assert.strictEqual(ev.buildAck({ ...base }).result, "failed");
});

test("issue #45: the publisher's failure is named, never an empty list", () => {
  const publisher = { failed: [{ id: "patchperfect", tag: "v0.2.1", error: "could not make Hosting site patchperfect in gen-lang-client-0776257298 (HTTP 400): Invalid name: `patchperfect` is reserved by another project; try something like `patchperfect-3ce7e` instead" }] };
  const registrar = { checked: 79, registered: [], skipped: [], failed: [], audit_results: [] };
  const f = ev.collectFailures({ publisher, registrar, steps: { Publisher: "failure", Registrar: "success" } });
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].step, "Publisher"); assert.strictEqual(f[0].app, "patchperfect"); assert.match(f[0].reason, /reserved by another project/);
  // A failing step with no report line is still named.
  const g = ev.collectFailures({ publisher: { failed: [] }, registrar, steps: { "Push Vault changes": "failure" } });
  assert.deepStrictEqual(g.map((x) => x.step), ["Push Vault changes"]);
});

test("the same failure has the same fingerprint run after run (random suggestions ignored); a new one differs", () => {
  const one = (s) => [{ step: "Publisher", app: "patchperfect", tag: "v0.2.1", reason: `Invalid name: \`patchperfect\` is reserved by another project; try something like \`patchperfect-${s}\` instead` }];
  assert.strictEqual(ev.fingerprint(one("3ce7e")), ev.fingerprint(one("4a8cc")));
  assert.notStrictEqual(ev.fingerprint(one("3ce7e")), ev.fingerprint([{ ...one("x")[0], tag: "v0.2.2" }]));
  const body = ev.alertBody({ failures: one("3ce7e"), fp: ev.fingerprint(one("3ce7e")), run: "https://github.com/o/r/actions/runs/5", scope: "push" });
  assert.match(body, /\*\*Publisher\*\* — `patchperfect` v0\.2\.1: Invalid name/);
  assert.strictEqual(ev.fingerprintOf(body), ev.fingerprint(one("zzzzz")));
  assert.strictEqual(ev.fingerprintOf("old comment without a marker"), "");
});

test("CLI: event reads the ack from the registry checkout; ack writes it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regev-"));
  const evf = path.join(dir, "event.json"), out = path.join(dir, "out"), go = path.join(dir, "gho");
  fs.writeFileSync(evf, JSON.stringify({ client_payload: { app: "a", tag: "v1.0.0", source: "o/a-Releases" } }));
  const script = path.join(__dirname, "../scripts/registrar-event.js");
  const env = { ...process.env, GITHUB_EVENT_NAME: "repository_dispatch", GITHUB_EVENT_PATH: evf, OUT_DIR: out, GITHUB_OUTPUT: go };
  let r = spawnSync(process.execPath, [script, "event"], { env, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(go, "utf8"), /app=a\ntag=v1\.0\.0\nscoped=true\ndone=false/);
  fs.writeFileSync(path.join(dir, "registrar-report.json"), JSON.stringify({ registered: [{ id: "a", version: "1.0.0", tag: "v1.0.0" }], failed: [] }));
  r = spawnSync(process.execPath, [script, "ack"], { cwd: dir, env: { ...env, EVENT_APP: "a", EVENT_TAG: "v1.0.0", RUN_URL: "https://x/runs/9", STEPS_JSON: '{"Registrar":"success"}' }, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const ack = JSON.parse(fs.readFileSync(path.join(out, "acks/a/v1.0.0.json"), "utf8"));
  assert.strictEqual(ack.result, "registered"); assert.strictEqual(ack.run, "https://x/runs/9");
  fs.writeFileSync(go, "");
  r = spawnSync(process.execPath, [script, "event"], { env, encoding: "utf8" });
  assert.match(fs.readFileSync(go, "utf8"), /done=true/);
  assert.match(r.stdout, /already acknowledged as registered/);
});

test("an already-registered ack carries the manifest's version", () => {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), "regv-"));
  fs.mkdirSync(path.join(v, "programs/a"), { recursive: true });
  fs.writeFileSync(path.join(v, "programs/software-registry.json"), JSON.stringify({ apps: [{ id: "a", manifest_path: "programs/a/app-manifest.json" }] }));
  fs.writeFileSync(path.join(v, "programs/a/app-manifest.json"), JSON.stringify({ version: "0.2.0" }));
  assert.strictEqual(ev.manifestVersion(v, "a"), "0.2.0");
  assert.strictEqual(ev.manifestVersion(v, "b"), "");
});

test("a failed run always has a reason: set-up steps are named, an unknown step is still not an empty list", () => {
  const f = ev.collectFailures({ publisher: null, registrar: null, steps: { Publisher: "skipped", "Clone AI-Vault": "failure" }, failed: true });
  assert.deepStrictEqual(f.map((x) => x.step), ["Clone AI-Vault"]);
  assert.strictEqual(ev.collectFailures({ steps: { Publisher: "success" }, failed: true }).length, 1);
  assert.strictEqual(ev.collectFailures({ steps: { Publisher: "success" } }).length, 0);
});

test("a pushed release that was not registered is a failure with its reason, not already-registered", () => {
  const { pushedProblem } = require("../scripts/registrar.js");
  const base = { app: "a", tag: "v1.0.0", checked: 1, tags: ["v1.0.0", "v0.9.0"], repo: "o/a-Releases" };
  assert.strictEqual(pushedProblem(base), "");
  assert.strictEqual(pushedProblem({ ...base, tag: "v0.9.0" }), "", "an older public release is fine");
  assert.match(pushedProblem({ ...base, checked: 0 }), /not in the App Library registry/);
  assert.match(pushedProblem({ ...base, tag: "v1.1.0" }), /v1\.1\.0 is not public in o\/a-Releases/);
  assert.match(pushedProblem({ ...base, skipped: "release v1.0.0 has no installer" }), /no installer/);
  const failures = ev.collectFailures({ registrar: { failed: [{ id: "a", tag: "v1.0.0", step: "pushed release", error: "release v1.0.0 has no installer" }] } });
  const ack = ev.buildAck({ app: "a", tag: "v1.0.0", run: "r", at: "t", source: "s", registrar: { registered: [] }, failures });
  assert.strictEqual(ack.result, "failed"); assert.match(ack.failures[0].reason, /no installer/);
  assert.strictEqual(ev.ackDecision(ack, "a", "v1.0.0").done, false, "a later push tries again");
});
