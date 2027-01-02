"use strict";
// Windows released the next version while this version's Mac run still waited (KiD.17 0.8.10 / 0.8.11, Dec 27 2026):
// the wait ends once this version's own Mac build is what the registry links, and not before.
process.env.TELL_COMPUTERS = "0"; // a test never tells a real Software Manager
const { test } = require("node:test");
const assert = require("node:assert");
const { olderGap, platformOfWorkflow, newerOut, main } = require("../scripts/await-registration.js");

const at = (v, f, repo = "Z/App-Releases") => `https://github.com/${repo}/releases/download/v${v}/${f}`;
const exe = (v) => `App-${v}-win-x64.exe`, dmg = (v) => `App-${v}-mac-arm64.dmg`;
const doc = (mac, windows = at("0.8.11", exe("0.8.11"))) => ({ apps: [{ id: "app", public: true, downloads: { windows, macos: mac },
  manifest: { id: "app", version: "0.8.11" }, release: { repo: "Z/App-Releases", tag_name: "v0.8.11", assets: [{ name: exe("0.8.11") }] } }] });
const release = (names, tag_name = "v0.8.10") => ({ tag_name, assets: names.map((name) => ({ name })) });
const BOTH = release([exe("0.8.10"), dmg("0.8.10")]), gap = (d, r, p) => olderGap(d, "app", "0.8.10", "0.8.11", r, p);

test("the Mac build is linked at its version or a newer one: done", () => {
  assert.strictEqual(newerOut(doc(""), "app", "0.8.10"), "0.8.11");
  assert.strictEqual(gap(doc(at("0.8.10", dmg("0.8.10"))), BOTH, "macos"), "");
  assert.strictEqual(gap(doc(at("0.8.11", dmg("0.8.11"))), BOTH, "macos"), "");
  assert.strictEqual(gap(doc(at("0.8.10", dmg("0.8.10"))), BOTH, ""), "", "both platforms pass without a known one");
});
test("still waits: an older link, another file, another repo, no link", () => {
  for (const link of [at("0.8.8", dmg("0.8.8")), at("0.8.10", "Other.dmg"), at("0.8.10", dmg("0.8.10"), "Z/Other"), at("nightly", dmg("0.8.10")), "", undefined])
    for (const p of ["macos", ""]) if (link || p) assert.match(gap(doc(link), BOTH, p), /waiting for 0\.8\.10/, `${link} ${p}`);
});
test("still waits: Windows alone never stands in for a Mac build that isn't in the release", () => {
  const d = doc(at("0.8.11", dmg("0.8.11"))), win = release([exe("0.8.10")]);
  assert.match(gap(d, win, "macos"), /no macos installer yet/); assert.match(gap(d, win, ""), /no macos installer yet/);
  assert.strictEqual(gap(d, win, "windows"), "");
});
test("still waits: this version's release can't be read, is another one, or a draft", () => {
  const d = doc(at("0.8.10", dmg("0.8.10")));
  for (const r of [null, release([dmg("0.8.10")], "v0.8.11"), { ...BOTH, draft: true }]) assert.match(gap(d, r, "macos"), /could not be read/);
});
test("the platform comes from the workflow file, and only when it is clear", () => {
  const ref = (f) => `Z/App/.github/workflows/${f}@refs/heads/main`;
  assert.strictEqual(platformOfWorkflow(ref("build-mac.yml")), "macos"); assert.strictEqual(platformOfWorkflow(ref("build-windows.yml")), "windows");
  for (const f of ["release.yml", "machine-build.yml", "mac-windows.yml"]) assert.strictEqual(platformOfWorkflow(ref(f)), "", f);
  assert.strictEqual(platformOfWorkflow(undefined), "");
});
test("the whole wait: ends at once with the Mac link, runs into its limit without it", async () => {
  const env = { ...process.env }, real = global.fetch, exit = process.exit, said = [], log = console.log;
  Object.assign(process.env, { APP_SLUG: "app", VERSION: "0.8.10", PLATFORM: "", TIMEOUT_MIN: "0", EVERY_S: "1", GITHUB_WORKFLOW_REF: "Z/App/.github/workflows/build-mac.yml@refs/heads/main" });
  const run = async (mac) => {
    global.fetch = async (u) => ({ ok: true, json: async () => String(u).includes("api.github.com") ? (assert.match(String(u), /Z\/App-Releases\/releases\/tags\/v0\.8\.10$/), BOTH) : doc(mac) });
    try { await main(); return "done"; } catch (e) { return e.message; }
  };
  process.exit = (c) => { throw new Error(`exit ${c}`); }; console.log = (x) => said.push(x);
  try {
    assert.strictEqual(await run(at("0.8.10", dmg("0.8.10"))), "done"); assert.match(said.join("\n"), /0\.8\.10: registered and read back/);
    assert.strictEqual(await run(at("0.8.8", dmg("0.8.8"))), "exit 1");
  } finally { console.log = log; process.exit = exit; global.fetch = real; for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]; Object.assign(process.env, env); }
});
