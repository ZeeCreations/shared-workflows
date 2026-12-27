// Release, web and secret route of the Setup check.
const test = require("node:test");
const assert = require("node:assert");
const { secretsIn, filesOf, secretVerdict, entryVerdict, webVerdict, routeRows, FIREBASE_PROJECT } = require("../scripts/setup-route.js");
const { recordGap } = require("../scripts/await-registration.js");

const manifest = { id: "new-app", name: "New App", kind: "electron", version: "0.0.0", genre: "Utilities", private_repo: "ZeeCreations/New-App", public_repo: "ZeeCreations/New-App-Releases", vault_path: "programs/new-app/", web: { firebase_site: "new-app-zee", firebase_project: FIREBASE_PROJECT } };
/** A stand-in GitHub. files: { name: text } of the build repo's workflows. */
const gh = ({ m = manifest, files = {}, pub = { private: false }, listed = true } = {}) => async (url) => {
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
  if (/software-registry\.json$/.test(url)) return res(200, { apps: listed ? [{ id: "new-app", manifest_path: "programs/new-app/app-manifest.json" }] : [] });
  if (/app-manifest\.json$/.test(url)) return res(200, m);
  if (/\/contents\/\.github\/workflows$/.test(url)) return Object.keys(files).length ? res(200, Object.keys(files).map((name) => ({ name }))) : res(404, {});
  const f = /\/workflows\/([^/]+)$/.exec(url); if (f) return res(200, files[f[1]]);
  if (/New-App-Releases$/.test(url)) return pub ? res(200, pub) : res(404, {});
  return res(200, { private: true });
};
const run = async (o = {}, repo = "ZeeCreations/New-App") => Object.fromEntries((await routeRows({ app: "new-app", repo, env: { ORG_APP_TOKEN: "o", VAULT_APP_TOKEN: "v" }, fetchFn: gh(o), reachFn: async () => ({ ok: true, repos: o.reach || ["zeecreations/new-app", "zeecreations/new-app-releases"] }) })).map(([k, ok, why]) => [k, { ok, why }]));

test("a program on the central route passes every row", async () => {
  const r = await run({ files: { "build.yml": "env:\n  T: ${{ secrets.GITHUB_TOKEN }}" } });
  assert.deepStrictEqual(Object.entries(r).filter(([, v]) => !v.ok), []);
  assert.deepStrictEqual(Object.keys(r), ["library entry", "release route", "web route", "program-held secrets", "build disk", "test results", "cancel", "work twice", "own pace", "artifact storage", "Windows shell"]);
});
test("not in the library: says so and stops", async () => {
  const r = await run({ listed: false });
  assert.strictEqual(r["library entry"].ok, false); assert.strictEqual(Object.keys(r).length, 1);
});
test("no public repo, a private one, an unreached one and another build repo each fail the release route", async () => {
  assert.match((await run({ pub: null }))["release route"].why, /HTTP 404/);
  assert.match((await run({ pub: { private: true } }))["release route"].why, /not public/);
  assert.match((await run({ reach: ["zeecreations/new-app"] }))["release route"].why, /App is not installed/);
  assert.match((await run({}, "ZeeCreations/Other"))["release route"].why, /built in ZeeCreations\/Other/);
});
test("web route: shared project or self-hosted, nothing else", () => {
  assert.strictEqual(webVerdict(manifest).ok, true);
  assert.strictEqual(webVerdict({ web: { kind: "self-hosted" } }).ok, true);
  assert.strictEqual(webVerdict({}).ok, false);
  assert.strictEqual(webVerdict({ web: { firebase_site: "new-app-zee", firebase_project: "other" } }).ok, false);
});
test("secrets the central pipeline holds fail; comments and the program's own don't", () => {
  assert.deepStrictEqual(secretsIn("# secrets.OLD_ONE\nx: ${{ secrets.GITHUB_TOKEN }}\ny: ${{ secrets['A_B'] }}"), ["A_B"]);
  for (const n of ["MASTER_BOARD_PUSH_TOKEN", "ARCANA_SUITE_FIREBASE_SA", "KAMI_PUBLIC_TOKEN", "COMMAND_CENTER_PUBLIC_RELEASES", "NOTION_TOKEN", "UPDATE_SIGNING_KEY"]) assert.strictEqual(secretVerdict([{ name: "a.yml", text: `x: \${{ secrets.${n} }}` }]).ok, false, n);
  assert.strictEqual(secretVerdict([{ name: "a.yml", text: "x: ${{ secrets.REGISTRAR_START_KEY }} ${{ secrets.WEATHER_API_KEY }}" }]).ok, true);
});
test("in a repo of many apps only this app's workflows count", () => {
  const files = [{ name: "new-app-release.yml", text: "" }, { name: "other.yml", text: "paths: programs/new-app/**" }, { name: "x.yml", text: "programs/new-app-two/" }];
  assert.deepStrictEqual(filesOf(files, { id: "new-app", m: manifest, shared: true }).map((f) => f.name), ["new-app-release.yml", "other.yml"]);
});

test("build disk: a job that checks code out on a build machine needs job-temp", () => {
  const { diskJobs, diskVerdict } = require("../scripts/setup-route");
  const job = (name, on, ...uses) => `  ${name}:\n    runs-on: ${on}\n    steps:\n${uses.map((u) => `      - uses: ${u}\n`).join("")}`;
  const temp = "ZeeCreations/shared-workflows/.github/actions/job-temp@main", out = "actions/checkout@v4";
  const text = `name: x\njobs:\n${job("good", "[self-hosted, macOS]", out, temp)}${job("bad", "[self-hosted, Windows]", out)}${job("cloud", "ubuntu-latest", out)}${job("asks", "[self-hosted, Windows]")}  shared:\n    uses: ZeeCreations/shared-workflows/.github/workflows/plan-publish.yml@main\n`;
  assert.deepEqual(diskJobs(text), ["bad"]); assert.deepEqual(diskJobs(text.replace(/\n/g, "\r\n")), ["bad"]);
  assert.deepEqual(diskJobs(`jobs:\n${job("matrix", "${{ matrix.on }}", out)}`), ["matrix"]);
  assert.match(diskVerdict([{ name: "ci.yml", text }]).why, /bad \(ci\.yml\)/); assert.equal(diskVerdict([]).ok, true);
});

test("build labels: every fixed label set needs one online runner that has all of them", () => {
  const { labelSets, labelVerdict } = require("../scripts/setup-route");
  const text = "jobs:\n  a:\n    runs-on: [self-hosted, Windows, sm-build] # installer\n  b:\n    runs-on:\n      - self-hosted\n      - \"macOS\" # the Mac\n    steps: []\n  c:\n    runs-on: ubuntu-latest\n  d:\n    runs-on: ${{ fromJSON(inputs.on) }}\n  # runs-on: [self-hosted, old]\n";
  assert.deepEqual(labelSets(text), [["self-hosted", "Windows", "sm-build"], ["self-hosted", "macOS"]]);
  assert.deepEqual(labelSets(text.replace(/\n/g, "\r\n")), labelSets(text));
  const r = (name, status, ...l) => ({ name, status, labels: ["self-hosted", ...l].map((n) => ({ name: n })) });
  const files = [{ name: "build.yml", text }], mac = r("Mac", "online", "macOS");
  assert.match(labelVerdict(files, [r("PC", "online", "Windows", "sm-build"), mac]).why, /sm-build\]: PC; \[self-hosted, macOS\]: Mac/);
  for (const pc of [r("PC", "online", "Windows"), r("PC", "offline", "Windows", "sm-build")]) { const v = labelVerdict(files, [pc, mac]); assert.equal(v.ok, false); assert.match(v.why, /has \[self-hosted, Windows, sm-build\]:/); }
  assert.equal(labelVerdict([], []).ok, true);
});
test("a library needs no web site; a site it does name is still checked", () => {
  assert.equal(webVerdict({ kind: "library" }).ok, true);
  assert.equal(webVerdict({ kind: "library", web: { firebase_site: "lib-site", firebase_project: "other" } }).ok, false);
});
test("a build repo that does not exist is named first, as setup's job", async () => {
  const inner = gh({ listed: false });
  const fetchFn = async (url) => (/repos\/ZeeCreations\/New-App$/.test(url) ? { ok: false, status: 404 } : inner(url));
  const rows = await routeRows({ app: "new-app", repo: "ZeeCreations/New-App", env: { ORG_APP_TOKEN: "o", VAULT_APP_TOKEN: "v" }, fetchFn, reachFn: async () => ({ ok: true, repos: [] }) });
  assert.equal(rows[0][0], "build repo"); assert.equal(rows[0][1], false); assert.match(rows[0][2], /Muse makes it/);
});
test("the runner list reaches the label row", async () => {
  const text = "jobs:\n  a:\n    runs-on: [self-hosted, Windows, sm-build]\n";
  const rows = await routeRows({ app: "new-app", repo: "ZeeCreations/New-App", env: { ORG_APP_TOKEN: "o", VAULT_APP_TOKEN: "v" }, runners: [], fetchFn: gh({ files: { "b.yml": text } }), reachFn: async () => ({ ok: true, repos: ["zeecreations/new-app", "zeecreations/new-app-releases"] }) });
  assert.deepEqual(rows.at(-1).slice(0, 2), ["build labels", false]);
});

test("a Windows job on PowerShell 7 is named; Windows PowerShell, Mac and Linux jobs pass", () => {
  const { pwshJobs, shellVerdict } = require("../scripts/setup-route");
  const text = [
    "jobs:",
    "  win:",
    "    runs-on: [self-hosted, Windows]",
    "    defaults:",
    "      run:",
    "        shell: pwsh",
    "    steps: []",
    "  win-ok:",
    "    runs-on: [self-hosted, Windows]",
    "    defaults:",
    "      run:",
    "        shell: powershell",
    "    steps: []",
    "  win-list:",
    "    runs-on:",
    "      - self-hosted",
    "      - Windows",
    "    steps:",
    "      - run: node -v",
    "        shell: pwsh",
    "  mac:",
    "    runs-on: [self-hosted, macOS]",
    "    steps:",
    "      - run: node -v",
    "        shell: pwsh",
  ].join("\n");
  assert.deepEqual(pwshJobs(text), ["win", "win-list"]);
  assert.match(shellVerdict([{ name: "release.yml", text }]).why, /win \(release\.yml\), win-list \(release\.yml\)/);
  const top = ["defaults:", "  run:", "    shell: pwsh", "jobs:", "  build:", "    runs-on: windows-latest", "    steps: []"].join("\n");
  assert.deepEqual(pwshJobs(top), ["build"]);
  assert.equal(shellVerdict([]).ok, true);
});

test("a build machine job must let a cancel through", () => {
  const { stubbornJobs, stubbornVerdict } = require("../scripts/setup-route");
  const job = (name, cond, on = "[self-hosted, macOS]") => `  ${name}:\n    needs: plan\n${cond ? `    if: ${cond}\n` : ""}    runs-on: ${on}\n    steps:\n      - if: always()\n        run: x\n`;
  const text = `jobs:\n${job("mac", "always() && needs.plan.result == 'success'")}${job("folded", ">-\n      always() &&\n      needs.plan.result == 'success'")}${job("good", "${{ !cancelled() && needs.plan.result == 'success' }}")}${job("plain", "")}${job("gate", "always() && needs.mac.result != 'cancelled'")}${job("publish", "always() && needs.plan.outputs.publish == 'true'")}${job("cloud", "always()", "ubuntu-latest")}`;
  assert.deepEqual(stubbornJobs(text), ["mac", "folded"]); assert.deepEqual(stubbornJobs(text.replace(/\n/g, "\r\n")), ["mac", "folded"]);
  assert.match(stubbornVerdict([{ name: "ci.yml", text }]).why, /!cancelled\(\).*mac \(ci\.yml\)/); assert.equal(stubbornVerdict([]).ok, true);
});

test("no job may depend on GitHub's shared artifact storage", () => {
  const { artifactJobs, artifactVerdict } = require("../scripts/setup-route");
  const j = (name, ...steps) => `  ${name}:\n    runs-on: [self-hosted, Windows]\n    steps:\n      - uses: actions/checkout@v4\n${steps.join("")}      - run: echo done\n`;
  const up = "      - uses: actions/upload-artifact@v4\n        with: { name: a, path: b }\n", may = "      - name: Keep\n        continue-on-error: true\n        uses: actions/upload-artifact@v4\n";
  const down = "      - uses: actions/download-artifact@v4\n        continue-on-error: true\n";
  const text = `on: push\njobs:\n${j("bad", up)}${j("mixed", may, up)}${j("ok", may)}${j("next", down)}${j("none")}  call:\n    uses: ./.github/workflows/x.yml\n`;
  assert.deepEqual(artifactJobs(text), [["bad", "upload"], ["mixed", "upload"], ["next", "download"]]); assert.deepEqual(artifactJobs(text.replace(/\n/g, "\r\n")).length, 3);
  const v = artifactVerdict([{ name: "b.yml", text }]); assert.equal(v.ok, false); assert.match(v.why, /artifact, in: next \(b\.yml\); add .* in: bad \(b\.yml\), mixed/); assert.equal(artifactVerdict([]).ok, true);
  const fs = require("node:fs"), dir = require("node:path").join(__dirname, "../.github/workflows");
  for (const f of fs.readdirSync(dir)) assert.deepEqual(artifactJobs(fs.readFileSync(`${dir}/${f}`, "utf8")), [], f);
});
test("a library entry the release read-back would refuse stops setup (BackupPerfect 0.1.0's genre)", async () => {
  const bad = await run({ m: { ...manifest, genre: "Backup and archive" } });
  assert.strictEqual(bad["library entry"].ok, false);
  assert.match(bad["library entry"].why, /app-manifest\.json: genre "Backup and archive" is not on the closed list/);
  assert.strictEqual(bad["release route"].ok, true); // the other rows are still looked at
  assert.strictEqual((await run())["library entry"].ok, true);
  // The same answer as the read-back itself, for every field it asks for.
  const genres = require("../data/genres.json");
  for (const change of [{}, { genre: "Backup and archive" }, { genre: "" }, { name: "" }, { kind: "" }, { version: "" }]) {
    const m = { ...manifest, ...change };
    assert.strictEqual(entryVerdict(m, "x").ok, recordGap({ genres }, { ...m, public: true, web_url: "https://x" }) === "", JSON.stringify(change));
  }
});
