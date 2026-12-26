// The runner gate asks for a runner only where an app is built (Kami Garden 1.2.3567, Dec 25 2026), and stays failed
// whenever the workflow does not say so clearly.
const test = require("node:test");
const assert = require("node:assert");
const { runsOnSystems, jobsOf, filesOf, builtElsewhere } = require("../scripts/build-platforms.js");
const { runnerScope } = require("../scripts/registrar-gates.js");

const APP = { id: "my-game", publicRepo: "o/My-Game-Releases" };
const wf = (jobs, name = "my-game-release.yml") => [{ name, text: `on: push\njobs:\n${jobs}` }];
const WIN = "  build:\n    runs-on: [self-hosted, Windows]\n    steps:\n      - run: gh release create v1 MyGame-win.zip MyGame-mac.zip\n";
const KAMI = `\${{ fromJSON(inputs.backup && '["backup-builder"]' || inputs.pc == 'any' && '["self-hosted","Windows"]' || '["self-hosted","Windows","r9"]') }}`;

test("runs-on: plain, list and fully written-out expressions are read; the rest is can't tell", () => {
  assert.deepStrictEqual(runsOnSystems("[self-hosted, macOS]"), ["macos"]);
  assert.deepStrictEqual(runsOnSystems("windows-latest"), ["windows"]);
  assert.deepStrictEqual(runsOnSystems("ubuntu-latest"), ["linux"]);
  assert.deepStrictEqual(runsOnSystems(KAMI), ["windows"]);
  assert.deepStrictEqual(runsOnSystems("${{ inputs.mac && 'macos-latest' || 'windows-latest' }}"), ["macos", "windows"]);
  for (const v of ["self-hosted", "[self-hosted, r9]", "${{ matrix.os }}", "${{ inputs.mac && inputs.runner || 'windows-latest' }}", "[self-hosted, \"${{ matrix.os }}\"]", "?"]) assert.strictEqual(runsOnSystems(v), null, v);
});
test("block lists are read, runner groups are not, comments are ignored", () => {
  assert.deepStrictEqual(jobsOf("jobs:\n  a:\n    runs-on:\n      - self-hosted\n      - macOS\n    steps:\n      - run: x\n").runsOn, ["[self-hosted,macOS]"]);
  assert.deepStrictEqual(jobsOf("jobs:\n  a:\n    runs-on:\n      group: big\n    steps: []\n").runsOn, ["?"]);
  assert.deepStrictEqual(jobsOf("jobs:\n  a:\n    # runs-on: [self-hosted, macOS]\n    runs-on: windows-latest  # not macOS\n").runsOn, ["windows-latest"]);
});
test("only the app's own workflow counts: a longer name is another app", () => {
  const files = [{ name: "a.yml", text: "PUBLIC: o/My-Game-Releases" }, { name: "b.yml", text: "PUBLIC: o/My-Game-Editor-Releases\nid: my-game-editor" }, { name: "my-game.yml", text: "" }];
  assert.deepStrictEqual(filesOf(files, APP).map((f) => f.name), ["a.yml", "my-game.yml"]);
});
test("a Mac version made by the Windows job needs a Windows runner, not a Mac", () => {
  const r = builtElsewhere(wf(WIN), APP, "macos");
  assert.strictEqual(r.ok, true); assert.deepStrictEqual(r.on, ["windows"]); assert.match(r.why, /my-game-release\.yml makes those files on Windows/);
});
test("a Mac job keeps the Mac required, also in a reusable workflow it calls", () => {
  assert.match(builtElsewhere(wf(`${WIN}  mac:\n    if: inputs.mac\n    runs-on: [self-hosted, macOS]\n`), APP, "macos").why, /has a macOS job/);
  const called = [...wf(`${WIN}  mac:\n    uses: ./.github/workflows/mac.yml\n`), { name: "mac.yml", text: "jobs:\n  m:\n    runs-on: macos-latest\n" }];
  assert.match(builtElsewhere(called, APP, "macos").why, /has a macOS job/);
});
test("can't tell = fail: unreadable runs-on, unknown called workflow, no workflow, no build job, files not named", () => {
  const cases = [
    [wf(`${WIN}  b:\n    runs-on: \${{ matrix.os }}\n`), /can't tell .*matrix\.os/],
    [wf(`${WIN}  b:\n    uses: other/repo/.github/workflows/build.yml@main\n`), /can't tell .*other\/repo/],
    [wf(`${WIN}  b:\n    uses: ./.github/workflows/gone.yml\n`), /can't tell .*gone\.yml/],
    [wf(WIN, "something.yml"), /no workflow names this app/],
    [wf("  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: zip MyGame-mac.zip\n"), /no Windows or macOS job/],
    [wf("  b:\n    runs-on: windows-latest\n    steps:\n      - run: build MyGame.exe\n"), /does not name them/],
  ];
  for (const [files, why] of cases) { const r = builtElsewhere(files, APP, "macos"); assert.strictEqual(r.ok, false); assert.match(r.why, why); }
  const waits = wf(`${WIN}  registrar:\n    uses: ZeeCreations/shared-workflows/.github/workflows/await-registration.yml@main\n`);
  assert.strictEqual(builtElsewhere(waits, APP, "macos").ok, true, "waiting for the Registrar builds nothing");
});

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => String(body) });
const NOW = Date.parse("2026-12-25T14:00:00Z");
/** AI-Vault as the gate sees it: runner list refused, one Windows job running, and these workflow files. */
const vault = (files, { windows = true, contents = 200, calls = [] } = {}) => async (url) => {
  calls.push(url);
  if (/\/contents\/\.github\/workflows$/.test(url)) return res(contents, files.map((f) => ({ name: f.name })));
  const one = /\/contents\/\.github\/workflows\/(.+)$/.exec(url); if (one) return res(200, files.find((f) => f.name === one[1]).text);
  if (/\/actions\/runners/.test(url)) return res(403, {});
  if (/\/jobs\?/.test(url)) return res(200, { jobs: windows ? [{ runner_name: "R7", labels: ["self-hosted", "Windows"], status: "in_progress" }] : [] });
  return res(200, { workflow_runs: [{ id: 1 }] });
};
const gate = (fetchFn, platforms = ["windows", "macos"]) => runnerScope({ id: "my-game", public_repo: "o/My-Game-Releases", private_repo: "arpeggi5150/AI-Vault" }, { platforms, fetchFn, env: { VAULT_APP_TOKEN: "t" }, now: NOW });

test("gate: Kami Garden's case passes on its Windows runner", async () => {
  const r = await gate(vault(wf(WIN.replace("[self-hosted, Windows]", KAMI))));
  assert.strictEqual(r.ok, true, r.why); assert.match(r.why, /macOS: no runner needed/);
});
test("gate: still fails for a real Mac job, an unreadable workflow, refused files, and when the building platform has no runner", async () => {
  assert.match((await gate(vault(wf(`${WIN}  mac:\n    runs-on: [self-hosted, macOS]\n`)))).why, /no self-hosted runner took a job.*has a macOS job/);
  assert.match((await gate(vault(wf(`${WIN}  x:\n    runs-on: \${{ matrix.os }}\n`)))).why, /can't tell/);
  assert.match((await gate(vault(wf(WIN), { contents: 403 }))).why, /could not be read \(HTTP 403\)/);
  const none = await gate(vault(wf(WIN), { windows: false }), ["macos"]);
  assert.strictEqual(none.ok, false); assert.match(none.why, /but Windows: no self-hosted runner/);
  for (const f of [vault(wf(`${WIN}  mac:\n    runs-on: [self-hosted, macOS]\n`)), vault(wf(WIN), { contents: 403 })]) assert.strictEqual((await gate(f)).ok, false);
});
test("gate: when every shipped platform has a runner, no workflow is read", async () => {
  const calls = []; assert.strictEqual((await gate(vault(wf(WIN), { calls }), ["windows"])).ok, true);
  assert.ok(!calls.some((u) => u.includes("/contents/")));
});
