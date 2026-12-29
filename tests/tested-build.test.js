"use strict";
const { test } = require("node:test"); const assert = require("node:assert"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const crypto = require("node:crypto");
const { plan, untouched, doPlan, doKeep, doUse, draftTag, testedTree, PATIENT } = require("../scripts/tested-build.js"); const { repeats } = require("../scripts/repeat-check.js");
const TREE = "a".repeat(40), OTHER = "b".repeat(40), sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

/** A small GitHub: releases with assets, one commit, one compare. */
function hub({ tree = TREE, files = [] } = {}) {
  const rels = []; let n = 0; const calls = [];
  const gh = {
    rels, calls,
    all: async (u) => { const m = /releases\/(\d+)\/assets$/.exec(u); return { status: 200, items: m ? rels.find((r) => r.id === +m[1]).assets.map((a) => ({ ...a })) : rels.map((r) => ({ ...r })) }; },
    upload: async (_r, rel, name, buf) => { const a = { id: ++n, name, size: buf.length, state: "uploaded", digest: `sha256:${sha(buf)}`, buf }; rels.find((r) => r.id === rel.id).assets.push(a); return a; },
    request: async (method, u, { body, raw } = {}) => {
      calls.push(`${method} ${u}`);
      if (raw) { const a = rels.flatMap((r) => r.assets).find((x) => x.id === +u.split("/").pop()); return a ? { status: 200, buf: a.buf } : { status: 404 }; }
      if (method === "POST") { const r = { id: ++n, assets: [], created_at: new Date().toISOString(), ...body }; rels.push(r); return { status: 201, json: r }; }
      if (method === "DELETE") { const id = +u.split("/").pop(); if (u.includes("/assets/")) for (const r of rels) r.assets = r.assets.filter((a) => a.id !== id); else rels.splice(rels.findIndex((r) => r.id === id), 1); return { status: 204 }; }
      if (u.includes("/compare/")) return { status: 200, json: { files: files.map((filename) => ({ filename })) } };
      if (u.includes("/commits/")) return { status: 200, json: { commit: { tree: { sha: tree } } } };
      return { status: 404 };
    },
  };
  return gh;
}
function pkg(files) { const d = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-")); for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(d, k), v); return d; }
const push = { gh: null, repo: "o/r", event: { before: "1".repeat(40), after: "2".repeat(40), repository: { default_branch: "main" } }, eventName: "push", ref: "refs/heads/main", sha: "2".repeat(40) };
const keep = (gh, o = {}) => doKeep({ gh, repo: "o/r", platform: "mac", suite: "full", dir: pkg({ "App.dmg": "the app", "f-1": "part" }), tree: TREE, run: "7", log: () => {}, ...o });

test("text needs no machine, one system's files leave the other out, the rest needs all", () => {
  assert.deepStrictEqual(untouched(["README.md", "docs/a.png"]), ["mac", "windows", "web"]);
  assert.deepStrictEqual(untouched([".github/workflows/build-windows.yml", "src/win32/tray.js", "README.md"]), ["mac"]);
  assert.deepStrictEqual(untouched(["build/icon.icns", "scripts/engine-mac.sh"]), ["windows"]);
  for (const f of [["src/window.js"], ["src/win32/a.js", "src/mac/a.js"], ["src/windowing/x.js"], ["src/a.js", "README.md"], ["machine.js"], [], null]) assert.deepStrictEqual(untouched(f), [], String(f));
});

test("the same code that passed is released as it is, on a merge only", async () => {
  const gh = hub({ files: ["src/a.js"] }); await keep(gh);
  assert.deepStrictEqual(await doPlan({ ...push, gh, publish: true }).then((r) => [r.skip, r.reuse]), [["mac"], ["mac"]]);
  assert.deepStrictEqual(await doPlan({ ...push, gh, publish: false }).then((r) => [r.skip, r.reuse]), [["mac"], []]);
  assert.deepStrictEqual((await doPlan({ ...push, gh, eventName: "workflow_dispatch", publish: true })).skip, []); // by hand: everything
  assert.deepStrictEqual((await doPlan({ ...push, gh, ref: "refs/heads/x", publish: false })).skip, []);
  const r = await doUse({ gh, repo: "o/r", platform: "mac", tag: "v1.0.0", tree: TREE, commit: "c", log: () => {} });
  assert.strictEqual(r.files.length, 2);
  assert.deepStrictEqual(gh.rels.find((x) => x.tag_name === "v1.0.0").assets.map((a) => a.name).sort(), ["App.dmg", "f-1"]); // the record stays behind
});

test("one changed byte, a quick check only, a missing or changed file: built again", async () => {
  const a = hub({ tree: OTHER }); await keep(a); assert.deepStrictEqual((await doPlan({ ...push, gh: a, publish: true })).skip, []);
  const b = hub(); await keep(b, { suite: "core" }); assert.deepStrictEqual((await doPlan({ ...push, gh: b, publish: true })).skip, []);
  const c = hub(); await keep(c, { dir: "" }); assert.deepStrictEqual((await doPlan({ ...push, gh: c, publish: true })).skip, []);
  const d = hub(); await keep(d); d.rels[0].assets.find((x) => x.name === "App.dmg").digest = "sha256:0"; assert.deepStrictEqual((await doPlan({ ...push, gh: d, publish: true })).skip, []);
  await assert.rejects(doUse({ gh: d, repo: "o/r", platform: "mac", tag: "v1.0.0", tree: TREE, log: () => {} }), /no complete kept mac build/);
});

test("a release is never left out because of which files changed", () => assert.deepStrictEqual(plan({ event: "push", main: true, publish: true, tree: TREE, records: {}, assets: [], files: ["README.md"] }).skip, []));

test("a pull request leaves out what its change can't affect", async () => {
  const e = { pull_request: { base: { sha: "1" }, head: { sha: "2" } } };
  assert.deepStrictEqual((await doPlan({ ...push, gh: hub({ files: ["docs/x.md"] }), event: e, eventName: "pull_request", ref: "refs/pull/1/merge", publish: false })).skip, ["mac", "windows", "web"]);
  assert.deepStrictEqual((await doPlan({ ...push, gh: hub({ files: Array(300).fill("a.md") }), event: e, eventName: "pull_request", ref: "refs/pull/1/merge", publish: false })).skip, []); // the list may be cut
});

test("two jobs that each made a draft are both read; old kept builds go, nothing else does", async () => {
  const gh = hub(); await keep(gh); gh.rels.push({ id: 900, tag_name: draftTag(TREE), draft: true, created_at: new Date().toISOString(), assets: [] });
  gh.rels.push({ id: 901, tag_name: draftTag(OTHER), draft: true, created_at: "2026-01-01T00:00:00Z", assets: [] }, { id: 902, tag_name: "v0.9.0", draft: true, created_at: "2026-01-01T00:00:00Z", assets: [] });
  await keep(gh, { platform: "windows" });
  assert.deepStrictEqual((await doPlan({ ...push, gh, publish: true })).skip, ["mac", "windows"]);
  assert.ok(!gh.rels.some((r) => r.id === 901)); assert.ok(gh.rels.some((r) => r.id === 902));
});

test("repeat check: the same code after a real pass counts, a quick check before the full suite does not", () => {
  const j = (start, min, o = {}) => ({ file: "b.yml", job: "mac", tree: TREE, ok: true, ms: min * 60000, start, ...o });
  assert.strictEqual(repeats([j(1, 20), j(2, 20)]).length, 1);
  assert.strictEqual(repeats([j(1, 3), j(2, 24)]).length, 0);
  assert.strictEqual(repeats([j(1, 20, { ok: false }), j(2, 20)]).length, 0);
  assert.strictEqual(repeats([j(1, 20), j(2, 20, { tree: OTHER })]).length, 0);
});

test("setup check: a job that runs for the pull request and again for the merge is named", () => {
  const { twiceJobs, twiceVerdict } = require("../scripts/setup-route.js");
  const job = (n, cond) => `  ${n}:\n${cond ? `    if: ${cond}\n` : ""}    runs-on: [self-hosted, macOS]\n    steps:\n      - uses: actions/checkout@v4\n`;
  const text = `on:\n  push:\n  pull_request:\njobs:\n${job("mac")}${job("once", "${{ !contains(needs.plan.outputs.skip, ',mac,') }}")}${job("stage", "needs.plan.outputs.publish == 'true'")}`;
  assert.deepStrictEqual(twiceJobs(text), ["mac"]); assert.match(twiceVerdict([{ name: "b.yml", text }]).why, /mac \(b\.yml\)/);
  assert.deepStrictEqual(twiceJobs(text.replace("  push:\n", "")), []);
});

test("a connection that is gone for some minutes is waited out", async () => {
  const { client } = require("../scripts/gh-api.js"); let t = 0;
  const gh = client("x", { backoffMs: PATIENT, log: () => {}, sleep: async (ms) => { t += ms; }, fetch: async () => { if (t < 4 * 60000) throw new Error("fetch failed"); return { ok: true, status: 200, headers: new Map(), text: async () => "[]" }; } });
  assert.strictEqual((await gh.all("/repos/o/r/releases")).status, 200); assert.ok(t >= 4 * 60000);
});

test("a checkout without a Git folder: the tree comes from GitHub, and the merge finds that build", async () => {
  const gh = hub(), cwd = pkg({ "package.json": "{}" }), commit = "3".repeat(40);
  const tree = await testedTree(gh, "o/r", commit, cwd);
  assert.strictEqual(tree, TREE); assert.deepStrictEqual(gh.calls, [`GET /repos/o/r/commits/${commit}`]);
  await keep(gh, { platform: "web", tree });
  assert.deepStrictEqual((await doPlan({ ...push, gh, publish: true })).reuse, ["web"]);
  await assert.rejects(testedTree(hub({ tree: "" }), "o/r", commit, cwd), /not kept/);
  await assert.rejects(testedTree(gh, "o/r", "", cwd), /not kept/);
});

test("a checkout with a Git folder: the tree is the checkout's own, and a broken one is never guessed", async () => {
  const { execFileSync } = require("node:child_process"); const gh = hub(), cwd = pkg({ "a.txt": "a" });
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "x");
  assert.strictEqual(await testedTree(gh, "o/r", "3".repeat(40), cwd), git("rev-parse", "HEAD^{tree}"));
  const broken = pkg({ ".git": "gitdir: /nowhere" });
  await assert.rejects(testedTree(gh, "o/r", "3".repeat(40), broken)); assert.deepStrictEqual(gh.calls, []);
});

test("one platform in several jobs counts only when every part passed on this code", async () => {
  const gh = hub(), win = (o) => keep(gh, { platform: "windows", ...o }), planned = async () => (await doPlan({ ...push, gh, publish: true })).skip;
  await win({ part: "desktop", dir: pkg({ "App.exe": "the app", "LICENSES.txt": "same" }) }); assert.deepStrictEqual(await planned(), []);
  await assert.rejects(win({ dir: "", parts: ["desktop", "phone"] }), /the part "phone" has not passed/); assert.deepStrictEqual(await planned(), []);
  await win({ part: "phone", dir: pkg({ "App.apk": "the phone app", "LICENSES.txt": "same" }) }); await win({ part: "core", dir: "" }); assert.deepStrictEqual(await planned(), []);
  await win({ dir: "", parts: ["desktop", "phone", "core"] }); assert.deepStrictEqual(await planned(), ["windows"]);
  const r = await doUse({ gh, repo: "o/r", platform: "windows", tag: "v1.0.0", tree: TREE, commit: "c", log: () => {} }); assert.deepStrictEqual(r.files.map((f) => f.name).sort(), ["App.apk", "App.exe", "LICENSES.txt"]);
  await assert.rejects(win({ dir: "", parts: ["desktop"], tree: OTHER }), /has not passed/); await assert.rejects(win({ parts: ["desktop"] }), /takes no dir/); await assert.rejects(win({ part: "../x" }), /small letters/);
  await win({ part: "phone", dir: pkg({ "LICENSES.txt": "other" }) }); await assert.rejects(win({ dir: "", parts: ["desktop", "phone"] }), /not in the draft|different/);
});
