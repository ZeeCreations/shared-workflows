"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { APP_KINDS, isAppKind, kindOk } = require("../scripts/app-kinds");

test("App Library kinds: Software Manager's list, nothing invented", () => {
  assert.strictEqual(APP_KINDS.length, 9);
  for (const k of ["electron", "windows-installer", "web-app", "godot", "static-web"]) assert.ok(isAppKind(k), k);
  for (const k of ["desktop-web-app", "", undefined, null, "Electron"]) assert.ok(!isAppKind(k), String(k));
});

test("libraries pass the gate but are not App Library apps", () => {
  for (const k of ["library", "embedded-engine"]) { assert.ok(kindOk(k), k); assert.ok(!isAppKind(k), k); }
  assert.ok(!kindOk("desktop-web-app"));
});
