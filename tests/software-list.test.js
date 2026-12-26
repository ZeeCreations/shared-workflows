"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { plan, newRow } = require("../scripts/software-list.js");
const t = (s) => ({ rich_text: s ? [{ plain_text: s }] : [] });
const row = (id, v) => ({ id: `page-${id}`, properties: { "Registry ID": t(id), Version: t(v) } });
const app = (id, version, more = {}) => ({ id, name: id, public: true, manifest: { version }, release: { repo: `Z/${id}-Releases` }, status: "Current", platforms: ["windows", "macos", "linux"], ...more });

test("only a row that differs is changed; an empty version is filled", () => {
  const p = plan([app("a", "0.4.0"), app("b", "1.0.0"), app("c", "2.0.0")], [row("a", "0.3.0"), row("b", "1.0.0"), row("c", "")]);
  assert.deepStrictEqual(p.change.map((c) => [c.id, c.from, c.to]), [["a", "0.3.0", "0.4.0"], ["c", "", "2.0.0"]]);
});
test("a run for one app touches that app only and adds no row", () => {
  const p = plan([app("a", "0.4.0"), app("b", "2.0.0"), app("n", "1.0.0")], [row("a", "0.3.0"), row("b", "1.0.0")], "a");
  assert.deepStrictEqual(p.change.map((c) => c.id), ["a"]); assert.strictEqual(p.add.length, 0);
  assert.strictEqual(plan([app("n", "1.0.0")], [], "n").add.length, 0);
});
test("a full run adds a released program without a row, never a private or unreleased one", () => {
  const p = plan([app("n", "1.0.0"), app("x", "1.0.0", { public: false }), app("y", "1.0.0", { release: null })], []);
  assert.deepStrictEqual(p.add.map((a) => a.id), ["n"]);
});
test("a version never goes backwards, and a source-versioned app counts at its registered version", () => {
  const p = plan([app("a", "0.3.0"), app("k", "1.3.0", { manifest: { version: "1.3.0", registered: { version: "1.2.9" } } })], [row("a", "0.4.0"), row("k", "1.2.0")]);
  assert.strictEqual(p.behind.length, 1); assert.deepStrictEqual(p.change.map((c) => c.to), ["1.2.9"]);
});
test("a new row uses only options the list has", () => {
  const p = newRow(app("n", "1.0.0", { status: "setup", web_url: "https://n.web.app" }));
  assert.ok(!p.Status); assert.deepStrictEqual(p.Platforms.multi_select, [{ name: "Windows" }, { name: "Mac" }]);
  assert.strictEqual(p.Web.url, "https://n.web.app");
});
test("a list the integration can't open is named as an access problem, in one line; other errors stay as they are", () => {
  const { reasonOf } = require("../scripts/software-list.js");
  const r = reasonOf('Notion POST /databases/x/query: 404 {"code":"object_not_found",\n"message":"Could not find database"}', "Registrar");
  assert.match(r, /integration "Registrar" behind NOTION_TOKEN has no access/); assert.ok(!r.includes("\n"));
  assert.strictEqual(reasonOf("a: Version did not\nread back"), "a: Version did not read back");
});
