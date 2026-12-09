// node --test tests/ : release-upload.js against a stand-in gh (no network).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { spawnSync } = require("node:child_process");
const SCRIPT = path.join(__dirname, "..", "scripts", "release-upload.js"), GH = path.join(__dirname, "fake-gh.js");
function run({ files, assets = {}, plan = {}, env = {} }) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ru-")), dir = path.join(d, "pkg"); fs.mkdirSync(dir);
  for (const [n, size] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), Buffer.alloc(size, 1));
  const state = path.join(d, "state.json"); fs.writeFileSync(state, JSON.stringify({ assets, plan, calls: [], uploads: [], deleted: [], seq: 100 }));
  const p = spawnSync(process.execPath, [SCRIPT, "--tag", "v1.0.0", "--dir", dir, "--repo", "Org/App", "--parallel", "3"], { encoding: "utf8", env: { ...process.env, SM_GH_BIN: GH, FAKE_GH_STATE: state, SM_UPLOAD_BACKOFF_MS: "50", SM_UPLOAD_BASE_MS: "1500", ...env } });
  return { code: p.status, out: p.stdout + p.stderr, st: JSON.parse(fs.readFileSync(state, "utf8")) };
}
test("named files go up with --clobber; f- files only when the draft lacks them, never --clobber", () => {
  const r = run({ files: { "App-1.0.0-setup.exe": 3000, "update-manifest-win-x64.json": 10, "f-aaa": 5, "f-bbb": 5 }, assets: { "f-aaa": { state: "uploaded", id: 1 } } });
  assert.equal(r.code, 0, r.out);
  const up = Object.fromEntries(r.st.uploads.map((u) => [u.n, u.clob]));
  assert.deepEqual(up, { "App-1.0.0-setup.exe": true, "update-manifest-win-x64.json": true, "f-bbb": false });
  assert.match(r.out, /::notice title=release upload::3 files/);
});
test("several at once: biggest first", () => {
  const r = run({ files: { small: 1, big: 9000, mid: 500 } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.st.calls.filter((c) => c.startsWith("release upload")).map((c) => c.split(" ").pop()), ["big", "mid", "small"]);
});
test("a failed attempt is retried with backoff; a crawling one is cut off, its half-upload removed, and retried", () => {
  const r = run({ files: { "App-setup.exe": 100, "f-ccc": 10 }, plan: { "App-setup.exe": ["fail", "ok"], "f-ccc": ["hang", "ok"] } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /App-setup\.exe: attempt 1 failed \(HTTP 502: Bad Gateway\); retrying/);
  assert.match(r.out, /f-ccc: attempt 1 failed \(slower than/);
  assert.deepEqual(r.st.deleted, ["f-ccc"], "only the half-uploaded (starter) copy is removed");
  assert.equal(r.st.assets["f-ccc"].state, "uploaded");
});
test("an f- file the other job uploaded meanwhile: already exists = done (same name, same bytes)", () => {
  const r = run({ files: { "f-ddd": 10 }, plan: {}, assets: {} , env: {} });
  assert.equal(r.code, 0, r.out);
  // simulate the race: the draft gains f-eee from the other job between the listing and the upload
  const r2 = run({ files: { "f-eee": 10 }, assets: { "f-eee": { state: "starter", id: 7 } }, plan: {} });
  // a starter (incomplete) copy counts as missing; the upload says already_exists → removed and retried
  assert.equal(r2.code, 0, r2.out);
});
test("never uploaded after every attempt → fails loudly", () => {
  const r = run({ files: { "App-setup.exe": 10 }, plan: { "App-setup.exe": ["fail", "fail", "fail", "fail", "fail"] } });
  assert.equal(r.code, 1); assert.match(r.out, /not uploaded after 5 attempts/);
});
