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
