// hand-over — one platform's build to the central publisher (Zee, Dec 26 2026: Windows never waits for the Mac, for every
// program). Used by the action of that name.
//
// Why: programs put both platforms into one staging draft and wrote stage-ready.json when both were there, so a finished
// Windows version waited for the one Mac (BurstShot 0.5.1: hours). Here each platform has its own draft, so neither run can
// touch, or wait for, the other's files. `joins: true` lets the publisher add the later one to the public version.
"use strict";
const fs = require("node:fs"); const path = require("node:path"); const crypto = require("node:crypto");
const { client } = require("./gh-api.js"); const { drafts, put, stagingDraft, PATIENT } = require("./tested-build.js"); const { downloadKey } = require("./manifest-downloads.js");
const READY = "stage-ready.json"; const PLATFORMS = ["windows", "mac"];
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const stageTag = (version, platform, app = "") => `${app ? `${app}-` : ""}v${version}-${platform}`;

/** The note for the publisher, from the draft's files; throws with the reason when the build is not complete. feeds: name →
 *  parsed list. Pure. */
function readyFor({ platform, version, tag, publicTag, assets, feeds, web = "", webLinks = "", webHeaders = [], body = "", app = "", signApk = [], commit = "", run = "" }) {
  const files = assets.filter((a) => a.name !== READY), names = new Set(files.map((a) => a.name));
  for (const a of files) if (a.state !== "uploaded" || !/^sha256:[0-9a-f]{64}$/.test(a.digest || "")) throw new Error(`${a.name} is not fully uploaded (${a.state})`);
  const kind = (n) => String((/^f-[0-9a-f]{64}$/.test(n) ? "" : downloadKey(n)) || "").replace(/_.*/, "");
  if (![...names].some((n) => kind(n) === platform)) throw new Error(`there is no ${platform === "mac" ? "Mac" : "Windows"} installer among the files`);
  const other = [...names].find((n) => PLATFORMS.includes(kind(n)) && kind(n) !== platform);
  if (other) throw new Error(`${other} belongs to the other platform, which hands over its own build`);
  if (web && !names.has(web) && platform === "windows") throw new Error(`the web page's zip ${web} is not among the files`);
  for (const [n, feed] of feeds) {
    if (!feed) throw new Error(`the update list ${n} is not among the files, or can't be read`);
    if (feed.version !== version) throw new Error(`the update list ${n} is for version ${feed.version}, not ${version}`);
    const miss = (feed.files || []).filter((f) => f.sha256 && f.size && !f.link && (!f.url || !feed.base || f.url.startsWith(feed.base)) && !names.has(`f-${f.sha256}`));
    if (miss.length) throw new Error(`the update list ${n} names ${miss.length} file(s) that are not staged, such as ${miss[0].path}`);
  }
  for (const n of signApk) if (!names.has(n) || !/\.apk$/.test(n)) throw new Error(`the Android app ${n} is not among the files`);
  const sign = [...feeds.keys()];
  // The publisher copies in this order: the installer after everything else, and the update lists after that.
  const rank = (n) => (sign.includes(n) ? 2 : kind(n) === platform ? 1 : 0);
  return {
    ...(app ? { app } : {}), tag, public_tag: publicTag, joins: true, platform, ...(commit ? { commit } : {}), ...(run ? { run_id: run } : {}),
    files: files.map((a) => ({ name: a.name, size: a.size, sha256: a.digest.slice(7) })).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name)),
    last: [...files.map((a) => a.name).filter((n) => kind(n) === platform), ...sign], ...(sign.length ? { sign } : {}), ...(signApk.length ? { sign_apk: signApk } : {}), latest: true,
    ...(body ? { body } : {}), ...(web ? { web: { zip: web, headers: webHeaders, ...(webLinks ? { links: webLinks } : {}), ...(names.has(web) ? {} : { published: true }) } } : {}),
  };
}

async function handOver({ gh, repo, platform, version, dir = "", sign = [], commit, app = "", publicTag = "", log = console.log, ...rest }) {
  if (!PLATFORMS.includes(platform)) throw new Error(`platform "${platform}" is not windows or mac`);
  if (!/^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(version)) throw new Error(`"${version}" is not a version such as 1.2.3`);
  const tag = stageTag(version, platform, app);
  const local = dir ? fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((f) => fs.statSync(f).isFile() && fs.statSync(f).size && path.basename(f) !== READY).map((f) => ({ name: path.basename(f), buf: fs.readFileSync(f) })) : null;
  if (local && !local.length) throw new Error(`${dir} has no files`);
  let rel = (await drafts(gh, repo, (x) => x.tag_name === tag)).sort((a, b) => a.id - b.id)[0];
  if (!rel) {
    if (!local) throw new Error(`there is no staging draft ${tag}`);
    rel = await stagingDraft(gh, repo, { tag, name: `v${version}`, commit });
  }
  const list = async () => { const r = await gh.all(`/repos/${repo}/releases/${rel.id}/assets`); if (r.status !== 200) throw new Error(`the files of ${tag} could not be read: HTTP ${r.status}`); return r.items; };
  // A draft that changes is not ready: the note goes first and comes back last. Files of an earlier try go too.
  for (const a of await list()) if (a.name === READY || (local && !local.some((f) => f.name === a.name))) await gh.request("DELETE", `/repos/${repo}/releases/assets/${a.id}`);
  if (local) await put(gh, repo, rel, local);
  const assets = await list();
  for (const f of local || []) if (!assets.some((a) => a.name === f.name && a.digest === `sha256:${sha(f.buf)}`)) throw new Error(`${f.name} is not in ${tag} as it was built`);
  const feeds = new Map();
  for (const n of sign) {
    const a = assets.find((x) => x.name === n); let v = null;
    if (a) { const r = await gh.request("GET", `/repos/${repo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true }); try { v = JSON.parse(r.buf.toString("utf8")); } catch { /* said by readyFor */ } }
    feeds.set(n, v);
  }
  const ready = readyFor({ platform, version, tag, publicTag: publicTag || `v${version}`, assets, feeds, app, commit, ...rest });
  await put(gh, repo, rel, [{ name: READY, buf: Buffer.from(`${JSON.stringify(ready, null, 1)}\n`) }]);
  log(`::notice title=Handed over::${platform} ${version}: ${ready.files.length} files in ${tag}. It does not wait for the other platform.`);
  return ready;
}
async function main(e = process.env) {
  const input = (k) => (e[`INPUT_${k.toUpperCase()}`] || "").trim();
  await handOver({ gh: client(input("token"), { backoffMs: PATIENT }), repo: e.GITHUB_REPOSITORY, commit: e.GITHUB_SHA, run: e.GITHUB_RUN_ID, platform: input("platform"), version: input("version").replace(/^v/, ""), dir: input("dir"),
    sign: input("sign").split(",").map((s) => s.trim()).filter(Boolean), signApk: input("sign_apk").split(",").map((s) => s.trim()).filter(Boolean), web: input("web"), webLinks: input("web_links"), webHeaders: input("web_headers") ? JSON.parse(input("web_headers")) : [], body: input("body"), app: input("app"), publicTag: input("public_tag") });
}
module.exports = { main, handOver, readyFor, stageTag };
