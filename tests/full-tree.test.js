"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const { run } = require("../.github/actions/full-tree/index.js");

// Every repository here is a new folder made by this test. The git commands are the ones actions/checkout v4 runs.
function repo() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "ft-")), root = path.join(top, "w"), event = path.join(top, "event.json");
  fs.mkdirSync(path.join(root, "docs"), { recursive: true }); fs.mkdirSync(path.join(root, "tools"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8", stdio: "pipe" });
  for (const f of ["package.json", "docs/NOTES.md", "tools/a.mjs"]) fs.writeFileSync(path.join(root, f), "1");
  git("init", "-q"); git("add", "."); git("commit", "-qm", "one"); fs.writeFileSync(event, "{}");
  const file = path.join(root, ".git/info/sparse-checkout"), said = [];
  return { root, git, said, has: (f) => fs.existsSync(path.join(root, f)),
    sparse() { git("config", "core.sparseCheckout", "true"); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, "\ndocs/NOTES.md\n"); git("checkout", "--force", "HEAD"); git("read-tree", "-mu", "HEAD"); },
    // The next job's plain checkout: "disable", then the worktree setting is dropped and .git/config decides again.
    plain() { git("sparse-checkout", "disable"); try { git("config", "--local", "--unset-all", "extensions.worktreeConfig"); } catch { /* not set */ } git("config", "--local", "core.sparseCheckout", "true"); git("read-tree", "-mu", "HEAD"); },
    age(s) { const t = Date.now() / 1000 - s; fs.utimesSync(file, t, t); },
    go: (e = event) => run({ env: { GITHUB_WORKSPACE: root, GITHUB_EVENT_PATH: e }, log: (l) => said.push(l) }) };
}

test("a partial checkout of an earlier job is restored, and stays full in the next one", () => {
  const r = repo(); r.sparse(); r.age(3600); r.plain();
  assert.ok(!r.has("package.json") && !r.has("tools/a.mjs"), "the fault is reproduced");
  fs.mkdirSync(path.join(r.root, "node_modules")); fs.writeFileSync(path.join(r.root, "node_modules/x"), "x"); fs.writeFileSync(path.join(r.root, "docs/NOTES.md"), "changed");
  assert.equal(r.go(), "restored"); assert.ok(r.has("package.json") && r.has("tools/a.mjs") && r.has("node_modules/x"));
  assert.equal(fs.readFileSync(path.join(r.root, "docs/NOTES.md"), "utf8"), "changed"); assert.match(r.said[0], /2 committed file/);
  assert.equal(r.go(), "none"); r.git("checkout", "--force", "HEAD"); assert.ok(r.has("package.json"));
});
test("a partial checkout this job asked for stays, also when its age is unknown", () => {
  const r = repo(); r.sparse(); r.age(-5); assert.equal(r.go(), "own"); assert.ok(!r.has("package.json"));
  r.age(3600); assert.equal(r.go("/no/such/file"), "own"); assert.equal(r.go(undefined), "restored");
});
test("a full checkout and a folder without git are left alone", () => {
  assert.equal(repo().go(), "none");
  assert.equal(run({ env: { GITHUB_WORKSPACE: fs.mkdtempSync(path.join(os.tmpdir(), "ft-")) }, log() {} }), "none");
});
