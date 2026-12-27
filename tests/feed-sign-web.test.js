// node --test tests/feed-sign-web.test.js — central feed signing + Firebase web deploy, no network.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { signer, verify, checkFeed, earlierTags } = require("../scripts/feed-sign.js");
const { readZip, hostingConfig, target, deploy } = require("../scripts/web-deploy.js");
const { publishOne, signOnly, signedPrivate, belongs } = require("../scripts/publisher.js");

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const file = (name, data) => { const buf = Buffer.isBuffer(data) ? data : Buffer.from(data); return { name, buf, size: buf.length, sha256: sha(buf) }; };
const meta = ({ name, size, sha256 }) => ({ name, size, sha256 });
const SEED = crypto.randomBytes(32).toString("base64");

/** A feed with its blobs for app "app" at v1.0.0 in Z/App-Releases. */
function feedRelease(over = {}) {
  const a = file(`f-${sha("A")}`, "A"), b = file(`f-${sha("BB")}`, "BB");
  const feed = { app: "app", version: "1.0.0", platform: "win-x64", base: "https://github.com/Z/App-Releases/releases/download/v1.0.0/", files: [{ path: "App.exe", sha256: sha("A"), size: 1 }, { path: "resources/app.asar", sha256: sha("BB"), size: 2 }], ...over };
  return { blobs: [a, b], feed: file("app-feed-win-x64.json", JSON.stringify(feed)) };
}

test("signer: the publisher's signature verifies with its public key; a wrong seed is refused", () => {
  const s = signer(SEED);
  assert.strictEqual(Buffer.from(s.publicKey, "base64").length, 32);
  const sig = s.sign(Buffer.from("feed"));
  assert.ok(verify(Buffer.from("feed"), sig, s.publicKey));
  assert.ok(!verify(Buffer.from("feeD"), sig, s.publicKey));
  assert.strictEqual(s.sign(Buffer.from("feed")), sig, "Ed25519 is deterministic: a re-run makes the same .sig");
  assert.throws(() => signer("short"), /32-byte seed/);
  assert.throws(() => signer(""), /32-byte seed/);
});

test("checkFeed: only this app, this version, this public folder, and blobs staged in this release", () => {
  const ctx = (r) => ({ id: "app", tag: "v1.0.0", publicRepo: "Z/App-Releases", files: [...r.blobs, r.feed].map(meta) });
  const ok = feedRelease();
  assert.strictEqual(checkFeed(ok.feed.buf, ctx(ok)).version, "1.0.0");
  const bad = (over, re) => { const r = feedRelease(over); assert.throws(() => checkFeed(r.feed.buf, ctx(r)), re); };
  bad({ app: "other" }, /names app other/);
  bad({ version: "0.9.0" }, /not this release/);
  bad({ base: "https://evil.example/" }, /base/);
  bad({ files: [{ path: "../x.exe", sha256: sha("A"), size: 1 }] }, /unsafe path/);
  bad({ files: [{ path: "C:\\x.exe", sha256: sha("A"), size: 1 }] }, /unsafe path/);
  bad({ files: [{ path: "x.exe", sha256: sha("not staged"), size: 10 }] }, /is not staged/);
  bad({ files: [{ path: "x.exe", sha256: sha("A"), size: 99 }] }, /size 99/);
  bad({ files: [] }, /no files/);
  const link = feedRelease({ files: [{ path: "Frameworks/Current", link: "A" }, { path: "App.exe", sha256: sha("A"), size: 1 }] });
  assert.doesNotThrow(() => checkFeed(link.feed.buf, ctx(link)));
});

test("checkFeed: a file may stay in an earlier public release of the same repo, if GitHub reports it there with this SHA-256 and size", () => {
  const at = (repo, tag, x) => `https://github.com/${repo}/releases/download/${tag}/f-${sha(x)}`; const old = { name: `f-${sha("OLD")}`, size: 3, digest: `sha256:${sha("OLD")}`, state: "uploaded" };
  const go = (entry, earlier = new Map([["v0.9.0", [old]]])) => { const r = feedRelease({ files: [{ path: "App.exe", sha256: sha("A"), size: 1, url: at("Z/App-Releases", "v1.0.0", "A") }, { path: "lib.dll", sha256: sha("OLD"), size: 3, ...entry }] }); const c = { id: "app", tag: "v1.0.0", publicRepo: "Z/App-Releases", files: [...r.blobs, r.feed].map(meta), earlier }; assert.deepStrictEqual(earlierTags(r.feed.buf, c), entry.url === at("Z/App-Releases", "v0.9.0", "OLD") ? ["v0.9.0"] : []); return () => checkFeed(r.feed.buf, c); };
  const url = at("Z/App-Releases", "v0.9.0", "OLD"); assert.doesNotThrow(go({ url })); assert.throws(go({ url }, new Map()), /not in the public release v0\.9\.0/); assert.throws(go({ url, size: 4 }), /not in the public release/); assert.throws(go({ url }, new Map([["v0.9.0", [{ ...old, digest: `sha256:${sha("X")}` }]]])), /not in the public release/);
  for (const bad of [at("Z/Other", "v0.9.0", "OLD"), at("Z/App-Releases", "v0.9.0", "A"), "https://evil.example/f", "http://github.com/x"]) assert.throws(go({ url: bad }), /not a blob of/); assert.throws(go({}), /is not staged/);
  assert.doesNotThrow(go({ sha256: sha(""), size: 0, url: "data:application/octet-stream;base64," })); assert.throws(go({ sha256: sha(""), size: 5 }), /is not staged/);
});

test("checkFeed: two apps in one public repo tag <own id>-v<version>; another app's tag is refused", () => {
  const at = (tag) => { const r = feedRelease({ base: `https://github.com/Z/App-Releases/releases/download/${tag}/` }); return () => checkFeed(r.feed.buf, { id: "app", tag, publicRepo: "Z/App-Releases", files: [...r.blobs, r.feed].map(meta) }); };
  assert.doesNotThrow(at("app-v1.0.0"));
  assert.throws(at("other-v1.0.0"), /not this release/);
  assert.throws(at("app-v1.0.1"), /not this release/);
  assert.throws(at("app-1.0.0"), /not this release/);
});

test("checkFeed: after a repo moved to ZeeCreations, a feed may still name its old arpeggi5150 address (older programs only take that)", () => {
  const go = (publicRepo, owner, name = "App-Releases") => { const r = feedRelease({ base: `https://github.com/${owner}/${name}/releases/download/v1.0.0/` }); return () => checkFeed(r.feed.buf, { id: "app", tag: "v1.0.0", publicRepo, files: [...r.blobs, r.feed].map(meta) }); };
  assert.doesNotThrow(go("ZeeCreations/App-Releases", "arpeggi5150"));
  assert.doesNotThrow(go("ZeeCreations/App-Releases", "ZeeCreations"));
  assert.throws(go("ZeeCreations/App-Releases", "arpeggi5150", "Other-Releases"), /base/);
  assert.throws(go("ZeeCreations/App-Releases", "someone"), /base/);
  assert.throws(go("Z/App-Releases", "arpeggi5150"), /base/);
});

/** In-memory GitHub, same shape as tests/publisher.test.js. */
function fakeGitHub() {
  let next = 100;
  const repos = { "Z/App": [], "Z/App-Releases": [] };
  const blobs = new Map();
  const relOf = (id) => Object.values(repos).flat().find((r) => r.id === id);
  const gh = {
    calls: [],
    async all(url) {
      let mm = url.match(/^\/repos\/(.+?)\/releases\/(\d+)\/assets/);
      if (mm) return { status: 200, items: relOf(Number(mm[2])).assets.map((a) => ({ ...a })) };
      mm = url.match(/^\/repos\/(.+?)\/releases/);
      return { status: 200, items: repos[mm[1]].map((r) => ({ ...r })) };
    },
    async request(method, url, { body } = {}) {
      gh.calls.push(`${method} ${url}`);
      let mm;
      if (method === "GET" && (mm = url.match(/\/releases\/assets\/(\d+)$/))) return { status: 200, buf: blobs.get(Number(mm[1])) };
      if (method === "POST" && (mm = url.match(/^\/repos\/(.+?)\/releases$/))) { const r = { id: next++, tag_name: body.tag_name, draft: true, assets: [], upload_url: "u{?name}" }; repos[mm[1]].push(r); return { status: 201, json: r }; }
      if (method === "PATCH" && (mm = url.match(/\/releases\/(\d+)$/))) { relOf(Number(mm[1])).draft = false; return { status: 200, json: { html_url: "https://x" } }; }
      if (method === "DELETE" && (mm = url.match(/^\/repos\/(.+?)\/releases\/assets\/(\d+)$/))) { for (const r of repos[mm[1]]) r.assets = r.assets.filter((a) => a.id !== Number(mm[2])); return { status: 204 }; }
      if (method === "DELETE" && (mm = url.match(/^\/repos\/(.+?)\/releases\/(\d+)$/))) { repos[mm[1]] = repos[mm[1]].filter((r) => r.id !== Number(mm[2])); return { status: 204 }; }
      throw new Error(`fake: ${method} ${url}`);
    },
    async upload(repo, rel, name, buf) { gh.calls.push(`UPLOAD ${name}`); const id = next++; blobs.set(id, buf); relOf(rel.id).assets.push({ id, name, size: buf.length, digest: `sha256:${sha(buf)}`, state: "uploaded" }); },
  };
  const stage = (repo, tag, files) => { const r = { id: next++, tag_name: tag, draft: true, assets: [], upload_url: "u{?name}" }; for (const f of files) { const id = next++; blobs.set(id, f.buf); r.assets.push({ id, name: f.name, size: f.size, digest: `sha256:${f.sha256}`, state: "uploaded" }); } repos[repo].push(r); return r; };
  const publicGet = async (url) => { const name = decodeURIComponent(url.split("/").pop()); const r = repos["Z/App-Releases"].find((x) => !x.draft); const a = r && r.assets.find((x) => x.name === name); return a ? { status: 200, buf: blobs.get(a.id) } : { status: 404, buf: Buffer.alloc(0) }; };
  return { gh, repos, stage, publicGet, blobs };
}

test("publishOne + sign: the feed is signed centrally, its .sig goes up right before it, both fresh-checked", async () => {
  const { gh, repos, stage, publicGet, blobs } = fakeGitHub();
  const { blobs: bl, feed } = feedRelease();
  const inst = file("App-1.0.0-Setup.exe", "installer");
  const files = [inst, ...bl, feed];
  const ready = { tag: "v1.0.0", files: files.map(meta), last: [feed.name], sign: [feed.name] };
  const rel = stage("Z/App", "v1.0.0", files);
  const s = signer(SEED), lines = [];
  const r = await publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: (x) => lines.push(x), get: publicGet, signer: s });
  const ups = gh.calls.filter((c) => c.startsWith("UPLOAD")).map((c) => c.slice(7));
  assert.deepStrictEqual(ups.slice(-2), [`${feed.name}.sig`, feed.name], "signature public before the feed");
  const pub = repos["Z/App-Releases"][0];
  const sigAsset = pub.assets.find((a) => a.name === `${feed.name}.sig`);
  assert.ok(verify(feed.buf, blobs.get(sigAsset.id).toString(), s.publicKey), "the published .sig verifies over the feed's exact bytes");
  assert.strictEqual(r.files, 5); assert.deepStrictEqual(r.signed, [feed.name]);
  assert.ok(lines.some((l) => l.includes(s.publicKey)), "public key in the log");
});

test("publishOne: check_only files prove the feed and are never published", async () => {
  const { gh, repos, stage, publicGet } = fakeGitHub();
  const { blobs: bl, feed } = feedRelease(), zip = file("App-1.0.0.zip", "zip");
  const files = [zip, ...bl, feed];
  const ready = { tag: "v1.0.0", files: files.map((f) => ({ ...meta(f), ...(bl.includes(f) ? { check_only: true } : {}) })), last: [feed.name], sign: [feed.name] };
  const go = (over = {}) => publishOne(gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel: stage("Z/App", "v1.0.0", files), ready: { ...ready, ...over }, dry: false, log: () => {}, get: publicGet, signer: signer(SEED) });
  assert.strictEqual((await go()).files, 3);
  assert.deepStrictEqual(repos["Z/App-Releases"][0].assets.map((a) => a.name), [zip.name, `${feed.name}.sig`, feed.name]);
  assert.strictEqual((await go()).files, 2, "staged again: the public files are the same, nothing is touched");
  await assert.rejects(go({ files: files.map((f) => ({ ...meta(f), check_only: true })) }), /only check_only/);
});

test("publishOne + sign: no key → nothing published; a staged .sig or a bad feed is refused", async () => {
  const { blobs: bl, feed } = feedRelease();
  const files = [...bl, feed];
  let f = fakeGitHub(); let rel = f.stage("Z/App", "v1.0.0", files);
  await assert.rejects(publishOne(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready: { tag: "v1.0.0", files: files.map(meta), sign: [feed.name] }, dry: false, log: () => {}, get: f.publicGet }), /UPDATE_SIGNING_KEY/);
  assert.ok(!f.gh.calls.some((c) => c.startsWith("UPLOAD") || c.startsWith("PATCH")));
  const fake = file(`${feed.name}.sig`, "forged");
  f = fakeGitHub(); rel = f.stage("Z/App", "v1.0.0", [...files, fake]);
  await assert.rejects(publishOne(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready: { tag: "v1.0.0", files: [...files, fake].map(meta), sign: [feed.name] }, dry: false, log: () => {}, get: f.publicGet, signer: signer(SEED) }), /only the publisher makes signatures/);
  const other = feedRelease({ app: "someone-else" });
  f = fakeGitHub(); rel = f.stage("Z/App", "v1.0.0", [...other.blobs, other.feed]);
  await assert.rejects(publishOne(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready: { tag: "v1.0.0", files: [...other.blobs, other.feed].map(meta), sign: [other.feed.name] }, dry: false, log: () => {}, get: f.publicGet, signer: signer(SEED) }), /names app someone-else/);
  assert.ok(!f.gh.calls.some((c) => c.startsWith("PATCH")), "never published");
});

test("sign_only: the signature goes back onto the stage, nothing is published, and a second run changes nothing", async () => {
  const { blobs: bl, feed } = feedRelease();
  const files = [...bl, feed], ready = { tag: "v1.0.0", files: files.map(meta), last: [feed.name], sign: [feed.name], sign_only: true };
  const f = fakeGitHub(), rel = f.stage("Z/App", "v1.0.0", files), s = signer(SEED);
  const go = (more = {}) => signOnly(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, signer: s, ...more });
  await assert.rejects(go({ signer: null }), /UPDATE_SIGNING_KEY/);
  await go(); await go();
  assert.deepStrictEqual(f.gh.calls.filter((c) => /^(UPLOAD|PATCH|POST|DELETE)/.test(c)), [`UPLOAD ${feed.name}.sig`]);
  const sig = f.repos["Z/App"][0].assets.find((a) => a.name === `${feed.name}.sig`);
  assert.ok(verify(feed.buf, f.blobs.get(sig.id).toString(), s.publicKey));
  assert.strictEqual(f.repos["Z/App-Releases"].length, 0);
  sig.digest = "sha256:" + "0".repeat(64); await go(); // a signature of another stage is replaced
  assert.strictEqual(f.repos["Z/App"][0].assets.filter((a) => a.name === `${feed.name}.sig`).length, 1);
  await assert.rejects(go({ id: "other" }), /names app app/);
});

test("data/signed-private.json: a private delivery is signed on its own stage, and the app that shares the repo is not touched", async () => {
  for (const p of signedPrivate()) assert.ok(p.id !== p.with);
  assert.throws(() => signedPrivate([{ id: "x y", stage_repo: "Z/App" }]), /needs an id/);
  const [bl] = [file("f-" + sha("seed"), "seed")], tag = "seed-v1.0.0";
  const feed = file("seed-list.json", JSON.stringify({ app: "seed", version: "1.0.0", base: `https://github.com/Z/App/releases/download/${tag}/`, files: [{ path: "seed.tgz", sha256: sha("seed"), size: 4 }] }));
  const files = [bl, feed], ready = { app: "seed", tag, files: files.map(meta), sign: [feed.name], sign_only: true };
  assert.ok(belongs(ready, "seed", true) && !belongs(ready, "app", false) && !belongs({ tag: "v1" }, "seed", true));
  const f = fakeGitHub(), rel = f.stage("Z/App", tag, files);
  await signOnly(f.gh, { id: "seed", stageRepo: "Z/App", publicRepo: "Z/App", rel, ready, dry: false, log: () => {}, signer: signer(SEED) });
  assert.deepStrictEqual(f.gh.calls.filter((c) => /^(UPLOAD|PATCH|POST|DELETE)/.test(c)), [`UPLOAD ${feed.name}.sig`]);
});

/** Minimal zip writer: entry 0 stored, the rest deflated, "\" separators like PowerShell Compress-Archive. */
function makeZip(entries) {
  const parts = [], central = []; let off = 0;
  entries.forEach(([name, text], i) => {
    const data = Buffer.from(text), comp = i === 0 ? data : zlib.deflateRawSync(data), n = Buffer.from(name.replace(/\//g, "\\"));
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(i === 0 ? 0 : 8, 8); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(i === 0 ? 0 : 8, 10); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, n, comp); central.push(c, n); off += 30 + n.length + comp.length;
  });
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}

test("readZip / hostingConfig / target: Compress-Archive zips, firebase.json headers, site only from the manifest", () => {
  const z = readZip(makeZip([["index.html", "<title>App</title>"], ["assets/app.js", "console.log(1)".repeat(50)]]));
  assert.deepStrictEqual(z.map((f) => f.path), ["index.html", "assets/app.js"]);
  assert.strictEqual(z[1].data.toString(), "console.log(1)".repeat(50));
  assert.throws(() => readZip(makeZip([["../index.html", "x"]])), /unsafe path/);
  assert.throws(() => readZip(makeZip([["app.js", "x"]])), /no index.html/);
  assert.deepStrictEqual(hostingConfig([{ source: "**", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] }]), { headers: [{ glob: "**", headers: { "X-Content-Type-Options": "nosniff" } }] });
  assert.deepStrictEqual(hostingConfig(undefined), {});
  const m = { web: { firebase_site: "peopledex", firebase_project: "starnet-1" } };
  assert.deepStrictEqual(target(m, { project_id: "starnet-1" }), { site: "peopledex", project: "starnet-1", url: "https://peopledex.web.app/" });
  assert.throws(() => target(m, { project_id: "other" }), /belongs to other/);
  assert.throws(() => target({ web: { firebase_site: "Bad Site", firebase_project: "p" } }), /not a Hosting site id/);
});

/** Fake Google: token + Firebase Hosting REST + the live site. */
function fakeGoogle({ siteExists = true, live = true } = {}) {
  const calls = [], uploaded = new Map(); let released = false, have = new Set();
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sa = { client_email: "deploy@p.iam.gserviceaccount.com", project_id: "p", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
  const json = (status, j) => ({ status, ok: status < 300, json: async () => j, text: async () => JSON.stringify(j), arrayBuffer: async () => Buffer.from(JSON.stringify(j)) });
  let files = {};
  const fetchFn = async (url, o = {}) => {
    calls.push(`${o.method || "GET"} ${url.replace(/\?pdx=\d+/, "")}`);
    if (url === "https://oauth2.googleapis.com/token") { assert.match(o.body, /assertion=[\w-]+\.[\w-]+\.[\w-]+$/); return json(200, { access_token: "ya29.test" }); }
    if (url.startsWith("https://app-site.web.app/")) {
      const p = "/" + url.slice("https://app-site.web.app/".length).split("?")[0];
      const h = files[p]; const body = released && live && h ? zlib.gunzipSync(uploaded.get(h)) : Buffer.from("old");
      return { status: 200, ok: true, arrayBuffer: async () => body };
    }
    assert.strictEqual(o.headers.Authorization, "Bearer ya29.test");
    if (url.endsWith("/projects/p/sites/app-site")) return siteExists ? json(200, { name: "projects/p/sites/app-site" }) : json(404, {});
    if (url.includes("/projects/p/sites?siteId=app-site")) { siteExists = true; return json(200, {}); }
    if (url.endsWith("/sites/app-site/versions")) return json(200, { name: "sites/app-site/versions/v1" });
    if (url.endsWith(":populateFiles")) { files = JSON.parse(o.body).files; return json(200, { uploadRequiredHashes: Object.values(files).filter((h) => !have.has(h)), uploadUrl: "https://upload-firebasehosting.googleapis.com/upload/sites/app-site/versions/v1/files" }); }
    if (url.startsWith("https://upload-firebasehosting.googleapis.com/")) { const h = url.split("/").pop(); assert.strictEqual(sha(o.body), h); uploaded.set(h, o.body); return json(200, {}); }
    if (url.includes("versions/v1?update_mask=status")) { assert.strictEqual(JSON.parse(o.body).status, "FINALIZED"); return json(200, {}); }
    if (url.includes("/sites/app-site/releases?versionName=")) { released = true; return json(200, {}); }
    throw new Error(`fake google: ${url}`);
  };
  return { sa, fetchFn, calls, uploaded };
}

test("deploy: makes the site once, uploads gzip blobs, finalizes, releases, reads every file back live", async () => {
  const g = fakeGoogle({ siteExists: false });
  const files = readZip(makeZip([["index.html", "<title>App</title>"], ["sw.js", "self.x=1"]]));
  const lines = [];
  const r = await deploy({ sa: g.sa, site: "app-site", project: "p", url: "https://app-site.web.app/", files, config: {}, message: "app v1.0.0", fetchFn: g.fetchFn, log: (x) => lines.push(x), sleep: async () => {} });
  assert.deepStrictEqual({ files: r.files, uploaded: r.uploaded }, { files: 2, uploaded: 2 });
  assert.ok(g.calls.some((c) => c.includes("sites?siteId=app-site")), "site made on the first deploy");
  assert.ok(lines.some((l) => /web read-back: all 2 files at https:\/\/app-site.web.app\/ match/.test(l)));
});

test("deploy: a site that never serves the new files fails the deploy (and so the publish)", async () => {
  const g = fakeGoogle({ live: false });
  const files = readZip(makeZip([["index.html", "<title>App</title>"]]));
  await assert.rejects(deploy({ sa: g.sa, site: "app-site", project: "p", url: "https://app-site.web.app/", files, config: {}, message: "m", fetchFn: g.fetchFn, log: () => {}, sleep: async () => {}, tries: 2 }), /web read-back failed for 1 file/);
});

test("publishOne + web: deployed after the public draft matches, before it is published; a failed deploy publishes nothing", async () => {
  const zip = file("App-1.0.0-web.zip", makeZip([["index.html", "<title>App</title>"]]));
  const inst = file("App-1.0.0-Setup.exe", "installer");
  const ready = { tag: "v1.0.0", files: [inst, zip].map(meta), web: { zip: zip.name, headers: [{ source: "**", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] }] } };
  let f = fakeGitHub(); let rel = f.stage("Z/App", "v1.0.0", [inst, zip]);
  const order = [];
  const web = async ({ files, config, message }) => { order.push(`deploy ${files.map((x) => x.path)} ${JSON.stringify(config)} ${message}`); order.push(f.gh.calls.some((c) => c.startsWith("PATCH")) ? "already public!" : "still draft"); return { url: "https://app.web.app/", files: files.length }; };
  const r = await publishOne(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, get: f.publicGet, web });
  assert.deepStrictEqual(order, ['deploy index.html {"headers":[{"glob":"**","headers":{"X-Content-Type-Options":"nosniff"}}]} app v1.0.0', "still draft"]);
  assert.strictEqual(r.web.url, "https://app.web.app/");
  f = fakeGitHub(); rel = f.stage("Z/App", "v1.0.0", [inst, zip]);
  await assert.rejects(publishOne(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, get: f.publicGet, web: async () => { throw new Error("web read-back failed"); } }), /web read-back failed/);
  assert.ok(!f.gh.calls.some((c) => c.startsWith("PATCH")), "not published");
  f = fakeGitHub(); rel = f.stage("Z/App", "v1.0.0", [inst, zip]);
  await assert.rejects(publishOne(f.gh, { id: "app", stageRepo: "Z/App", publicRepo: "Z/App-Releases", rel, ready, dry: false, log: () => {}, get: f.publicGet }), /no deploy route/);
});
