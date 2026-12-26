"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { statusEvent } = require("../scripts/board-status");

test("board status card: one work event for the named project, https evidence only, lengths capped", () => {
  const e = statusEvent({ projectId: "web-ai-hub", name: "Web AI Hub", lane: "blocked", statusLine: "x".repeat(300), nextAction: "merge #33", waitingOn: "Claude", evidence: ["https://github.com/a/b/pull/1", "javascript:alert(1)", "http://x"], runId: "7", now: () => "t" });
  assert.strictEqual(e.target.project_id, "web-ai-hub");
  assert.strictEqual(e.event_id, "status-7-web-ai-hub");
  assert.strictEqual(e.data.lane, "blocked");
  assert.strictEqual(e.data.status_line.length, 200);
  assert.deepStrictEqual(e.evidence.map((x) => x.url), ["https://github.com/a/b/pull/1"]);
});

test("board status card: refuses a project id that isn't one, and an empty status", () => {
  assert.throws(() => statusEvent({ projectId: "Bad Id", statusLine: "x" }), /not a board project id/);
  assert.throws(() => statusEvent({ projectId: "web-ai-hub", statusLine: " " }), /status_line is empty/);
});

test("board status card: a card that no longer waits on Zee drops its old question; one that does keeps it", () => {
  assert.strictEqual(statusEvent({ projectId: "a", lane: "done", statusLine: "x" }).data.decision, null);
  assert.ok(!("decision" in statusEvent({ projectId: "a", lane: "waiting_zee", statusLine: "x" }).data));
});
