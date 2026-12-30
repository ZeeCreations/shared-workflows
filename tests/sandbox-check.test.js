"use strict";
const { test } = require("node:test"), assert = require("node:assert");
const { look } = require("../scripts/sandbox-check");

const db = (t) => ({ object: "data_source", id: "id-1", title: [{ plain_text: t }] });
const notion = (...pages) => { let i = 0; return async () => ({ status: 200, json: async () => ({ results: pages[i], has_more: ++i < pages.length, next_cursor: i < pages.length ? "c" : null }) }); };

test("it counts the sandbox databases on every page of the list", async () => {
  assert.deepStrictEqual(await look("ntn_a", notion([db("Sandbox Registry"), db("Real")], [db("shop (SANDBOX)")])), { sandbox: 2, other: 1 });
});
test("what stops the test is said, without the key or a name", async () => {
  await assert.rejects(look("ntn_a", notion([])), /no database is shared/);
  await assert.rejects(look("ntn_a", notion([db("Payroll")])), (e) => /none of its 1 databases/.test(e.message) && !/Payroll/.test(e.message));
  const no = async () => ({ status: 401 });
  await assert.rejects(look("ntn_abc123", no), (e) => /is written like/.test(e.message) && !/abc123/.test(e.message));
  await assert.rejects(look('"ntn_abc123"', no), (e) => /not written like/.test(e.message) && !/abc123/.test(e.message));
  await assert.rejects(look("ntn_a", async () => ({ status: 500 })), /HTTP 500/);
  await assert.rejects(look("ntn_a", async () => ({ status: 200, json: async () => ({}) })), /not understood/);
});
