"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { noteEvent, evidenceOf } = require("../scripts/board-note");
const base = { app: "burstshot", name: "BurstShot", now: () => "2026-12-25T17:00:00Z", runId: "7" };

test("a blocked card names its blocker, on the same card the Registrar uses", () => {
  const ev = noteEvent({ ...base, lane: "blocked", status: "0.5.0 not public yet", waitingOn: "Mac build: queued for the only Mac" });
  assert.equal(ev.target.project_id, "sof-app-burstshot");
  assert.equal(ev.event_id, "registrar-7-burstshot-note");
  assert.deepEqual(ev.data, { lane: "blocked", status_line: "0.5.0 not public yet", waiting_on: "Mac build: queued for the only Mac", next_action: "", decision: null });
  assert.throws(() => noteEvent({ ...base, lane: "blocked", status: "x" }), /exact blocker/);
});

test("done needs a link, and every link is https with a label", () => {
  assert.throws(() => noteEvent({ ...base, lane: "done", status: "0.5.0 registered" }), /evidence link/);
  const ev = noteEvent({ ...base, lane: "done", status: "0.5.0 registered", evidence: "Release=https://github.com/a/b/releases/tag/v1?x=1 | Manifest=https://github.com/a/c" });
  assert.deepEqual(ev.evidence, [{ label: "Release", url: "https://github.com/a/b/releases/tag/v1?x=1" }, { label: "Manifest", url: "https://github.com/a/c" }]);
  assert.throws(() => evidenceOf("Release=http://example.com"), /label=https/);
  assert.throws(() => evidenceOf("javascript:alert(1)"), /label=https/);
});

test("unknown lanes, bad ids and too long text are refused, never cut", () => {
  assert.throws(() => noteEvent({ ...base, lane: "shipped", status: "x" }), /lane/);
  assert.throws(() => noteEvent({ ...base, app: "../x", lane: "cooking", status: "x" }), /app id/);
  assert.throws(() => noteEvent({ ...base, lane: "cooking", status: "x".repeat(201) }), /max 200/);
});
