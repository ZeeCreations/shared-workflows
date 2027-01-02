// link-earlier — a release uploads only the update files that changed (Zee, Dec 28 2026: "every single app is running delta
// updates both on programming and the user update side"). Used by the action of that name.
//
// Why: most apps uploaded all their f-<sha256> files again with every release, though nearly all of them were public already.
// Here an entry whose file an earlier public release of the same app holds gets that file's address as its `url`, and the
// file leaves the folder. The publisher checks every such link again before it signs the list (feed-sign.js, checkFeed).
//
// The switch is per app, and off: an app has it when its own release workflow has the step. An updater that looks only in
// the newest release would fail on a linked file, so the app names the first version whose updater follows links (`since`),
// and nothing is linked until that version is public with this same list.
//
// Many apps publish two lists: the signed one, and an older kind (sm-feed/1, update-manifest-<platform>-<arch>.json) that
// Software Manager and older versions read. A file stays in the folder while any list in it is without its link, so such an
// app saves nothing until the older list is named in `feeds` too. Name it only once all its readers follow links: Software
// Manager does since 0.9.47 (Dec 29 2026), and a PC with an older one can't update that app until it has updated itself.
//
// Whatever can't be read or doesn't match means "upload it", never "link it".
"use strict";
const fs = require("node:fs"); const path = require("node:path");
const { client } = require("./gh-api.js");
const VERSION = /^\d+\.\d+\.\d+$/; const BLOB = /^f-[0-9a-f]{64}$/; const LOOK_BACK = 10;
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

/** A list's entries: the signed kind has an array, sm-feed/1 an object by path. Pure. */
const entriesOf = (feed) => (feed?.files && typeof feed.files === "object" ? Object.values(feed.files) : []);
/** A list's own download folder → { repo, tag, prefix }, prefix being what comes before the version in the tag. Pure. */
function placeOf(feed) {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/([\w.-]+)\/$/.exec(String(feed?.base || ""));
  if (!m || !feed.version || !m[2].endsWith(feed.version) || !entriesOf(feed).length) return null;
  return { repo: m[1], tag: m[2], prefix: m[2].slice(0, -feed.version.length) };
}

/** The same app's full public releases before this version, newest first → [{ id, version, tag, assets }]. Pure. */
function earlierReleases(releases, { prefix, version }) {
  const own = version.replace(/-.*$/, "");
  return releases.filter((r) => !r.draft && !r.prerelease && r.tag_name.startsWith(prefix)).map((r) => ({ id: r.id, tag: r.tag_name, version: r.tag_name.slice(prefix.length) }))
    .filter((r) => VERSION.test(r.version) && r.version !== version && newer(own, r.version)).sort((a, b) => (newer(a.version, b.version) ? -1 : 1));
}

/** Where an earlier list says its files are: sha256 → tag. Only a hint: linkFeed checks it against GitHub. Pure. */
function hints(feed, tag) {
  const out = new Map();
  for (const f of entriesOf(feed)) if (f?.sha256) out.set(f.sha256, f.url ? /\/releases\/download\/([\w.-]+)\/f-[0-9a-f]{64}$/.exec(f.url)?.[1] : tag);
  return out;
}

/** The list with links, for every file that is really there: same name, SHA-256 and size as GitHub reports.
 *  where: sha256 → tag. held: tag → that release's assets. Pure. → { feed, linked: Set of sha256 } */
function linkFeed(feed, { repo, where, held }) {
  const linked = new Set();
  const link = (f) => {
    if (!f?.sha256 || !f.size || f.link !== undefined || f.url !== undefined) return f;
    const tag = where.get(f.sha256), a = (held.get(tag) || []).find((x) => x.name === `f-${f.sha256}`);
    if (!a || a.state !== "uploaded" || a.digest !== `sha256:${f.sha256}` || a.size !== f.size) return f;
    linked.add(f.sha256); return { ...f, url: `https://github.com/${repo}/releases/download/${tag}/f-${f.sha256}` };
  };
  const files = Array.isArray(feed.files) ? feed.files.map(link) : Object.fromEntries(Object.entries(feed.files).map(([k, f]) => [k, link(f)]));
  return { feed: { ...feed, files }, linked };
}

async function linkEarlier({ gh, dir, feeds, since, get, log = console.log }) {
  if (!VERSION.test(since)) throw new Error(`since "${since}" is not a version such as 1.4.0: the first one whose updater follows links`);
  if (!feeds.length) throw new Error("no update list is named (feeds)");
  const lists = feeds.map((name) => {
    if (name !== path.basename(name) || !fs.existsSync(path.join(dir, name))) throw new Error(`the update list ${name} is not in ${dir}`);
    const feed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    if (fs.existsSync(path.join(dir, `${name}.sig`))) throw new Error(`${name} is signed already; a link would break the signature`);
    return { name, feed, place: placeOf(feed) };
  });
  // sm-feed/1 says no address: it is the one of the signed list for the same version.
  for (const l of lists) l.place ||= l.feed.base === undefined && entriesOf(l.feed).length ? lists.find((x) => x.place && x.feed.version === l.feed.version)?.place : null;
  for (const l of lists) if (!l.place) throw new Error(`${l.name}: its base is not this version's download folder on GitHub (a list without a base, sm-feed/1, needs the signed list of the same version in feeds too)`);
  const releases = new Map(), held = new Map(), linked = new Set(); let entries = 0;
  const ok = (r, what) => { if (r.status !== 200) throw new Error(`${what} could not be read (HTTP ${r.status})`); return r.items; };
  for (const l of lists) {
    try {
      const { repo, prefix } = l.place;
      if (!releases.has(repo)) releases.set(repo, ok(await gh.all(`/repos/${repo}/releases`, 2), `the releases of ${repo}`)); // the publisher reads 3 pages
      const before = earlierReleases(releases.get(repo), { prefix, version: l.feed.version });
      const list = async (r) => { const g = await get(`https://github.com/${repo}/releases/download/${r.tag}/${encodeURIComponent(l.name)}`); if (g.status === 404) return null; if (g.status !== 200) throw new Error(`${l.name} of ${r.tag} could not be read (HTTP ${g.status})`); return JSON.parse(g.buf.toString("utf8")); };
      if (!newer(l.feed.version.replace(/-.*$/, ""), since) || !(await list({ tag: `${prefix}${since}` }))) { log(`::warning title=Everything is uploaded::${l.name}: ${prefix}${since}, the first version whose updater follows links, is not public with this list before ${l.feed.version}. Nothing is linked.`); continue; }
      let where = null;
      for (const r of before.slice(0, LOOK_BACK)) { const f = await list(r); if (f) { where = hints(f, r.tag); break; } }
      if (!where) { log(`${l.name}: none of the last ${LOOK_BACK} releases has this list. Nothing is linked.`); continue; }
      const mine = new Map(before.map((r) => [r.tag, r]));
      const tags = new Set(entriesOf(l.feed).map((f) => where.get(f?.sha256)).filter((t) => mine.has(t)));
      const seen = new Map();
      for (const t of tags) { const k = `${repo} ${t}`; if (!held.has(k)) held.set(k, ok(await gh.all(`/repos/${repo}/releases/${mine.get(t).id}/assets`), `the files of ${t}`)); seen.set(t, held.get(k)); }
      const r = linkFeed(l.feed, { repo, where, held: seen });
      if (r.linked.size) { l.out = r.feed; for (const s of r.linked) linked.add(s); entries += entriesOf(r.feed).filter((f, i) => f !== entriesOf(l.feed)[i]).length; }
    } catch (e) { log(`::warning title=Everything is uploaded::${l.name}: ${e.message}. Nothing is linked in it.`); }
  }
  // The lists first: were this cut off now, a file too many would be uploaded, never one too few.
  for (const l of lists) if (l.out) fs.writeFileSync(path.join(dir, l.name), JSON.stringify(l.out));
  // A file stays when any list in the folder still takes it from this release, an older kind of list too. So does a linked
  // file's own `parts` (Software Manager's list since 0.9.47): parts are never linked.
  const texts = fs.readdirSync(dir).filter((n) => /\.(json|ya?ml|txt)$/i.test(n)).map((n) => { const l = lists.find((x) => x.name === n); return l ? JSON.stringify(entriesOf(l.out || l.feed).map((f) => (!f?.url || f.url.includes(`/download/${l.place.tag}/`) ? f : f.parts))) : fs.readFileSync(path.join(dir, n), "utf8"); });
  let gone = 0, saved = 0, left = 0;
  for (const n of fs.readdirSync(dir).filter((x) => BLOB.test(x))) {
    const p = path.join(dir, n), size = fs.statSync(p).size;
    if (linked.has(n.slice(2)) && !texts.some((t) => t.includes(n.slice(2)))) { fs.unlinkSync(p); gone++; saved += size; } else left += size;
  }
  log(`::notice title=Only changed update files::${gone} files (${(saved / 1048576).toFixed(1)} MB) are public already and linked, ${(left / 1048576).toFixed(1)} MB of update files to upload.`);
  return { entries, gone, saved, left };
}

async function publicGet(url) { const r = await fetch(url, { redirect: "follow" }); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) }; }
async function main(e = process.env) {
  const input = (k) => (e[`INPUT_${k.toUpperCase()}`] || "").trim();
  await linkEarlier({ gh: client(input("token"), { rateWaitMaxS: 60 }), dir: input("dir"), feeds: input("feeds").split(",").map((s) => s.trim()).filter(Boolean), since: input("since").replace(/^v/, ""), get: publicGet });
}
module.exports = { main, linkEarlier, linkFeed, earlierReleases, hints, placeOf };
