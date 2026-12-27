const test = require("node:test");
const assert = require("node:assert");
const { callerVersion } = require("../scripts/await-registration.js");

test("await: version from package.json when the file is there", () => {
  assert.strictEqual(callerVersion(() => '{"version":"0.2.0"}', () => { throw new Error("no git"); }), "0.2.0");
});

test("await: sparse workspace without package.json falls back to git HEAD", () => {
  const read = () => { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; };
  let asked;
  assert.strictEqual(callerVersion(read, (spec) => { asked = spec; return '{"version":"0.1.0"}'; }), "0.1.0");
  assert.strictEqual(asked, "HEAD:package.json");
});

test("await: no version at all is an error that names the fix", () => {
  assert.throws(() => callerVersion(() => "{}"), /pass the version input/);
});

const { commitVersion } = require("../scripts/await-registration.js");
const env = { GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc", GITHUB_TOKEN: "t" }, answer = (status, text = "") => ({ ok: status === 200, status, text: async () => text });
test("await: without a checkout the version is the committed one, and a passing fault is tried again", async () => {
  const asked = [];
  assert.strictEqual(await commitVersion(env, async (url) => { asked.push(url); return asked.length < 2 ? answer(502) : answer(200, '{"version":"0.8.0"}'); }, 0), "0.8.0");
  assert.strictEqual(asked[1], "https://api.github.com/repos/o/r/contents/package.json?ref=abc");
  await assert.rejects(commitVersion(env, async () => answer(404), 0), /pass the version input/);
  await assert.rejects(commitVersion(env, async () => { throw new Error("offline"); }, 0), /offline/);
});
test("the shared jobs that wait or only ask GitHub need no Git on the PC", () => {
  const fs = require("node:fs"), path = require("node:path"), root = path.join(__dirname, "..");
  for (const w of ["await-registration", "check-runners"]) {
    const y = fs.readFileSync(path.join(root, ".github/workflows", `${w}.yml`), "utf8");
    assert.doesNotMatch(y, /actions\/checkout@|^\s+run:/m, w); assert.ok(y.includes(`shared-workflows/.github/actions/${w}@main`), w);
    assert.match(fs.readFileSync(path.join(root, ".github/actions", w, "index.js"), "utf8"), /scripts\//);
  }
});
