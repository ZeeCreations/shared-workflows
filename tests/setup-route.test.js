// Release, web and secret route of the Setup check.
const test = require("node:test");
const assert = require("node:assert");
const { secretsIn, filesOf, secretVerdict, webVerdict, routeRows, FIREBASE_PROJECT } = require("../scripts/setup-route.js");

const manifest = { id: "new-app", private_repo: "ZeeCreations/New-App", public_repo: "ZeeCreations/New-App-Releases", vault_path: "programs/new-app/", web: { firebase_site: "new-app-zee", firebase_project: FIREBASE_PROJECT } };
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
  assert.deepStrictEqual(Object.keys(r), ["library entry", "release route", "web route", "program-held secrets", "build disk"]);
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
