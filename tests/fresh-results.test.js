"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const { run, inside } = require("../.github/actions/fresh-results/index.js");

// Every workspace here is a new folder made by this test.
function workspace(...files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fr-")), said = [];
  for (const f of files) { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); }
  return { root, said, has: (f) => fs.existsSync(path.join(root, f)), go: (folders) => run({ env: { GITHUB_WORKSPACE: root, INPUT_FOLDERS: folders }, log: (s) => said.push(s) }) };
}

// Only the path check: nothing is removed here.
test("never the checkout itself, git, node_modules or anything outside", () => {
  const root = path.resolve("some-checkout");
  for (const bad of [".", "..", "../x", "/", ".git", "node_modules/a", "a/../.."]) assert.throws(() => inside(root, bad), /not a result folder/, bad);
  assert.equal(inside(root, "test-results"), path.join(root, "test-results"));
});
test("an earlier build's results go, the caches stay", () => {
  const w = workspace("test-results/e2e.json", "test-results/e2e-data/a/b", "node_modules/x/test-results/keep", "release/app.exe");
  assert.equal(w.go(), 2); assert.deepEqual(fs.readdirSync(path.join(w.root, "test-results")), []);
  assert.ok(w.has("node_modules/x/test-results/keep") && w.has("release/app.exe")); assert.match(w.said[0], /removed 2 item/);
});
test("a clean workspace is fine, and other folders can be named", () => {
  assert.equal(workspace("src/a").go(), 0);
  const w = workspace("out/shots/a.json", "test-results/a"); assert.equal(w.go("out/shots\n other"), 1); assert.ok(w.has("test-results/a"));
});
test("a committed file stays, everything next to it goes", () => {
  const w = workspace("test-results/base/expected.json", "test-results/README.md"), git = (...a) => execFileSync("git", a, { cwd: w.root, stdio: "pipe" });
  git("init", "-q"); git("add", ".");
  for (const f of ["old.json", "base/old.json", "run/old.json"]) { const p = path.join(w.root, "test-results", f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); }
  assert.equal(w.go(), 3);
  assert.ok(w.has("test-results/base/expected.json") && w.has("test-results/README.md"));
  for (const f of ["old.json", "base/old.json", "run"]) assert.ok(!w.has(`test-results/${f}`), f);
});

const job = (name, on, clean, ...uses) => `  ${name}:\n    runs-on: ${on}\n    steps:\n      - uses: actions/checkout@v4\n${clean ? `        with:\n          clean: ${clean}\n` : ""}${uses.map((u) => `      - uses: ZeeCreations/shared-workflows/.github/actions/${u}@main\n`).join("")}`;
test("a job that keeps its workspace needs fresh-results or job-temp", () => {
  const { keptJobs, keptVerdict } = require("../scripts/setup-route");
  const own = "[self-hosted, macOS]";
  const text = `jobs:\n${job("bad", own, "false")}${job("quoted", own, "'false'")}${job("ok1", own, "false", "fresh-results")}${job("ok2", own, "false", "job-temp")}${job("cleans", own, "")}${job("cleans2", own, "true")}${job("cloud", "ubuntu-latest", "false")}`;
  assert.deepEqual(keptJobs(text), ["bad", "quoted"]); assert.deepEqual(keptJobs(text.replace(/\n/g, "\r\n")), ["bad", "quoted"]);
  assert.match(keptVerdict([{ name: "ci.yml", text }]).why, /bad \(ci\.yml\)/); assert.equal(keptVerdict([]).ok, true);
});
test("the org list names kept jobs and what it could not read", async () => {
  const { scan } = require("../scripts/kept-workspaces");
  const files = { "z/a": { "ci.yml": `jobs:\n${job("bad", "[self-hosted, Windows]", "false")}` }, "z/b": { "ci.yml": "jobs:\n" } };
  const old = { id: 1, workflow_id: 7, head_branch: "x", event: "pull_request" }, late = { ...old, id: 2, name: "Mac build", created_at: "T" };
  const request = async (_m, url) => {
    if (url.includes("/actions/runs?")) return { status: 200, json: { workflow_runs: !url.startsWith("/repos/z/a/") ? [] : url.endsWith("pending") ? [late, { ...late, id: 3, head_branch: "y" }] : url.endsWith("queued") ? [old] : [] } };
    if (url.includes("/actions/artifacts?")) return { status: 200, json: { artifacts: url.startsWith("/repos/z/a/") ? [{ name: "win-1234567", size_in_bytes: 5 }, { name: "win-7654321", size_in_bytes: 7 }, { name: "gone", size_in_bytes: 9, expired: true }] : [] } };
    if (url === "/repos/z/a") return { status: 200, json: { private: true } };
    const [, repo, f] = url.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/\.github\/workflows\/?(.*)$/);
    if (repo === "z/none") return { status: 404 }; if (repo === "z/shut") return { status: 403 };
    return { status: 200, json: f ? { content: Buffer.from(files[repo][f]).toString("base64") } : Object.keys(files[repo]).map((name) => ({ name })) };
  };
  const r = await scan("t", { reachFn: async () => ({ ok: true, repos: ["z/a", "z/b", "z/none", "z/shut", "z/a-releases"], gh: { request } }) });
  assert.deepEqual(r, { read: 3, unread: ["z/shut"], kept: ["z/a: bad (ci.yml)"], stubborn: [], twice: [], waiting: [], held: ["z/a: run 2 (Mac build, x) waits for run 1 since T"], quota: [], storage: [["z/a", { count: 2, bytes: 12, private: true, names: [["win", 12]] }]] });
});
