"use strict";
// Only changed update files are uploaded (Zee, Dec 28 2026): link-earlier on a release folder, then the real hand-over and publisher.
const { test } = require("node:test"); const assert = require("node:assert"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const crypto = require("node:crypto");
const { linkEarlier } = require("../scripts/link-earlier.js"); const { handOver } = require("../scripts/hand-over.js"); const { publishOne } = require("../scripts/publisher.js"); const { signer } = require("../scripts/feed-sign.js");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex"); const APP = "Z/App", PUB = "Z/App-Releases", LIST = "app-feed-win.json", OLD = "update-manifest-windows-x64.json";
const at = (tag, repo = PUB) => `https://github.com/${repo}/releases/download/${tag}/`;
const blob = (x) => `f-${sha(x)}`, entry = (x, more = {}) => ({ path: `${x}.dll`, sha256: sha(x), size: x.length, ...more });
const feed = (version, files, more = {}) => JSON.stringify({ app: "app", version, base: at(`v${version}`), files, ...more });

function hub() {
  const repos = { [APP]: [], [PUB]: [] }, uploads = []; let n = 0; const all = () => Object.values(repos).flat();
  const asset = (name, buf) => ({ id: ++n, name, size: buf.length, state: "uploaded", digest: `sha256:${sha(buf)}`, buf });
  return {
    repos, uploads, asset,
    release(tag, files, more = {}) { const r = { id: ++n, tag_name: tag, draft: false, prerelease: false, assets: Object.entries(files).map(([k, v]) => asset(k, Buffer.from(v))), ...more }; repos[PUB].unshift(r); return r; },
    all: async (u) => { const m = /releases\/(\d+)\/assets$/.exec(u); return { status: 200, items: m ? all().find((r) => r.id === +m[1]).assets.map((a) => ({ ...a })) : repos[/^\/repos\/([^/]+\/[^/]+)/.exec(u)[1]].map((r) => ({ ...r })) }; },
    upload: async (repo, rel, name, buf) => { uploads.push(`${repo} ${name}`); const a = asset(name, buf); all().find((r) => r.id === rel.id).assets.push(a); return a; },
    request: async (method, u, { body, raw } = {}) => {
      const id = +u.split("/").pop();
      if (raw) return { status: 200, buf: all().flatMap((r) => r.assets).find((x) => x.id === id).buf };
      if (method === "POST") { const r = { id: ++n, assets: [], ...body }; repos[/^\/repos\/([^/]+\/[^/]+)/.exec(u)[1]].push(r); return { status: 201, json: r }; }
      if (method === "PATCH") { const r = all().find((x) => x.id === id); Object.assign(r, body); return { status: 200, json: { html_url: "x" } }; }
      if (method === "DELETE") { for (const k of Object.keys(repos)) repos[k] = repos[k].filter((r) => r.id !== id); return { status: 204 }; }
      throw new Error(`${method} ${u}`);
    },
  };
}
const getOf = (gh) => async (url) => { const [, tag, name] = /download\/([^/]+)\/(.+)$/.exec(url); const a = gh.repos[PUB].find((r) => !r.draft && r.tag_name === tag)?.assets.find((x) => x.name === decodeURIComponent(name)); return a ? { status: 200, buf: a.buf } : { status: 404, buf: Buffer.alloc(0) }; };
function folder(files) { const d = fs.mkdtempSync(path.join(os.tmpdir(), "link-")); for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(d, k), v); return d; }
const run = async (gh, dir, more = {}) => { const lines = []; const r = await linkEarlier({ gh, dir, feeds: [LIST], since: "1.0.0", get: getOf(gh), log: (s) => lines.push(s), ...more }); return { ...r, log: lines.join("\n"), files: fs.readdirSync(dir).sort(), list: JSON.parse(fs.readFileSync(path.join(dir, LIST), "utf8")) }; };
/** v1.0.0 has same + a; v1.1.0 (this one) has same + b. */
const before = (gh, tag = "v1.0.0", more) => gh.release(tag, { [LIST]: feed(tag.replace(/^.*v/, ""), [entry("same"), entry("aaa")]), [blob("same")]: "same", [blob("aaa")]: "aaa" }, more);
const now = (more = {}) => folder({ [LIST]: feed("1.1.0", [entry("same"), entry("bbb")]), [blob("same")]: "same", [blob("bbb")]: "bbb", "App-1.1.0-win-x64.exe": "installer", ...more });

test("an unchanged file is linked and leaves the folder; the changed one and the installer stay", async () => {
  const gh = hub(); before(gh); const r = await run(gh, now());
  assert.deepStrictEqual(r.files, ["App-1.1.0-win-x64.exe", LIST, blob("bbb")].sort());
  assert.deepStrictEqual(r.list.files, [entry("same", { url: at("v1.0.0") + blob("same") }), entry("bbb")]); assert.strictEqual(r.gone, 1);
});

test("through hand-over and the publisher: signed, published, the old file never uploaded; the next version links to where the file really is", async () => {
  const gh = hub(); before(gh); const s = signer(crypto.randomBytes(32).toString("base64")); const get = getOf(gh);
  for (const [version, own] of [["1.1.0", "bbb"], ["1.2.0", "ccc"]]) {
    const dir = folder({ [LIST]: feed(version, [entry("same"), entry(own)]), [blob("same")]: "same", [blob(own)]: own, [`App-${version}-win-x64.exe`]: `installer ${version}` });
    const r = await run(gh, dir); assert.strictEqual(r.list.files[0].url, at("v1.0.0") + blob("same"));
    const ready = await handOver({ gh, repo: APP, platform: "windows", version, dir, sign: [LIST], log: () => {} });
    await publishOne(gh, { id: "app", stageRepo: APP, publicRepo: PUB, rel: gh.repos[APP].find((x) => x.tag_name === ready.tag), ready, log: () => {}, get, signer: s });
    const pub = gh.repos[PUB].find((x) => x.tag_name === `v${version}`); assert.strictEqual(pub.draft, false);
    assert.deepStrictEqual(pub.assets.map((a) => a.name).sort(), [LIST, `${LIST}.sig`, blob(own), `App-${version}-win-x64.exe`].sort());
  }
  assert.ok(!gh.uploads.some((u) => u.includes(sha("same"))));
});

test("not before the first version that follows links is public with this list", async () => {
  const all = async (gh, more) => { const dir = now(), was = fs.readFileSync(path.join(dir, LIST), "utf8"), r = await run(gh, dir, more); assert.strictEqual(r.gone, 0); assert.strictEqual(fs.readFileSync(path.join(dir, LIST), "utf8"), was); assert.match(r.log, /Nothing is linked/); };
  const gh = hub(); before(gh);
  await all(gh, { since: "1.1.0" }); await all(gh, { since: "1.0.5" }); await all(gh, { since: "2.0.0" });
  const draft = hub(); before(draft, "v1.0.0", { draft: true }); await all(draft);
  const mac = hub(); mac.release("v1.0.0", { "app-feed-mac.json": feed("1.0.0", [entry("same")]), [blob("same")]: "same" }); await all(mac);
});

test("only a file that GitHub reports there, uploaded, with this SHA-256 and size", async () => {
  for (const wrong of [{ state: "starter" }, { digest: `sha256:${sha("x")}` }, { digest: null }, { size: 9 }, { name: "gone" }]) {
    const gh = hub(); Object.assign(before(gh).assets.find((a) => a.name === blob("same")), wrong);
    const r = await run(gh, now()); assert.strictEqual(r.gone, 0, JSON.stringify(wrong)); assert.ok(r.files.includes(blob("same")));
  }
});

test("pre-releases, newer versions and another app's releases in the same repo are never linked to", async () => {
  const gh = hub(); gh.release("v1.0.0", { [LIST]: feed("1.0.0", [entry("aaa")]), [blob("aaa")]: "aaa" });
  before(gh, "v1.0.9", { prerelease: true }); before(gh, "v1.2.0"); before(gh, "other-v1.0.8");
  assert.strictEqual((await run(gh, now())).gone, 0);
});

test("when GitHub can't be read, everything is uploaded and the release goes on", async () => {
  const gh = hub(); before(gh);
  assert.match((await run({ ...gh, all: async () => ({ status: 500, items: [] }) }, now())).log, /HTTP 500/);
  const r = await run(gh, now(), { get: async () => { throw new Error("connection lost"); } }); assert.match(r.log, /connection lost/); assert.strictEqual(r.gone, 0);
});

const old = (v, own, same = {}) => JSON.stringify({ format: "sm-feed/1", app: "app", version: v, platform: "windows", arch: "x64", files: { "same.dll": { size: 4, sha256: sha("same"), ...same }, [`${own}.dll`]: { size: 3, sha256: sha(own) } } });
const sameLink = { url: at("v1.0.0") + blob("same") };
const beforeBoth = () => { const gh = hub(); before(gh).assets.push(gh.asset(OLD, Buffer.from(old("1.0.0", "aaa")))); return gh; };

test("the list that Software Manager reads: linked only when feeds names it; not named, it is not changed and every file it names stays", async () => {
  const gh = beforeBoth(); const dir = now({ [OLD]: old("1.1.0", "bbb") }), one = await run(gh, dir);
  assert.strictEqual(one.gone, 0); assert.ok(one.files.includes(blob("same")) && one.files.includes(blob("bbb"))); assert.strictEqual(fs.readFileSync(path.join(dir, OLD), "utf8"), old("1.1.0", "bbb"));
  for (const feeds of [[LIST, OLD], [OLD, LIST]]) {
    const d = now({ [OLD]: old("1.1.0", "bbb") }), both = await run(gh, d, { feeds }); assert.strictEqual(both.gone, 1); assert.ok(both.files.includes(blob("bbb")));
    assert.strictEqual(fs.readFileSync(path.join(d, OLD), "utf8"), old("1.1.0", "bbb", sameLink));
  }
  // Without the signed list there is no address to go by; with another version's, neither.
  await assert.rejects(run(gh, now({ [OLD]: old("1.1.0", "bbb") }), { feeds: [OLD] }), /needs the signed list/);
  await assert.rejects(run(gh, now({ [OLD]: old("1.0.9", "bbb") }), { feeds: [LIST, OLD] }), /needs the signed list/);
});

test("Software Manager's list: `since` counts for it on its own, and only for a release that has that list", async () => {
  const gh = hub(); before(gh); const dir = now({ [OLD]: old("1.1.0", "bbb") }), r = await run(gh, dir, { feeds: [LIST, OLD] });
  assert.match(r.log, /update-manifest-windows-x64\.json: v1\.0\.0, .* is not public with this list/); assert.strictEqual(r.gone, 0); assert.ok(r.files.includes(blob("same"))); assert.strictEqual(fs.readFileSync(path.join(dir, OLD), "utf8"), old("1.1.0", "bbb"));
});

test("a packed file (gz) is never linked, and the parts of a linked file stay in the folder", async () => {
  const gh = beforeBoth(); const packed = gh.repos[PUB][0].assets.find((a) => a.name === blob("same")), was = { ...packed };
  Object.assign(packed, { digest: `sha256:${sha("zip")}`, size: 3 });
  const gz = await run(gh, now({ [OLD]: old("1.1.0", "bbb", { gz: 3 }) }), { feeds: [LIST, OLD] }); assert.strictEqual(gz.gone, 0); assert.ok(gz.files.includes(blob("same")));
  Object.assign(packed, was);
  const parts = { parts: [{ sha256: sha("sa"), size: 2 }, { sha256: sha("me"), size: 2 }] }, dir = now({ [OLD]: old("1.1.0", "bbb", parts), [blob("sa")]: "sa", [blob("me")]: "me" });
  const r = await run(gh, dir, { feeds: [LIST, OLD] }); assert.strictEqual(r.gone, 1); assert.ok(r.files.includes(blob("sa")) && r.files.includes(blob("me")));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, OLD), "utf8")).files["same.dll"], { size: 4, sha256: sha("same"), ...parts, ...sameLink });
});

test("a wrong setup stops with the reason: no list, no version, a signed list, another base", async () => {
  const gh = hub(); before(gh);
  await assert.rejects(run(gh, now(), { feeds: ["none.json"] }), /none\.json is not in/); await assert.rejects(run(gh, now(), { since: "" }), /not a version/); await assert.rejects(run(gh, now(), { feeds: [] }), /no update list/);
  await assert.rejects(run(gh, now({ [`${LIST}.sig`]: "x" })), /signed already/); await assert.rejects(run(gh, now({ [LIST]: feed("1.1.0", [entry("same")], { base: "https://example.com/" }) })), /its base/);
});

test("tags with the app's id in front, and a repo's old address, keep their own form in the link", async () => {
  const gh = hub(); gh.repos["arpeggi5150/App-Releases"] = gh.repos[PUB]; const base = at("app-v1.1.0", "arpeggi5150/App-Releases");
  before(gh, "app-v1.0.0"); const r = await run(gh, now({ [LIST]: feed("1.1.0", [entry("same"), entry("bbb")], { base }) }));
  assert.strictEqual(r.list.files[0].url, at("app-v1.0.0", "arpeggi5150/App-Releases") + blob("same"));
});
