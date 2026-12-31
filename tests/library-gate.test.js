const test = require("node:test"), assert = require("node:assert");
const { libraryGate, atLeast } = require("../scripts/library-gate.js");
const yes = { format: "shared-library/1", access: "read-write", since: "1.2.3577" };

test("Kami Garden, its editors and CharacterPerfect have to say it", () => {
  for (const id of ["kami-garden", "kami-garden-loot-editor", "characterperfect"]) { const g = libraryGate({ id }, "9.0.0"); assert.ok(!g.ok && !g.said); assert.match(g.why, /one_library/); assert.ok(!libraryGate({ id, one_library: { access: "none", why: "x" } }, "9.0.0").ok); }
  assert.ok(libraryGate({ id: "kami-garden", one_library: yes }, "1.2.3577").ok);
});
test("a version from before it is stopped", () => { const g = libraryGate({ id: "kami-garden", one_library: yes }, "1.2.3576"); assert.ok(!g.ok); assert.match(g.why, /1\.2\.3576.*since 1\.2\.3577/); });
test("other programs may say nothing yet, but what they say has to be right", () => {
  const g = libraryGate({ id: "roomperfect" }, "1.0.0"); assert.ok(g.ok && !g.said);
  assert.ok(!libraryGate({ id: "roomperfect", one_library: { access: "none" } }).ok);
  assert.ok(libraryGate({ id: "roomperfect", one_library: { access: "none", why: "a clock" } }).ok);
  assert.ok(!libraryGate({ id: "roomperfect", one_library: { ...yes, format: "mine/1" } }).ok);
  assert.ok(!libraryGate({ id: "roomperfect", one_library: { ...yes, access: "some" } }).ok);
  assert.ok(!libraryGate({ id: "roomperfect", one_library: { ...yes, since: "" } }).ok);
});
test("versions go by their numbers", () => { assert.ok(atLeast("0.10.0", "0.9.9")); assert.ok(!atLeast("0.6.0", "0.7.0")); assert.ok(atLeast("1.2.3577", "1.2.3577")); });
