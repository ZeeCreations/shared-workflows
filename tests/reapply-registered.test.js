// node --test tests/reapply-registered.test.js — the Registrar's Vault push for source-versioned manifests
// (games/**/app-manifest.json), unit and end to end against a local bare "Vault" (git only, no network).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { mergeRegistered, carries } = require("../scripts/reapply-registered.js");

const REC = { version: "1.2.3554", tag: "kami-garden-v1.2.3554", release_page: "p", downloads: { windows: "w" }, at: "2026-12-21" };

test("main's one-line manifest gets our record; its newer version stays; layout stays one line", () => {
  const main = JSON.stringify({ id: "kami-garden", version: "1.2.3556" }) + "\n";
  const ours = JSON.stringify({ id: "kami-garden", version: "1.2.3554", registered: REC }) + "\n";
  const out = mergeRegistered(main, ours);
  assert.strictEqual(out.split("\n").length, 2);
  const o = JSON.parse(out);
  assert.strictEqual(o.version, "1.2.3556");
  assert.deepStrictEqual(o.registered, REC);
  assert.ok(carries(out, ours));
  assert.ok(!carries(main, ours));
});

test("a newer record on main is never moved back; the same release merges both platforms' links", () => {
  const newer = { ...REC, version: "1.2.3555", tag: "kami-garden-v1.2.3555" };
  const main = JSON.stringify({ version: "1.2.3556", registered: newer }) + "\n";
  const ours = JSON.stringify({ version: "1.2.3554", registered: REC }) + "\n";
  assert.strictEqual(mergeRegistered(main, ours), main);
  const mac = JSON.stringify({ version: "1.2.3556", registered: { ...REC, downloads: { mac: "m" } } }) + "\n";
  const o = JSON.parse(mergeRegistered(mac, ours));
  assert.deepStrictEqual(o.registered.downloads, { mac: "m", windows: "w" });
});

test("an indented manifest keeps its indent; a version behind the release moves up", () => {
  const main = JSON.stringify({ version: "1.2.3500" }, null, 2) + "\n";
  const ours = JSON.stringify({ version: "1.2.3554", registered: REC }) + "\n";
  const out = mergeRegistered(main, ours);
  assert.match(out, /^\{\n  "version": "1\.2\.3554"/);
});

// The push step itself, taken from the workflow, run against a local bare Vault where the merge train bumps the
// manifest between our checkout and our push (the Dec 21 2026 case: the record never reached main).
function pushStep() {
  const yml = fs.readFileSync(path.join(__dirname, "../.github/workflows/public-registry.yml"), "utf8");
  const i = yml.indexOf("- name: Push Vault changes");
  const body = yml.slice(yml.indexOf("run: |", i) + "run: |".length, yml.indexOf("\n      - name:", i + 10));
  return body.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
}

test("push step: games/ manifest record reaches Vault main even when the train bumped it meanwhile", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regpush-"));
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
  const mf = "games/ProjectChaos/app-manifest.json";
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "seed");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(path.join(seed, "games/ProjectChaos"), { recursive: true });
  fs.mkdirSync(path.join(seed, "programs/app"), { recursive: true });
  fs.writeFileSync(path.join(seed, mf), JSON.stringify({ id: "kami-garden", version: "1.2.3555" }) + "\n");
  fs.writeFileSync(path.join(seed, "programs/app/app-manifest.json"), JSON.stringify({ id: "app", version: "0.1.0" }) + "\n");
  git(seed, "add", "-A"); git(seed, ...id, "commit", "-q", "-m", "seed"); git(seed, "push", "-q", "origin", "HEAD:main");
  // The Registrar's checkout, then its writes.
  git(dir, "clone", "-q", "--depth", "1", "file://" + path.join(dir, "origin.git"), "vault");
  const vault = path.join(dir, "vault");
  fs.writeFileSync(path.join(vault, mf), JSON.stringify({ id: "kami-garden", version: "1.2.3555", registered: REC }) + "\n");
  fs.writeFileSync(path.join(vault, "programs/app/app-manifest.json"), JSON.stringify({ id: "app", version: "0.2.0" }) + "\n");
  // Meanwhile the merge train bumps the same one-line manifest.
  fs.writeFileSync(path.join(seed, mf), JSON.stringify({ id: "kami-garden", version: "1.2.3556" }) + "\n");
  git(seed, ...id, "commit", "-q", "-am", "Kami Garden 1.2.3556: merge-train release"); git(seed, "push", "-q", "origin", "HEAD:main");
  // Run the step from the workflow (its ../scripts and ../registrar-report.json are next to vault/).
  fs.symlinkSync(path.join(__dirname, "../scripts"), path.join(dir, "scripts"));
  fs.writeFileSync(path.join(dir, "registrar-report.json"), JSON.stringify({ registered: [{ id: "kami-garden", version: "1.2.3554" }] }));
  const script = pushStep().replace(/sleep \$\(\(i \* 3\)\)/, "true");
  execFileSync("bash", ["-e", "-c", script], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git(seed, "pull", "-q", "--ff-only", "origin", "main");
  const got = JSON.parse(fs.readFileSync(path.join(seed, mf), "utf8"));
  assert.strictEqual(got.version, "1.2.3556", "the train's newer version stays");
  assert.deepStrictEqual(got.registered, REC, "our registration record is on main");
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(seed, "programs/app/app-manifest.json"), "utf8")).version, "0.2.0");
  assert.match(git(seed, "log", "-1", "--format=%s"), /^Registrar: kami-garden 1\.2\.3554$/);
});

test("push step: two registrations at the same moment both land in the one-line software registry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "regpair-")), git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(), id = ["-c", "user.name=t", "-c", "user.email=t@t"];
  const reg = "programs/software-registry.json", app = (n, version) => ({ id: n, version }), text = (updated, ...apps) => JSON.stringify({ apps, protocol: "app-library/1.0", updated }) + "\n";
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git"); git(dir, "clone", "-q", "origin.git", "seed"); const seed = path.join(dir, "seed"); fs.mkdirSync(path.join(seed, "programs"));
  fs.writeFileSync(path.join(seed, reg), text("2026-12-30", app("a", "1"), app("b", "1"), app("c", "1"))); git(seed, "add", "-A"); git(seed, ...id, "commit", "-q", "-m", "seed"); git(seed, "push", "-q", "origin", "HEAD:main");
  git(dir, "clone", "-q", "--depth", "1", "file://" + path.join(dir, "origin.git"), "vault"); fs.writeFileSync(path.join(dir, "vault", reg), text("2026-12-31", app("a", "1"), app("b", "2"), app("c", "1"), app("new", "1")));
  fs.writeFileSync(path.join(seed, reg), text("2026-12-31", app("a", "2"), app("b", "1"), app("c", "1"))); git(seed, ...id, "commit", "-q", "-am", "Registrar: a 2"); git(seed, "push", "-q", "origin", "HEAD:main");
  fs.symlinkSync(path.join(__dirname, "../scripts"), path.join(dir, "scripts")); fs.writeFileSync(path.join(dir, "registrar-report.json"), JSON.stringify({ registered: [{ id: "b", version: "2" }] }));
  execFileSync("bash", ["-e", "-c", pushStep().replace(/sleep \$\(\(i \* 3\)\)/, "true")], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git(seed, "pull", "-q", "--ff-only", "origin", "main"); assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(seed, reg), "utf8")).apps, [app("a", "2"), app("b", "2"), app("c", "1"), app("new", "1")]);
});
