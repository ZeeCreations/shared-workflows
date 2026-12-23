"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { newestStaged } = require("../scripts/publisher.js");
const it = (tag, pub) => ({ rel: { tag_name: tag }, ready: pub ? { public_tag: pub } : {} });

test("PatchPerfect Dec 21: only the newest staged draft is published; the older one is superseded", () => {
  const r = newestStaged([it("v0.2.1"), it("v0.2.0")]);
  assert.deepStrictEqual(r.publish.map((x) => x.rel.tag_name), ["v0.2.1"]);
  assert.deepStrictEqual(r.superseded.map((x) => [x.rel.tag_name, x.by]), [["v0.2.0", "v0.2.1"]]);
  assert.deepStrictEqual(newestStaged([it("v0.2.0"), it("v0.10.0")]).publish.map((x) => x.rel.tag_name), ["v0.10.0"]);
});

test("one draft, prefixed tags, unreadable versions and equal versions are unchanged", () => {
  assert.strictEqual(newestStaged([it("v1.0.0")]).superseded.length, 0);
  assert.deepStrictEqual(newestStaged([it("x", "song-sense-v1.0.1"), it("y", "song-sense-v1.0.0")]).publish.map((x) => x.rel.tag_name), ["x"]);
  assert.strictEqual(newestStaged([it("nightly"), it("v1.0.0")]).publish.length, 2);
  assert.strictEqual(newestStaged([it("v0.3.6-test.154"), it("v0.3.6-test.155")]).publish.length, 2);
  assert.deepStrictEqual(newestStaged([]), { publish: [], superseded: [] });
});

test("PatchPerfect Dec 21 (run 50939279013): a leftover draft at or below the newest PUBLIC release is never published", () => {
  const r = newestStaged([it("v0.2.0")], "v0.2.1");
  assert.deepStrictEqual(r.publish, []);
  assert.deepStrictEqual(r.superseded.map((x) => [x.rel.tag_name, x.by]), [["v0.2.0", "v0.2.1 (public)"]]);
  assert.strictEqual(newestStaged([it("v0.2.1")], "v0.2.1").publish.length, 1, "its own tag already public: idempotent re-run goes on");
  assert.strictEqual(newestStaged([it("v0.2.2")], "v0.2.1").publish.length, 1);
  assert.strictEqual(newestStaged([it("v0.2.0"), it("v0.2.2")], "v0.2.1").publish.map((x) => x.rel.tag_name).join(), "v0.2.2");
  assert.strictEqual(newestStaged([it("v1.0.0")], "").publish.length, 1, "no public release yet");
});

test("SolTone Dec 22: two apps in one public repo; a sibling's release at the same version never supersedes a draft", () => {
  const { newestPublicRelease } = require("../scripts/public-registry.js");
  const pub = [{ tag_name: "soltone-convert-v0.1.0", assets: [] }];
  const newest = newestPublicRelease(pub, "Z/SolTone-Releases", "soltone-ringtones-v");
  assert.strictEqual(newest, null);
  assert.strictEqual(newestStaged([it("soltone-ringtones-v0.1.0")], newest ? newest.tag_name : "").publish.length, 1);
  assert.strictEqual(newestStaged([it("soltone-convert-v0.0.9")], newestPublicRelease(pub, "Z/SolTone-Releases", "soltone-convert-v").tag_name).publish.length, 0);
});
