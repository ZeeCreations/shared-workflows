// node --test tests/publisher.test.js — central publisher + gh-api client, no network.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { repoFiles, checkStage, planCopy, publishOne, stageRepoOf, belongs } = require("../scripts/publisher.js");
const { client } = require("../scripts/gh-api.js");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const file = (name, text) => { const buf = Buffer.from(text); return { name, buf, size: buf.length, sha256: sha(buf) }; };
const asset = (f, id, extra = {}) => ({ id, name: f.name, size: f.size, digest: `sha256:${f.sha256}`, state: "uploaded", ...extra });

test("checkStage: every listed file staged with the same size + SHA-256, nothing extra", () => {
  const a = file("App-1.0.0-Setup.exe", "exe"), b = file("manifest-win.json", "{}");
  const ready = { tag: "v1.0.0", files: [a, b].map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  const rel = { tag_name: "v1.0.0" };
  assert.strictEqual(checkStage(ready, rel, [asset(a, 1), asset(b, 2), { name: "stage-ready.json" }]).ok, true);
  assert.match(checkStage(ready, { tag_name: "v1.0.1" }, []).why, /names tag v1.0.0/);
  assert.match(checkStage(ready, rel, [asset(a, 1)]).why, /manifest-win.json is listed but not staged/);
  assert.match(checkStage(ready, rel, [asset(a, 1), asset(b, 2, { state: "starter" })]).why, /does not match/);
  assert.match(checkStage(ready, rel, [asset(a, 1), asset(b, 2), asset(file("x.bin", "x"), 3)]).why, /not listed: x.bin/);
});

test("planCopy: delta (same SHA-256 kept), feeds last, leftovers and half uploads removed", () => {
  const a = file("a.bin", "a"), b = file("b.bin", "b"), m = file("manifest-win.json", "m");
  const ready = { files: [m, a, b].map(({ name, size, sha256 }) => ({ name, size, sha256 })), last: ["manifest-win.json"] };
  const p = planCopy(ready, [asset(a, 1), asset(b, 2, { state: "starter" }), asset(file("old.bin", "o"), 3)]);
  assert.deepStrictEqual(p.copy.map((f) => f.name), ["b.bin", "manifest-win.json"]);
  assert.deepStrictEqual(p.keep, ["a.bin"]);
  assert.deepStrictEqual(p.remove.map((x) => x.name).sort(), ["b.bin", "old.bin"]);
});

/** A tiny in-memory GitHub: repos → releases → assets. */
function fakeGitHub() {
  let next = 100;
  const repos = { "Z/App": [], "Z/App-Releases": [] };
  const blobs = new Map();
  const relOf = (id) => Object.values(repos).flat().find((r) => r.id === id);
  const gh = {
    calls: [],
    async all(url) {
      gh.calls.push(`GET ${url}`);
      let mm = url.match(/^\/repos\/(.+?)\/releases\/(\d+)\/assets/);
      if (mm) return { status: 200, items: relOf(Number(mm[2])).assets.map((a) => ({ ...a })) };
      mm = url.match(/^\/repos\/(.+?)\/releases/);
      return { status: 200, items: repos[mm[1]].map((r) => ({ ...r })) };
    },
    async request(method, url, { body } = {}) {
      gh.calls.push(`${method} ${url}`);
      let mm;
      if (method === "GET" && (mm = url.match(/\/releases\/assets\/(\d+)$/))) return { status: 200, buf: blobs.get(Number(mm[1])) };
      if (method === "POST" && (mm = url.match(/^\/repos\/(.+?)\/releases$/))) { const r = { id: next++, tag_name: body.tag_name, name: body.name, draft: true, assets: [], upload_url: "u{?name}" }; repos[mm[1]].push(r); return { status: 201, json: r }; }
      if (method === "PATCH" && (mm = url.match(/\/releases\/(\d+)$/))) { const r = relOf(Number(mm[1])); r.draft = false; return { status: 200, json: { html_url: `https://x/${r.tag_name}` } }; }
      if (method === "DELETE" && (mm = url.match(/^\/repos\/(.+?)\/releases\/assets\/(\d+)$/))) { for (const r of repos[mm[1]]) r.assets = r.assets.filter((a) => a.id !== Number(mm[2])); return { status: 204 }; }
      if (method === "DELETE" && (mm = url.match(/^\/repos\/(.+?)\/releases\/(\d+)$/))) { repos[mm[1]] = repos[mm[1]].filter((r) => r.id !== Number(mm[2])); return { status: 204 }; }
      throw new Error(`fake: ${method} ${url}`);
    },
    async upload(repo, rel, name, buf) { gh.calls.push(`UPLOAD ${repo} ${name}`); const id = next++; blobs.set(id, buf); relOf(rel.id).assets.push({ id, name, size: buf.length, digest: `sha256:${sha(buf)}`, state: "uploaded" }); },
  };
  const stage = (repo, tag, files) => { const r = { id: next++, tag_name: tag, name: `App ${tag}`, draft: true, assets: [], upload_url: "u{?name}" }; for (const f of files) { const id = next++; blobs.set(id, f.buf); r.assets.push({ id, name: f.name, size: f.size, digest: `sha256:${f.sha256}`, state: "uploaded" }); } repos[repo].push(r); return r; };
  const publicGet = async (url) => { const name = decodeURIComponent(url.split("/").pop()); const r = repos["Z/App-Releases"].find((x) => !x.draft && url.includes(`/download/${x.tag_name}/`)); const a = r && r.assets.find((x) => x.name === name); return a ? { status: 200, buf: blobs.get(a.id) } : { status: 404, buf: Buffer.alloc(0) }; };
  return { gh, repos, stage, publicGet };
}

test("publishOne: copies the stage to a new public draft (feed last), publishes, fresh-checks, removes the stage", async () => {
  const { gh, repos, stage, publicGet } = fakeGitHub();
  const files = [file("App-1.0.0-Setup.exe", "installer"), file("aa.bin", "feed file"), file("manifest-win.json", "{\"v\":1}")];
  const ready = { tag: "v1.0.0", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })), last: ["manifest-win.json"] };
  const rel = stage("Z/App", "v1.0.0", files);
  const lines = [];
  const r = await publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: (s) => lines.push(s), get: publicGet });
  assert.strictEqual(r.files, 3);
  const pub = repos["Z/App-Releases"][0];
  assert.strictEqual(pub.draft, false);
  assert.deepStrictEqual(pub.assets.map((a) => a.name), ["App-1.0.0-Setup.exe", "aa.bin", "manifest-win.json"], "feed manifest uploaded last");
  assert.strictEqual(repos["Z/App"].length, 0, "stage removed after the fresh check");
  assert.ok(lines.some((l) => /fresh download check OK for all 3 files/.test(l)));
});

test("planCopy: a rebuilt stage of the same tag replaces draft files whose bytes changed (no HTTP 422 on the name)", () => {
  const oldExe = file("App-1.0.0-Setup.exe", "old build"), newExe = file("App-1.0.0-Setup.exe", "new build"), same = file("f-x", "same");
  const ready = { files: [newExe, same].map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  const p = planCopy(ready, [asset(oldExe, 1), asset(same, 2)]);
  assert.deepStrictEqual(p.copy.map((f) => f.name), ["App-1.0.0-Setup.exe"]);
  assert.deepStrictEqual(p.keep, ["f-x"]);
  assert.deepStrictEqual(p.remove.map((a) => a.id), [1], "the old build's file is removed before the new one goes up");
});

test("publishOne: a re-run keeps files already there (delta) and replaces a half upload", async () => {
  const { gh, repos, stage, publicGet } = fakeGitHub();
  const files = [file("a.bin", "A"), file("b.bin", "B")];
  const ready = { tag: "v2.0.0", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  const rel = stage("Z/App", "v2.0.0", files);
  const pubDraft = stage("Z/App-Releases", "v2.0.0", [files[0]]);
  pubDraft.assets.push({ id: 999, name: "b.bin", size: 1, digest: null, state: "starter" });
  await publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, get: publicGet });
  assert.deepStrictEqual(gh.calls.filter((c) => c.startsWith("UPLOAD")), ["UPLOAD Z/App-Releases b.bin"]);
  assert.ok(gh.calls.includes("DELETE /repos/Z/App-Releases/releases/assets/999"));
});

test("publishOne: never touches a release that is already public with other files", async () => {
  const { gh, stage, publicGet } = fakeGitHub();
  const files = [file("a.bin", "A")];
  const rel = stage("Z/App", "v3.0.0", files);
  const pub = stage("Z/App-Releases", "v3.0.0", [file("a.bin", "different")]); pub.draft = false;
  await assert.rejects(publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready: { tag: "v3.0.0", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) }, dry: false, log: () => {}, get: publicGet }), /already public but differs/);
});

test("publishOne: a stale stage of a tag already public elsewhere is skipped, nothing touched (Batcave v0.5.1, Dec 17)", async () => {
  const { gh, repos, stage, publicGet } = fakeGitHub();
  const files = [file("a.dmg", "A")];
  const rel = stage("Z/App", "v0.5.1", files);
  rel.assets[0].digest = "sha256:" + "0".repeat(64); // the stage no longer matches stage-ready.json
  const pub = stage("Z/App-Releases", "v0.5.1", files); pub.draft = false;
  const lines = [];
  const r = await publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready: { tag: "v0.5.1", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) }, dry: false, log: (s) => lines.push(s), get: publicGet });
  assert.match(r.skipped, /already public/);
  assert.ok(lines.some((l) => /::warning::.*already public. Skipped, nothing touched/.test(l)));
  assert.deepStrictEqual(gh.calls.filter((c) => !/^GET /.test(c)), [], "no upload, delete or publish");
  assert.strictEqual(repos["Z/App"].length, 1, "stage left as is");
});

test("publishOne: a stage that does not match and is not public yet still fails", async () => {
  const { gh, stage, publicGet } = fakeGitHub();
  const files = [file("a.dmg", "A")];
  const rel = stage("Z/App", "v0.6.0", files);
  rel.assets[0].digest = "sha256:" + "0".repeat(64);
  await assert.rejects(publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready: { tag: "v0.6.0", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) }, dry: false, log: () => {}, get: publicGet }), /is not ready/);
});

test("shared stage repo (AI-Vault editors): stage_repo wins, drafts are matched by app, public_tag is the public tag", async () => {
  assert.strictEqual(stageRepoOf({ stage_repo: "arpeggi5150/AI-Vault", private_repo: "Z/Own" }), "arpeggi5150/AI-Vault");
  assert.strictEqual(stageRepoOf({ private_repo: "Z/Own" }), "Z/Own");
  assert.strictEqual(stageRepoOf({}), "");
  assert.strictEqual(belongs({ app: "cam" }, "cam", true), true);
  assert.strictEqual(belongs({ app: "menu" }, "cam", true), false, "another app's draft is never published as this app");
  assert.strictEqual(belongs({}, "cam", true), false, "a shared stage repo needs the app named");
  assert.strictEqual(belongs({}, "cam", false), true, "an app's own repo works as before");
  const { gh, repos, stage, publicGet } = fakeGitHub();
  const files = [file("Cam-0.1.0.zip", "zip"), file("SHA256SUMS.txt", "sums")];
  const ready = { app: "cam", tag: "cam-v0.1.0", public_tag: "v0.1.0", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  const rel = stage("Z/App", "cam-v0.1.0", files);
  assert.strictEqual(checkStage(ready, rel, rel.assets).ok, true);
  assert.match(checkStage({ ...ready, public_tag: "latest" }, rel, rel.assets).why, /public_tag latest/);
  assert.strictEqual(checkStage({ ...ready, public_tag: "cam-v0.1.0" }, rel, rel.assets).ok, true);
  const r = await publishOne(gh, { id: "cam", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, get: publicGet, stageGh: gh });
  assert.strictEqual(repos["Z/App-Releases"][0].tag_name, "v0.1.0");
  assert.strictEqual(r.release, "https://github.com/Z/App-Releases/releases/tag/v0.1.0");
  assert.strictEqual(repos["Z/App"].length, 0, "stage removed");
});

// ---- gh-api client ----
const res = (status, body, h = {}) => ({ status, ok: status < 300, headers: new Map(Object.entries(h)), text: async () => (typeof body === "string" ? body : JSON.stringify(body)), arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });

test("gh-api: waits for a near rate-limit reset, then succeeds; the rate line says what is left", async () => {
  let n = 0; const waits = [];
  const now = 1_000_000_000_000;
  const fetchFn = async () => (++n === 1
    ? res(403, { message: "API rate limit exceeded for user ID 1." }, { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 30), "x-ratelimit-used": "5000" })
    : res(200, [], { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4999", "x-ratelimit-reset": String(now / 1000 + 3600), "x-ratelimit-used": "1" }));
  const gh = client("t", { fetch: fetchFn, sleep: async (ms) => waits.push(ms), now: () => now, log: () => {} });
  const r = await gh.request("GET", "/x");
  assert.strictEqual(r.status, 200);
  assert.strictEqual(waits.length, 1); assert.ok(waits[0] >= 30000 && waits[0] <= 32000);
  assert.match(gh.rateLine(), /4999 of 5000 left, resets .*Z; 2 calls this run, 1 waits/);
});

test("gh-api: a far reset fails at once with the reset time in plain words (never a bare 403)", async () => {
  const now = 1_000_000_000_000;
  const fetchFn = async () => res(403, { message: "API rate limit exceeded" }, { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 3000) });
  const gh = client("t", { fetch: fetchFn, sleep: async () => {}, now: () => now, log: () => {}, rateWaitMaxS: 900 });
  await assert.rejects(gh.request("GET", "/x"), /rate limit for this token: 0 of 5000 calls left, resets 2001-09-09T02:36:40Z/);
});

test("gh-api: network errors and 5xx are retried with backoff; a plain 403 (no permission) is returned, not retried", async () => {
  let n = 0;
  const fetchFn = async () => { n++; if (n === 1) throw new Error("socket hang up"); if (n === 2) return res(502, "bad gateway"); return res(200, { ok: 1 }); };
  const gh = client("t", { fetch: fetchFn, sleep: async () => {}, log: () => {} });
  assert.strictEqual((await gh.request("GET", "/x")).json.ok, 1);
  assert.strictEqual(n, 3);
  const gh2 = client("t", { fetch: async () => res(403, { message: "Resource not accessible by integration" }), sleep: async () => {}, log: () => {} });
  assert.strictEqual((await gh2.request("GET", "/x")).status, 403);
});

test("gh-api upload: a cut-off try frees the name (starter) and retries; SHA-256 checked", async () => {
  const buf = Buffer.from("installer bytes");
  let tries = 0; const deleted = [];
  const post = async () => (++tries === 1 ? { status: 0, text: "not done in 120 s (crawling)" } : { status: 201, json: { id: 7, digest: `sha256:${sha(buf)}` } });
  const fetchFn = async (url, o) => { if (o.method === "DELETE") { deleted.push(url); return res(204, ""); } return res(200, [{ id: 5, name: "a.exe", state: "starter" }]); };
  const gh = client("t", { fetch: fetchFn, sleep: async () => {}, log: () => {} });
  const out = await gh.upload("Z/R", { id: 1, upload_url: "https://uploads.github.com/repos/Z/R/releases/1/assets{?name,label}" }, "a.exe", buf, "application/octet-stream", { post });
  assert.strictEqual(out.id, 7); assert.strictEqual(tries, 2);
  assert.deepStrictEqual(deleted, ["https://api.github.com/repos/Z/R/releases/assets/5"]);
});

test("app-check: needs every app's public + private repo from the manifests", () => {
  const { neededRepos } = require("../scripts/app-check.js");
  const man = { "a.json": { public_repo: "ZeeCreations/A-Releases", private_repo: "ZeeCreations/A" }, "b.json": { version: "1" } };
  const need = neededRepos({ apps: [{ id: "a", manifest_path: "a.json" }, { id: "b", manifest_path: "b.json" }, { id: "c", manifest_path: "missing.json" }] }, (p) => { if (!man[p]) throw new Error("no"); return man[p]; });
  assert.deepStrictEqual([...need.keys()], ["zeecreations/a-releases", "zeecreations/a"]);
});

test("a public repo still on arpeggi5150 is written with the personal installation, never the org's", () => {
  const { publicClient } = require("../scripts/publisher");
  assert.equal(publicClient("ZeeCreations/SolPlugs-Releases", "org", "personal"), "org");
  assert.equal(publicClient("arpeggi5150/Money-Grows-Releases", "org", "personal"), "personal");
  assert.equal(publicClient("arpeggi5150/Money-Grows-Releases", "org", null), null);
});

test("public_tag: v<version> or <this app's id>-v<version>, nothing else", () => {
  const a = file("a.zip", "a"), rel = { tag_name: "utility-suite-public-v0.1.2" };
  const check = (public_tag, app = "utility-suite") => checkStage({ app, tag: rel.tag_name, public_tag, files: [{ name: a.name, size: a.size, sha256: a.sha256 }] }, rel, [asset(a, 1)]).ok;
  assert.strictEqual(check("v0.1.2"), true);
  assert.strictEqual(check("utility-suite-v0.1.2"), true);
  assert.strictEqual(check("money-grows-v0.1.2"), false);
  assert.strictEqual(check("utility-suite-v0.1"), false);
  assert.strictEqual(check("utility-suite-v0.1.2", undefined), true);
  assert.strictEqual(check("utility-suite-v0.1.2", ""), false);
});

test("repo_files: only small top-level text files, never anything GitHub runs", () => {
  assert.deepStrictEqual(repoFiles({}), []);
  assert.strictEqual(repoFiles({ repo_files: [{ path: "latest.txt", text: "1.2.3\n" }, { path: "README.md", text: "Hi" }] }).length, 2);
  for (const path of [".github/workflows/x.yml", "../a.md", "docs/a.md", "run.sh", ".md", 5]) assert.throws(() => repoFiles({ repo_files: [{ path, text: "x" }] }), /not a top-level/);
  assert.throws(() => repoFiles({ repo_files: [{ path: "a.txt", text: "" }] }), /no text/);
  assert.throws(() => repoFiles({ repo_files: "latest.txt" }), /not a list/);
});

test("publishOne: repo_files are written first (unchanged ones stay), and the release points at that commit", async () => {
  const { gh, stage, publicGet } = fakeGitHub();
  const files = [file("a.zip", "A")];
  const ready = { tag: "v1.2.3", files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })), repo_files: [{ path: "README.md", text: "Same" }, { path: "latest.txt", text: "1.2.3\n" }] };
  const inner = gh.request, seen = [];
  gh.request = async (method, url, o = {}) => {
    if (/\/contents\//.test(url)) {
      seen.push(`${method} ${url.split("/").pop()}`);
      if (method === "GET") return url.endsWith("README.md") ? { status: 200, json: { sha: "r1", content: `${Buffer.from("Same").toString("base64")}\n` } } : { status: 200, json: { sha: "l1", content: "eA==" } };
      assert.strictEqual(o.body.sha, "l1"); assert.strictEqual(Buffer.from(o.body.content, "base64").toString(), "1.2.3\n");
      return { status: 200, json: { commit: { sha: "c0mm1t" } }, text: "" };
    }
    if (method === "PATCH") { seen.push("PATCH"); assert.strictEqual(o.body.target_commitish, "c0mm1t"); }
    return inner(method, url, o);
  };
  await publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel: stage("Z/App", "v1.2.3", files), ready, dry: false, log: () => {}, get: publicGet });
  assert.deepStrictEqual(seen, ["GET README.md", "GET latest.txt", "PUT latest.txt", "PATCH"]);
});

test("a test version is published as a pre-release, never as Latest; tag and prerelease must agree", async () => {
  const { gh, stage, publicGet } = fakeGitHub();
  const files = [file("a.zip", "A")], tag = "command-center-public-v0.3.6-test.165";
  const ready = { app: "command-center", tag, public_tag: "command-center-v0.3.6-test.165", prerelease: true, files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  const rel = stage("Z/App", tag, files), inner = gh.request, sent = [];
  gh.request = async (method, url, o = {}) => { if (method === "PATCH") sent.push(o.body); return inner(method, url, o); };
  await publishOne(gh, { id: "command-center", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, get: publicGet });
  assert.deepStrictEqual(sent, [{ draft: false, prerelease: true, make_latest: "false" }]);
  const ok = (over) => checkStage({ ...ready, ...over }, rel, files.map((f, i) => asset(f, i + 1))).ok;
  assert.strictEqual(ok({}), true);
  assert.strictEqual(ok({ prerelease: undefined }), false);
  assert.strictEqual(ok({ public_tag: "command-center-v0.3.6" }), false);
});
