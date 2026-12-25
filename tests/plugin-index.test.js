"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { checkIndex, checkDownloads, older } = require("../scripts/plugin-index");

const SHA = "a".repeat(64);
const URL_ = "https://github.com/arpeggi5150/Song-Sense-Releases/releases/download/song-sense-v1.0.1/Song-Sense-1.0.1-VST3.zip";
const list = (p = {}, d = {}) => ({ format: "solplugs-index", format_version: 1, name: "SolPlugs", packages: [{ id: "song-sense", version: "1.0.1", downloads: [{ url: URL_, size: 10, sha256: SHA, ...d }], ...p }] });
const buf = (x) => Buffer.from(JSON.stringify(x));

test("versions compare by number", () => {
  assert.ok(older("1.9.0", "1.10.0"));
  assert.ok(!older("1.10.0", "1.9.0"));
  assert.ok(!older("1.0.0", "1.0.0"));
});

test("a good list passes, the first time and as an update", () => {
  assert.equal(checkIndex(buf(list()), null).packages.length, 1);
  assert.ok(checkIndex(buf(list({ version: "1.0.2" })), list()));
  assert.ok(checkIndex(buf(list()), list()));
});

test("a bad list is refused with the reason", () => {
  assert.throws(() => checkIndex(Buffer.from("no"), null), /not JSON/);
  assert.throws(() => checkIndex(buf({ ...list(), format: "x" }), null), /not a solplugs-index/);
  assert.throws(() => checkIndex(buf({ ...list(), packages: [] }), null), /no packages/);
  assert.throws(() => checkIndex(buf(list({ id: "../x" })), null), /bad package id/);
  assert.throws(() => checkIndex(buf({ ...list(), packages: [...list().packages, ...list().packages] }), null), /twice/);
  assert.throws(() => checkIndex(buf(list({ version: "1.0" })), null), /bad version/);
  assert.throws(() => checkIndex(buf(list({ downloads: [] })), null), /no downloads/);
  assert.throws(() => checkIndex(buf(list({}, { sha256: "x" })), null), /SHA-256/);
});

test("an older version than the one already signed is refused", () => {
  assert.throws(() => checkIndex(buf(list()), list({ version: "1.0.2" })), /older than 1\.0\.2/);
});

test("a download outside our public releases is refused", () => {
  for (const url of [
    URL_.replace("https", "http"), URL_.replace("arpeggi5150", "someone"), URL_.replace("Song-Sense-Releases", "Song-Sense"),
    URL_.replace("github.com", "github.com.example.com"), `${URL_}?x=1`, URL_.replace("song-sense-v1.0.1/", "a/../b/"),
  ]) assert.throws(() => checkIndex(buf(list({}, { url })), null), /not a file of one of our public releases/, url);
});

test("each download must be the file GitHub holds", async () => {
  const asset = { name: "Song-Sense-1.0.1-VST3.zip", state: "uploaded", size: 10, digest: `sha256:${SHA}` };
  const rel = (a, r = {}) => async (repo, tag) => { assert.equal(`${repo} ${tag}`, "arpeggi5150/Song-Sense-Releases song-sense-v1.0.1"); return { draft: false, assets: [{ ...asset, ...a }], ...r }; };
  await checkDownloads(list(), rel());
  await assert.rejects(checkDownloads(list(), rel({ digest: `sha256:${"b".repeat(64)}` })), /not the file the list describes/);
  await assert.rejects(checkDownloads(list(), rel({ size: 11 })), /not the file the list describes/);
  await assert.rejects(checkDownloads(list(), rel({ name: "other.zip" })), /is not in/);
  await assert.rejects(checkDownloads(list(), rel({}, { draft: true })), /no public release/);
});
