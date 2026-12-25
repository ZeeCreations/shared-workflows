// node --test tests/registration-audit.test.js — the Registrar-step check of the registration audit, no network.
const test = require("node:test");
const assert = require("node:assert");
const { hasRegistrarStep, stepVerdict, boardVerdict } = require("../scripts/registration-audit.js");

const AWAIT = "uses: ZeeCreations/shared-workflows/.github/workflows/await-registration.yml@main";
const REG = "uses: ZeeCreations/shared-workflows/.github/workflows/register.yml@main\n uses: ZeeCreations/shared-workflows/.github/workflows/check-registration.yml@main";

test("Registrar step: await-registration, or register AND check-registration; register alone is not proof", () => {
  assert.strictEqual(hasRegistrarStep(AWAIT), "await-registration");
  assert.strictEqual(hasRegistrarStep(REG), "register + check-registration");
  assert.strictEqual(hasRegistrarStep("uses: ZeeCreations/shared-workflows/.github/workflows/register.yml@main"), "");
  assert.strictEqual(hasRegistrarStep("gh release create v1"), "");
});

test("single-app repo: any workflow; shared repo (AI-Vault): only workflows naming the app", () => {
  assert.strictEqual(stepVerdict([{ name: "build.yml", text: "x" }, { name: "release.yml", text: AWAIT }], { id: "web-ai-hub", publicRepo: "ZeeCreations/Web-AI-Hub-Releases", shared: false }).ok, true);
  assert.match(stepVerdict([{ name: "build.yml", text: "x" }], { id: "a", publicRepo: "Z/A", shared: false }).why, /no Registrar step in build.yml/);
  const vault = [
    { name: "kami-garden-release.yml", text: "PUBLIC_REPO: arpeggi5150/Kami-Garden-Releases\n gh release create" },
    { name: "kami-garden-music-editor-release.yml", text: `Kami-Garden-Music-Editor-Releases\n${REG}` },
  ];
  assert.strictEqual(stepVerdict(vault, { id: "kami-garden", publicRepo: "arpeggi5150/Kami-Garden-Releases", shared: true }).ok, false);
  assert.strictEqual(stepVerdict(vault, { id: "kami-garden-music-editor", publicRepo: "ZeeCreations/Kami-Garden-Music-Editor-Releases", shared: true }).ok, true);
  assert.match(stepVerdict(vault, { id: "song-sense", publicRepo: "Z/Song-Sense-Releases", shared: true }).why, /no release workflow names this app/);
});

test("Master Board column: no token or a failed push is a gap; no push yet is wired", () => {
  const on = { url: "https://b", token: "t" };
  assert.strictEqual(boardVerdict(null, { url: "https://b" }).ok, false);
  assert.strictEqual(boardVerdict(null, on).ok, true);
  assert.strictEqual(boardVerdict({ ok: true, version: "1.0.0" }, on).ok, true);
  assert.match(boardVerdict({ ok: false, version: "1.0.0", why: "HTTP 502" }, on).why, /failed: HTTP 502/);
});
