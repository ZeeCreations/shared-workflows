// node --test tests/name-check.test.js — the Task Manager name rule (pure part).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { check } = require("../scripts/name-check.js");

test("a real productName with description = productName passes", () => {
  const r = check({ name: "software-manager", productName: "Software Manager", description: "Software Manager", build: { productName: "Software Manager" } });
  assert.deepEqual(r.problems, []); assert.equal(r.names.fileDescription, "Software Manager"); assert.equal(r.names.exe, "Software Manager.exe");
});
test("a tagline in description is what Task Manager would show: flagged with the exact fix", () => {
  const r = check({ name: "web-ai-hub", productName: "Web AI Hub", description: "One Chrome-based browser for all your web AIs" });
  assert.equal(r.problems.length, 1); assert.match(r.problems[0], /Processes list would show "One Chrome-based browser.*set "description" to "Web AI Hub"/);
});
test("no productName or a generic one is flagged", () => {
  assert.match(check({ name: "x" }).problems[0], /no productName/);
  assert.match(check({ name: "x", productName: "Electron", description: "Electron" }).problems[0], /generic/);
});
test("electron-builder.json's productName wins over package.json", () => {
  const r = check({ name: "x", description: "Real App" }, { productName: "Real App" });
  assert.deepEqual(r.problems, []);
});
