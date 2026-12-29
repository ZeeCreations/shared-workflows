"use strict";
// Windows never waits for the Mac (Zee, Dec 26 2026): hand-over -> publisher -> registry -> await-registration, on a small GitHub.
const { test } = require("node:test"); const assert = require("node:assert"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const crypto = require("node:crypto");
const { handOver } = require("../scripts/hand-over.js"); const { publishOne, joinPlan, waitedForBoth, newestStaged } = require("../scripts/publisher.js");
const { signer, verify } = require("../scripts/feed-sign.js"); const { build } = require("../scripts/public-registry.js"); const { platformGap, newerOut, registeredIn } = require("../scripts/await-registration.js");
const { waitingJobs, waitingVerdict } = require("../scripts/setup-route.js");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex"); const APP = "Z/App", PUB = "Z/App-Releases"; const SEED = crypto.randomBytes(32).toString("base64");

function hub() {
  const repos = { [APP]: [], [PUB]: [] }, calls = []; let n = 0; const all = () => Object.values(repos).flat();
  const gh = {
    repos, calls, cut: null,
    all: async (u) => { const m = /releases\/(\d+)\/assets$/.exec(u); return { status: 200, items: m ? all().find((r) => r.id === +m[1]).assets.map((a) => ({ ...a })) : repos[/^\/repos\/([^/]+\/[^/]+)/.exec(u)[1]].map((r) => ({ ...r })) }; },
    upload: async (repo, rel, name, buf) => {
      const list = all().find((r) => r.id === rel.id).assets; if (gh.cut === name) { gh.cut = null; list.push({ id: ++n, name, size: 0, state: "starter", digest: null }); throw new Error("connection lost"); }
      if (list.some((a) => a.name === name)) throw new Error(`HTTP 422 already_exists ${name}`);
      calls.push(`UPLOAD ${repo} ${name}`); const a = { id: ++n, name, size: buf.length, state: "uploaded", digest: `sha256:${sha(buf)}`, buf }; list.push(a); return a;
    },
    request: async (method, u, { body, raw } = {}) => {
      if (method !== "GET") calls.push(`${method} ${u}`); const id = +u.split("/").pop();
      if (raw) { const a = all().flatMap((r) => r.assets).find((x) => x.id === id); return a ? { status: 200, buf: a.buf } : { status: 404 }; }
      if (method === "POST") { const r = { id: ++n, assets: [], ...body }; repos[/^\/repos\/([^/]+\/[^/]+)/.exec(u)[1]].push(r); return { status: 201, json: r }; }
      if (method === "PATCH") { const r = all().find((x) => x.id === id); Object.assign(r, body); return { status: 200, json: { html_url: "x" } }; }
      if (method === "DELETE") { for (const k of Object.keys(repos)) { if (!u.includes("/assets/")) repos[k] = repos[k].filter((r) => r.id !== id); else for (const r of repos[k]) r.assets = r.assets.filter((a) => a.id !== id); } return { status: 204 }; }
      throw new Error(`${method} ${u}`);
    },
  };
  return gh;
}
const get = (gh) => async (url) => { const [, tag, name] = /download\/([^/]+)\/(.+)$/.exec(url); const a = gh.repos[PUB].find((r) => !r.draft && r.tag_name === tag)?.assets.find((x) => x.name === decodeURIComponent(name)); return a ? { status: 200, buf: a.buf } : { status: 404, buf: Buffer.alloc(0) }; };
const NAMES = { windows: ["App-1.1.0-win-x64.exe", "update-win.json"], mac: ["App-1.1.0-mac-arm64.dmg", "a-update-mac.json"] };
/** One platform's output folder. "shared" is a file both programs contain, so both stages hold the same blob. */
function pkg(platform, extra = {}, own = platform) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "own-")), files = ["shared", own], w = (n, b) => fs.writeFileSync(path.join(d, n), b);
  for (const f of files) w(`f-${sha(f)}`, f);
  w(NAMES[platform][0], `installer ${own}`);
  w(NAMES[platform][1], JSON.stringify({ app: "app", version: "1.1.0", base: `https://github.com/${PUB}/releases/download/v1.1.0/`, files: files.map((f) => ({ path: f, sha256: sha(f), size: f.length })) }));
  for (const [k, v] of Object.entries(extra)) w(k, v);
  return d;
}
const hand = (gh, platform, o = {}) => handOver({ gh, repo: APP, platform, version: "1.1.0", dir: pkg(platform), sign: [NAMES[platform][1]], log: () => {}, ...o });
async function publish(gh, platform, o = {}) {
  const rel = gh.repos[APP].find((r) => r.tag_name === `v1.1.0-${platform}`), ready = JSON.parse(rel.assets.find((a) => a.name === "stage-ready.json").buf);
  return publishOne(gh, { id: "app", stageRepo: APP, publicRepo: PUB, rel, ready, dry: false, log: () => {}, get: get(gh), signer: signer(SEED), ...o });
}

for (const [first, second] of [["windows", "mac"], ["mac", "windows"]]) test(`${first} goes public alone, ${second} joins the same version, signed, nothing replaced`, async () => {
  const gh = hub(); await hand(gh, first); await publish(gh, first);
  const pub = gh.repos[PUB][0]; assert.strictEqual(pub.draft, false); assert.ok(!pub.assets.some((a) => NAMES[second].includes(a.name)));
  assert.strictEqual(gh.repos[APP].length, 0);
  const before = pub.assets.map((a) => a.id); gh.calls.length = 0;
  await hand(gh, second); const r = await publish(gh, second); assert.strictEqual(r.joined, true);
  assert.deepStrictEqual(pub.assets.slice(0, before.length).map((a) => a.id), before); assert.strictEqual(gh.repos[PUB].length, 1); assert.strictEqual(gh.repos[APP].length, 0);
  assert.ok(!gh.calls.some((c) => c.startsWith("PATCH")), "the release itself is not edited");
  const [inst, feed] = NAMES[second]; assert.deepStrictEqual(gh.calls.filter((c) => c.startsWith(`UPLOAD ${PUB}`)).map((c) => c.split(" ")[2]), [`f-${sha(second)}`, inst, `${feed}.sig`, feed]);
  const at = (n) => pub.assets.find((a) => a.name === n).buf; assert.ok(verify(at(feed), at(`${feed}.sig`).toString(), signer(SEED).publicKey));
});

test("both ready at once: both are published from one run, in either order", () => {
  const it = (p) => ({ rel: { tag_name: `v1.1.0-${p}` }, ready: { public_tag: "v1.1.0" } });
  assert.strictEqual(newestStaged([it("mac"), it("windows")], "v1.0.0").publish.length, 2);
  assert.strictEqual(newestStaged([it("mac")], "v1.1.0").publish.length, 1);
  assert.strictEqual(newestStaged([it("mac")], "v1.2.0").publish.length, 0); // a newer version is out: left out
});

test("other bytes under a public name stop the join before anything is uploaded; without joins a public version is never touched", async () => {
  const gh = hub(); await hand(gh, "windows", { dir: pkg("windows", { "NOTES.txt": "one" }) }); await publish(gh, "windows");
  await hand(gh, "mac", { dir: pkg("mac", { "NOTES.txt": "two" }) }); gh.calls.length = 0;
  await assert.rejects(publish(gh, "mac"), /other bytes for NOTES\.txt\. Nothing was added/); assert.deepStrictEqual(gh.calls, []);
  const note = gh.repos[APP][0].assets.find((a) => a.name === "stage-ready.json"); note.buf = Buffer.from(JSON.stringify({ ...JSON.parse(note.buf), joins: undefined }));
  await assert.rejects(publish(gh, "mac"), /already public but differs/);
});

test("a join that lost its connection is finished by the next run", async () => {
  const gh = hub(); await hand(gh, "windows"); await publish(gh, "windows"); await hand(gh, "mac");
  gh.cut = NAMES.mac[0]; await assert.rejects(publish(gh, "mac"), /connection lost/);
  assert.ok(!gh.repos[PUB][0].assets.some((a) => a.name === NAMES.mac[1]), "no update list before its files");
  await publish(gh, "mac"); assert.ok(gh.repos[PUB][0].assets.every((a) => a.state === "uploaded"));
  assert.deepStrictEqual(joinPlan({ files: [] }, [{ name: "x", state: "uploaded" }]), { copy: [], keep: [], remove: [], clash: [] }); // others' files stay
});

test("the page: Windows first, with the Mac link on the last version that has one; the Mac's link follows after its files", async () => {
  const link = (v, p) => `https://github.com/${PUB}/releases/download/v${v}/App-${v}-${p}`, zip = zipOf("version.json", JSON.stringify({ version: "1.1.0", windows: link("1.1.0", WIN), mac: link("1.1.0", MAC) }), "index.html", "<p>hi</p>");
  const o = { web: "App-1.1.0-web.zip", webLinks: "version.json" }, old = () => ({ id: 9000, tag_name: "v1.0.0", draft: false, assets: [WIN, MAC].map((p, i) => ({ id: 9001 + i, name: `App-1.0.0-${p}`, state: "uploaded", size: 1, digest: `sha256:${sha("x")}` })) });
  const start = () => { const gh = hub(), seen = []; gh.repos[PUB].push(old()); return { gh, seen, web: async ({ files }) => { const l = JSON.parse(files.find((f) => f.path === "version.json").data), r = gh.repos[PUB].find((x) => x.tag_name === "v1.1.0"); seen.push([l.windows, l.mac, r.draft]); return { url: "u" }; } }; };
  const win = (gh) => hand(gh, "windows", { ...o, dir: pkg("windows", { [o.web]: zip }) });
  const a = start(); await win(a.gh); await publish(a.gh, "windows", { web: a.web }); await hand(a.gh, "mac", o); await publish(a.gh, "mac", { web: a.web });
  assert.deepStrictEqual(a.seen, [[link("1.1.0", WIN), link("1.0.0", MAC), true], [link("1.1.0", WIN), link("1.1.0", MAC), false]]);
  // Mac first: it has no page of its own, so the page comes with Windows, and both links lead to this version.
  const b = start(); await hand(b.gh, "mac", o); await publish(b.gh, "mac", { web: b.web }); assert.deepStrictEqual(b.seen, []); await win(b.gh); await publish(b.gh, "windows", { web: b.web });
  assert.deepStrictEqual(b.seen, [[link("1.1.0", WIN), link("1.1.0", MAC), false]]);
});

test("a Mac that waited while a newer version changed a workflow still hands over: GitHub refuses a draft that names that commit", async () => {
  const gh = hub(), { request } = gh; let refuse = (b) => !!b.target_commitish; gh.request = async (m, u, o = {}) => (m === "POST" && refuse(o.body) ? { status: 403, json: { message: "Resource not accessible by integration" } } : request(m, u, o));
  const ready = await hand(gh, "mac", { commit: "c0mm1t" }); assert.equal(ready.platform, "mac"); assert.ok(gh.repos[APP][0].assets.some((a) => a.name === "stage-ready.json"));
  refuse = () => true; gh.repos[APP] = []; await assert.rejects(hand(gh, "mac", { commit: "c0mm1t" }), /HTTP 403 Resource not accessible by integration/);
});
test("hand-over refuses an incomplete build and clears an earlier try", async () => {
  const gh = hub(), no = (o, re) => assert.rejects(hand(gh, "mac", o), re);
  await no({ dir: pkg("windows") }, /no Mac installer/); await no({ sign: ["other.json"] }, /other\.json is not among/); await no({ version: "1.1.1" }, /for version 1\.1\.0, not 1\.1\.1/);
  await no({ dir: pkg("mac", { "App-1.1.0-win-x64.exe": "x" }) }, /belongs to the other platform/); await assert.rejects(hand(gh, "windows", { web: "w.zip" }), /w\.zip is not among/); await no({ platform: "linux" }, /not windows or mac/);
  const d = pkg("mac"); fs.rmSync(path.join(d, `f-${sha("mac")}`)); await no({ dir: d }, /names 1 file\(s\) that are not staged, such as mac/);
  assert.ok(!gh.repos[APP].flatMap((r) => r.assets).some((a) => a.name === "stage-ready.json"), "no note for the publisher");
  await hand(gh, "mac", { dir: pkg("mac", {}, "rebuilt") }); const r = gh.repos[APP].find((x) => x.tag_name === "v1.1.0-mac");
  assert.ok(!r.assets.some((a) => a.name === `f-${sha("mac")}`)); await hand(gh, "mac", { dir: "" }); // files that are in the draft already (a kept build)
});

test("only a stage with both installers counts as waiting", () => {
  const f = (...n) => ({ files: n.map((name) => ({ name })) });
  assert.strictEqual(waitedForBoth(f("A-1.0.0-win-x64.exe", "A-1.0.0-mac-arm64.dmg")), true); assert.strictEqual(waitedForBoth(f("A-1.0.0-win-x64.exe", "A-1.0.0-web.zip")), false); assert.strictEqual(waitedForBoth(f("A-1.0.0-mac.zip")), false);
});

const asset = (v, n) => ({ name: n, size: 1, state: "uploaded", browser_download_url: `https://github.com/${PUB}/releases/download/v${v}/${n}` });
const rel = (v, ...p) => ({ tag_name: `v${v}`, draft: false, prerelease: false, assets: p.map((x) => asset(v, `App-${v}-${x}`)) }); const WIN = "win-x64.exe", MAC = "mac-arm64.dmg";
async function registry(releases, o = {}) {
  const m = { id: "app", name: "App", kind: "electron", version: "1.1.0", genre: "Tools", platforms: ["windows", "macos"], public_repo: PUB, ...o };
  return (await build({ registry: { apps: [{ id: "app", manifest_path: "a", vault_path: "a" }] }, readManifest: () => m, releases: async () => releases, genres: { game: [], app: ["Tools"] } })).doc;
}
test("registry: while the Mac lags, its link and release are the newest that has one; then the record is as always", async () => {
  const a = (await registry([rel("1.1.0", WIN), rel("1.0.0", WIN, MAC), rel("0.9.0", WIN, MAC)])).apps[0];
  assert.strictEqual(a.release.tag_name, "v1.1.0"); assert.match(a.downloads.windows, /v1\.1\.0/); assert.match(a.downloads.macos, /v1\.0\.0\/App-1\.0\.0-mac/);
  assert.strictEqual(a.platform_releases.macos.version, "1.0.0"); assert.strictEqual(a.platform_releases.macos.release.tag_name, "v1.0.0"); assert.strictEqual(a.platform_releases.windows, undefined);
  assert.strictEqual((await registry([rel("1.1.0", WIN, MAC), rel("1.0.0", MAC)])).apps[0].platform_releases, undefined);
  assert.strictEqual((await registry([rel("1.1.0", WIN), rel("1.0.0", WIN, MAC)], { platforms: ["windows"] })).apps[0].platform_releases, undefined); // no Mac program any more
});
test("the Mac's run waits for the Mac's installer, not for the version Windows registered; a newer version ends the wait", async () => {
  const doc = await registry([rel("1.1.0", WIN), rel("1.0.0", WIN, MAC)]); assert.strictEqual(registeredIn(doc, "app", "1.1.0").ok, true);
  assert.strictEqual(platformGap(doc, "app", "1.1.0", "windows"), ""); assert.match(platformGap(doc, "app", "1.1.0", "macos"), /its Mac build has not joined/); assert.strictEqual(platformGap(doc, "app", "1.1.0", ""), "");
  assert.strictEqual(platformGap(await registry([rel("1.1.0", WIN, MAC)]), "app", "1.1.0", "macos"), "");
  assert.strictEqual(newerOut(doc, "app", "1.0.0"), "1.1.0"); assert.strictEqual(newerOut(doc, "app", "1.1.0"), ""); assert.strictEqual(newerOut(doc, "app", "1.2.0"), "");
});
test("setup check: a release job that needs both platforms is named", () => {
  const job = (name, needs, run) => `  ${name}:\n    needs: ${needs}\n    runs-on: x\n    steps:\n      - run: ${run}\n`;
  const text = `on: push\njobs:\n${job("stage", "[gates, windows, mac, reuse]", "node scripts/stage-ready.js")}${job("own", "[plan-windows, plan-mac, mac]", "node stage-ready.js")}${job("report", "[windows, mac]", "echo")}`;
  assert.deepStrictEqual(waitingJobs(text), ["stage"]); assert.deepStrictEqual(waitingJobs(`on: push\njobs:\n${job("publish", "[windows, mac, sign]", "gh release create v1 pkg/*")}`), ["publish"]); assert.match(waitingVerdict([{ name: "r.yml", text }]).why, /stage \(r\.yml\)/); assert.strictEqual(waitingVerdict([]).ok, true);
});

/** The smallest zip web-deploy reads: stored files. */
function zipOf(...parts) {
  const local = [], central = []; let off = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const n = Buffer.from(parts[i]), d = Buffer.from(parts[i + 1]), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    local.push(h, n, d); central.push(c, n); off += 30 + n.length + d.length;
  }
  const e = Buffer.alloc(22), size = central.reduce((s, b) => s + b.length, 0); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(parts.length / 2, 8); e.writeUInt16LE(parts.length / 2, 10); e.writeUInt32LE(size, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...local, ...central, e]);
}
