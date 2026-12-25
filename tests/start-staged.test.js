"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { titleOf, started, once } = require("../scripts/start-staged.js");

const NOW = Date.parse("2026-12-25T08:00:00Z");
const ago = (min) => new Date(NOW - min * 60000).toISOString();

function vault(apps) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "staged-")); fs.mkdirSync(path.join(d, "programs"));
  fs.writeFileSync(path.join(d, "programs/software-registry.json"), JSON.stringify({ apps: apps.map((a) => ({ id: a.id, manifest_path: `programs/${a.id}.json` })) }));
  for (const { id, ...m } of apps) fs.writeFileSync(path.join(d, `programs/${id}.json`), JSON.stringify(m));
  return d;
}
/** GitHub, with the drafts, public releases and Registrar runs given; a start adds a run, like the real one. */
function github({ drafts = {}, pub = {}, runs = [] }) {
  const starts = [];
  const reply = (status, json) => ({ status, ok: status < 300, headers: new Map(), text: async () => (json === undefined ? "" : JSON.stringify(json)), arrayBuffer: async () => Buffer.from(JSON.stringify(json)) });
  const assets = new Map(Object.values(drafts).flat().map((d) => [String(d.id), d.ready]));
  const fetchImpl = async (url, o) => {
    const u = new URL(url), p = u.pathname; let m;
    if (o.method === "POST" && p.endsWith("/public-registry.yml/dispatches")) { const { inputs } = JSON.parse(o.body); starts.push(inputs); runs.push({ created_at: ago(0), display_title: titleOf(inputs.only, inputs.tag), event: "workflow_dispatch", status: "queued", conclusion: null }); return reply(204); }
    assert.strictEqual(o.method, "GET", `only reads apart from the start: ${o.method} ${p}`);
    if (p.endsWith("/public-registry.yml/runs")) return reply(200, { workflow_runs: runs });
    if ((m = /^\/repos\/(.+)\/releases\/assets\/(\d+)$/.exec(p))) return reply(200, assets.get(m[2]));
    if ((m = /^\/repos\/(.+)\/releases$/.exec(p))) {
      if (pub[m[1]]) return reply(200, pub[m[1]].map((t) => ({ tag_name: t, draft: false, assets: [] })));
      if (!drafts[m[1]]) return reply(404, {});
      return reply(200, drafts[m[1]].map((d) => ({ id: d.id, tag_name: d.tag, draft: true, assets: d.ready ? [{ id: d.id, name: "stage-ready.json", state: "uploaded", created_at: d.at }] : [] })));
    }
    throw new Error(`unexpected ${url}`);
  };
  return { starts, fetchImpl };
}
const look = (gh, apps, env = {}) => once({ APP_TOKEN: "a", VAULT_APP_TOKEN: "v", GITHUB_TOKEN: "g", GITHUB_REPOSITORY: "ZeeCreations/shared-workflows", VAULT_DIR: vault(apps), ...env }, { fetchImpl: gh.fetchImpl, now: NOW, log: () => {} });
const BOARD = { id: "board", private_repo: "ZeeCreations/Board", public_repo: "ZeeCreations/Board-Releases" };

test("a finished build nobody started is started once, for its app and tag", async () => {
  const gh = github({ drafts: { "ZeeCreations/Board": [{ id: 1, tag: "v0.3.3", at: ago(9), ready: {} }] }, pub: { "ZeeCreations/Board-Releases": ["v0.3.2"] } });
  await look(gh, [BOARD]); await look(gh, [BOARD]);
  assert.deepStrictEqual(gh.starts, [{ only: "board", tag: "v0.3.3" }]);
});

test("a failed run is not started again; staging the build again is", async () => {
  const runs = [{ created_at: ago(30), display_title: "Registrar: board v0.3.3", event: "workflow_dispatch", conclusion: "failure" }];
  const at = (min) => github({ runs: [...runs], drafts: { "ZeeCreations/Board": [{ id: 1, tag: "v0.3.3", at: ago(min), ready: {} }] }, pub: { "ZeeCreations/Board-Releases": [] } });
  const same = at(40); await look(same, [BOARD]); assert.strictEqual(same.starts.length, 0);
  const again = at(10); await look(again, [BOARD]); assert.strictEqual(again.starts.length, 1);
});

test("left alone: not finished, just staged, days old, already public, older than the public release, a dry look", async () => {
  const none = async (draft, pub, env) => { const gh = github({ drafts: { "ZeeCreations/Board": [{ id: 1, tag: "v2.0.0", at: ago(9), ready: {}, ...draft }] }, pub: { "ZeeCreations/Board-Releases": pub } }); await look(gh, [BOARD], env); assert.deepStrictEqual(gh.starts, []); };
  await none({ ready: null }, []);
  await none({ at: ago(1) }, []);
  await none({ at: ago(5 * 24 * 60) }, []);
  await none({}, ["v2.0.0"]);
  await none({}, [], { DRY: "true" });
  const gh = github({ drafts: { "ZeeCreations/Board": [{ id: 1, tag: "v1.0.0", at: ago(9), ready: {} }, { id: 2, tag: "v1.1.0", at: ago(8), ready: {} }] }, pub: { "ZeeCreations/Board-Releases": [] } });
  await look(gh, [BOARD]); assert.deepStrictEqual(gh.starts, [{ only: "board", tag: "v1.1.0" }], "only the newest");
});

test("a shared stage repo: the draft starts the program it names, with its public tag", async () => {
  const two = ["items", "camera"].map((id) => ({ id, stage_repo: "arpeggi5150/AI-Vault", public_repo: `ZeeCreations/${id}` }));
  const gh = github({ drafts: { "arpeggi5150/AI-Vault": [{ id: 1, tag: "stage-camera-v1.0.0", at: ago(9), ready: { app: "camera", public_tag: "v1.0.0" } }] }, pub: { "ZeeCreations/items": [], "ZeeCreations/camera": [] } });
  await look(gh, two);
  assert.deepStrictEqual(gh.starts, [{ only: "camera", tag: "v1.0.0" }]);
});

test("one unreadable repo does not hold up the others", async () => {
  const gh = github({ drafts: { "ZeeCreations/Board": [{ id: 1, tag: "v1.0.0", at: ago(9), ready: {} }] }, pub: { "ZeeCreations/Board-Releases": [] } });
  const inner = gh.fetchImpl; gh.fetchImpl = async (u, o) => { if (u.includes("/Bad/")) throw new Error("reset"); return inner(u, o); };
  await look(gh, [{ id: "bad", private_repo: "ZeeCreations/Bad", public_repo: "ZeeCreations/Bad-Releases" }, BOARD]);
  assert.strictEqual(gh.starts.length, 1);
});

test("which runs count: this release or a full run since it was staged; never a dry run, another app or a dropped full run", () => {
  const x = { app: "board", tag: "v1.0.0", at: NOW - 60000 };
  const hit = (r) => !!started([{ created_at: ago(0), event: "workflow_dispatch", conclusion: "success", ...r }], x);
  assert.ok(hit({ display_title: "Registrar: board v1.0.0" })); assert.ok(hit({ display_title: "Registrar: board" }));
  assert.ok(hit({ display_title: "Registrar: all" })); assert.ok(hit({ display_title: "Registrar: all", event: "schedule" }));
  assert.ok(!hit({ display_title: "Registrar: all", conclusion: "cancelled" }));
  assert.ok(!hit({ display_title: "Registrar (dry run): board v1.0.0" })); assert.ok(!hit({ display_title: "Registrar: board v1.0.1" }));
  assert.ok(!hit({ display_title: "Registrar: board v1.0.0", created_at: ago(5) }));
});

test("the workflow gives its runs the title this script looks for", () => {
  const y = fs.readFileSync(path.join(__dirname, "../.github/workflows/public-registry.yml"), "utf8");
  assert.match(y, /^run-name: "Registrar\$\{\{ inputs\.dry_run && ' \(dry run\)' \|\| '' \}\}: \$\{\{ .*'all' \}\}\$\{\{ .*format\(' \{0\}', .*\}\}"$/m);
  assert.strictEqual(titleOf("board", "v1"), "Registrar: board v1"); assert.strictEqual(titleOf(), "Registrar: all");
});
