// tested-build — the build that passed is the build that is released (Zee, Dec 25 2026). Used by the action of that name.
//
// Why: a change was built and tested on its pull request, merged, and then the very same code was built and tested once
// more to release it (BurstShot 0.5.0, Dec 25: 28 more minutes on the one Mac after hours in its line).
//
// The proof is the git tree, GitHub's own fingerprint of every file. A pull request's job runs on the merged result, so
// when nothing else was merged in between, main has the same tree and the pass counts. Otherwise it is new code: tested again.
// The files wait in a draft release of the program's own repo, `tested-<tree>`, with one record per platform that goes up
// last. The central publisher ignores that draft (it has no stage-ready.json).
// Whatever can't be read or doesn't match means "build it", never "skip it".
"use strict";
const fs = require("node:fs"); const path = require("node:path"); const crypto = require("node:crypto"); const { execFileSync } = require("node:child_process");
const { client } = require("./gh-api.js");
const PLATFORMS = ["mac", "windows", "web"]; const KEEP_DAYS = 7;
/** Waits between tries, 4.5 minutes in all: a home connection that drops for a moment must not stop a release halfway
 *  (BackupPerfect 0.1.1, Dec 26: 77 files copied, then gone for longer than the usual 30 seconds). */
const PATIENT = [2, 4, 8, 16, 30, 60, 60, 90].map((s) => s * 1000);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const draftTag = (tree) => `tested-${tree.slice(0, 16)}`; const recordName = (p, part = "") => `tested-${p}${part && `.${part}`}.json`;

// ---- which machines a change can't affect ---------------------------------------------------------------------------
const TEXT = /^docs\/|(^|\/)[^/]+\.md$/i;
const WIN = /(^|[/._-])(windows|win32|win)([/._-]|$)|\.(ps1|nsi|nsh|bat|cmd)$/i;
const MAC = /(^|[/._-])(macos|darwin|mac)([/._-]|$)|\.(icns|plist|entitlements|applescript|swift)$/i;
/** Changed files → platforms that can't be affected. Text: none is. A file named for one system only: the other is left
 *  out. Anything else, or no list: nothing is left out. A release still needs every platform's pass on its exact code. Pure. */
function untouched(files) {
  if (!files?.length) return [];
  const rest = files.filter((f) => !TEXT.test(f)); if (!rest.length) return [...PLATFORMS];
  if (rest.every((f) => WIN.test(f) && !MAC.test(f))) return ["mac"];
  if (rest.every((f) => MAC.test(f) && !WIN.test(f))) return ["windows"];
  return [];
}

// ---- which platforms already passed on this code ----------------------------------------------------------------------
/** One platform's record → does it stand in for this run? A release needs the full suite and the files themselves. Pure. */
function counts(rec, { tree, platform, publish, assets }) {
  if (!rec || rec.tree !== tree || rec.platform !== platform) return false;
  if (!publish) return true;
  if (rec.suite !== "full" || !rec.files?.length) return false;
  return rec.files.every((f) => assets.some((a) => a.name === f.name && a.state === "uploaded" && a.size === f.size && a.digest === `sha256:${f.sha256}`));
}
/** The plan. records: platform → record. Only a merge leaves out what passed before; a run by hand always does it all. Pure. */
function plan({ event, main, publish, tree, records, assets, files }) {
  const skip = new Set(), reuse = [], why = [];
  if (event === "push" && main) for (const p of PLATFORMS) if (counts(records[p], { tree, platform: p, publish, assets })) { skip.add(p); if (publish) reuse.push(p); why.push(`${p}: this exact code passed in run ${records[p].run}`); }
  if (!publish && (event === "pull_request" || (event === "push" && main))) for (const p of untouched(files)) if (!skip.has(p)) { skip.add(p); why.push(`${p}: the change can't affect it`); }
  return { skip: [...skip], reuse, why };
}

// ---- GitHub -------------------------------------------------------------------------------------------------------------
async function drafts(gh, repo, match) { const r = await gh.all(`/repos/${repo}/releases`); if (r.status !== 200) throw new Error(`the releases of ${repo} could not be read: HTTP ${r.status}`); return r.items.filter((x) => x.draft && match(x)); }
async function treeOf(gh, repo, commit) { const c = await gh.request("GET", `/repos/${repo}/commits/${commit}`); return c.json?.commit?.tree?.sha || ""; }
/** The tree that a job tested. From the checkout; a computer without Git (LuisV-PC) has no .git folder, because checkout
 *  then downloads the run's own commit (GITHUB_SHA) as an archive, so GitHub is asked for that commit's tree. Git that is
 *  there but fails still stops here: the checkout may be another commit. */
async function testedTree(gh, repo, commit, cwd = process.cwd()) {
  if (fs.existsSync(path.join(cwd, ".git"))) return execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" }).trim();
  const tree = commit ? await treeOf(gh, repo, commit) : "";
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`no Git folder here, and GitHub did not name the files of commit ${commit || "(none)"}: this build is not kept`);
  return tree;
}
/** Every asset of the drafts for one tree. Two jobs that finish together can each make a draft, so all of them are read. */
async function keptAssets(gh, repo, tree) {
  const out = []; for (const d of await drafts(gh, repo, (x) => x.tag_name === draftTag(tree))) { const a = await gh.all(`/repos/${repo}/releases/${d.id}/assets`); if (a.status === 200) out.push(...a.items); }
  return out;
}
async function download(gh, repo, asset) {
  const r = await gh.request("GET", `/repos/${repo}/releases/assets/${asset.id}`, { headers: { Accept: "application/octet-stream" }, raw: true });
  if (r.status !== 200 || !r.buf) throw new Error(`${asset.name} could not be read: HTTP ${r.status}`); return r.buf;
}
async function readRecords(gh, repo, tree, assets) {
  const out = {}; for (const p of PLATFORMS) { const a = assets.find((x) => x.name === recordName(p) && x.state === "uploaded"); if (a) try { out[p] = JSON.parse((await download(gh, repo, a)).toString("utf8")); } catch { /* unreadable: not passed */ } }
  return out;
}
async function changed(gh, repo, event) {
  const pr = event.pull_request, base = pr ? pr.base.sha : event.before, head = pr ? pr.head.sha : event.after; if (!base || !head || /^0+$/.test(base)) return null;
  const r = await gh.request("GET", `/repos/${repo}/compare/${base}...${head}`); const f = r.json?.files;
  return r.status === 200 && f?.length && f.length < 300 ? f.flatMap((x) => [x.filename, x.previous_filename].filter(Boolean)) : null; // 300 = GitHub's limit: the list may be cut
}
/** A few at a time. */
async function each(list, n, fn) { const q = [...list]; await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { while (q.length) await fn(q.shift()); })); }
/** Puts files into a draft: one that is there with the same bytes stays, one with other bytes is replaced. */
async function put(gh, repo, rel, files) {
  const have = (await gh.all(`/repos/${repo}/releases/${rel.id}/assets`)).items;
  await each(files, 4, async ({ name, buf }) => {
    const a = have.find((x) => x.name === name);
    if (a && a.state === "uploaded" && a.digest === `sha256:${sha(buf)}`) return;
    if (a) await gh.request("DELETE", `/repos/${repo}/releases/assets/${a.id}`);
    await gh.upload(repo, rel, name, buf);
  });
}

async function doPlan({ gh, repo, event, eventName, ref, publish, sha: commit }) {
  const main = ref === `refs/heads/${event.repository?.default_branch || "main"}`; let tree = "", assets = [], records = {};
  if (eventName === "push" && main) {
    tree = await treeOf(gh, repo, commit);
    if (tree) { assets = await keptAssets(gh, repo, tree); records = await readRecords(gh, repo, tree, assets); }
  }
  return plan({ event: eventName, main, publish, tree, records, assets, files: publish ? null : await changed(gh, repo, event) });
}
/** A staging draft for `commit`. GitHub refuses the run's own token (403) for a commit whose workflow files are not the ones
 *  on the default branch any more: a Mac run that waited in line while the next version changed a workflow. The draft is never
 *  made public, so it is then made without naming the commit. */
async function stagingDraft(gh, repo, { tag, name, commit = "" }) {
  const make = (more) => gh.request("POST", `/repos/${repo}/releases`, { body: { tag_name: tag, name, draft: true, ...more } });
  let r = await make(commit ? { target_commitish: commit } : {}); if (r.status === 403 && commit) r = await make({});
  if (r.status !== 201) throw new Error(`the staging draft ${tag} could not be made: HTTP ${r.status} ${r.json?.message || ""} (the job needs contents: write)`);
  return r.json;
}
/** Several jobs that together are one platform's pass. Each keeps its own files as a `part`; the last job names the `parts`
 *  it needs, and only then does the platform count as passed. */
async function joinParts(gh, repo, tree, platform, parts) {
  const assets = await keptAssets(gh, repo, tree), files = new Map();
  for (const part of parts) {
    const a = assets.find((x) => x.name === recordName(platform, part) && x.state === "uploaded"), rec = a && JSON.parse((await download(gh, repo, a)).toString("utf8"));
    if (!rec || rec.tree !== tree || rec.platform !== platform || rec.part !== part) throw new Error(`${platform}: the part "${part}" has not passed on ${tree.slice(0, 16)}`);
    for (const f of rec.files) {
      if (!assets.some((x) => x.name === f.name && x.state === "uploaded" && x.size === f.size && x.digest === `sha256:${f.sha256}`)) throw new Error(`${f.name} of the part "${part}" is not in the draft as it was kept`);
      if (files.has(f.name) && files.get(f.name).sha256 !== f.sha256) throw new Error(`two parts have a different ${f.name}`);
      files.set(f.name, f);
    }
  }
  return [...files.values()];
}
async function doKeep({ gh, repo, platform, suite, dir, tree, run, part = "", parts = [], now = Date.now(), log = console.log }) {
  for (const p of [part, ...parts]) if (p && !/^[a-z0-9-]+$/.test(p)) throw new Error(`a part is named with small letters, digits and dashes, not "${p}"`);
  if (parts.length && (dir || part)) throw new Error("parts joins what other jobs kept, so it takes no dir and no part");
  const joined = parts.length ? await joinParts(gh, repo, tree, platform, parts) : null;
  if (!PLATFORMS.includes(platform)) throw new Error(`platform "${platform}" is not one of ${PLATFORMS.join(", ")}`);
  const files = dir ? fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((f) => fs.statSync(f).isFile() && fs.statSync(f).size).map((f) => ({ name: path.basename(f), buf: fs.readFileSync(f) })) : [];
  if (dir && !files.length) throw new Error(`${dir} has no files to keep`);
  // Builds nobody released: their drafts go after a week.
  for (const d of await drafts(gh, repo, (x) => /^tested-[0-9a-f]{16}$/.test(x.tag_name) && now - Date.parse(x.created_at) > KEEP_DAYS * 864e5)) await gh.request("DELETE", `/repos/${repo}/releases/${d.id}`);
  let rel = (await drafts(gh, repo, (x) => x.tag_name === draftTag(tree)))[0];
  if (!rel) { const r = await gh.request("POST", `/repos/${repo}/releases`, { body: { tag_name: draftTag(tree), name: `Tested build ${tree.slice(0, 16)}`, draft: true, body: "Kept by tested-build so a merge does not build the same code again. Not a release. Removed by itself." } }); if (r.status !== 201) throw new Error(`the draft for the tested build could not be made: HTTP ${r.status} (the job needs contents: write)`); rel = r.json; }
  await put(gh, repo, rel, files);
  const rec = { tree, platform, ...(part ? { part } : {}), suite, run, at: new Date(now).toISOString(), files: joined ?? files.map((f) => ({ name: f.name, size: f.buf.length, sha256: sha(f.buf) })) };
  await put(gh, repo, rel, [{ name: recordName(platform, part), buf: Buffer.from(JSON.stringify(rec, null, 1)) }]);
  if (part) { log(`Kept: ${platform}'s part "${part}" passed on ${tree.slice(0, 16)}, ${files.length} files.`); return rec; }
  log(`Kept: ${platform} passed (${suite}) on ${tree.slice(0, 16)}, ${rec.files.length} files. A merge of exactly this code won't build it again.`);
  return rec;
}
async function doUse({ gh, repo, platform, tag, tree, commit, log = console.log }) {
  const assets = await keptAssets(gh, repo, tree), rec = (await readRecords(gh, repo, tree, assets))[platform];
  if (!counts(rec, { tree, platform, publish: true, assets })) throw new Error(`no complete kept ${platform} build for ${tree.slice(0, 16)}`);
  let rel = (await drafts(gh, repo, (x) => x.tag_name === tag)).sort((a, b) => a.id - b.id)[0];
  if (!rel) rel = await stagingDraft(gh, repo, { tag, name: tag, commit });
  await each(rec.files, 4, async (f) => {
    const buf = await download(gh, repo, assets.find((a) => a.name === f.name && a.digest === `sha256:${f.sha256}`));
    if (sha(buf) !== f.sha256) throw new Error(`${f.name}: the kept file is not the one that passed`);
    await put(gh, repo, rel, [{ name: f.name, buf }]);
  });
  const now = (await gh.all(`/repos/${repo}/releases/${rel.id}/assets`)).items;
  for (const f of rec.files) if (!now.some((a) => a.name === f.name && a.state === "uploaded" && a.digest === `sha256:${f.sha256}`)) throw new Error(`${f.name} is not on the staging draft ${tag}`);
  log(`::notice title=Build once::${platform}: the ${rec.files.length} files that passed in run ${rec.run} are staged in ${tag}, read back by SHA-256. Nothing was built again.`);
  return rec;
}

async function main(e = process.env) {
  const input = (k) => (e[`INPUT_${k.toUpperCase()}`] || "").trim(), repo = e.GITHUB_REPOSITORY, mode = input("mode"), gh = client(input("token"), { backoffMs: PATIENT });
  if (mode === "plan") {
    let r; const publish = input("publish") === "true";
    try { r = await doPlan({ gh, repo, event: JSON.parse(fs.readFileSync(e.GITHUB_EVENT_PATH, "utf8")), eventName: e.GITHUB_EVENT_NAME, ref: e.GITHUB_REF, publish, sha: e.GITHUB_SHA }); }
    catch (x) { console.log(`::warning title=Build once::nothing is left out: ${x.message}`); r = { skip: [], reuse: [], why: [] }; }
    const l = (a) => (a.length ? `,${a.join(",")},` : ""); const why = r.why.join("; ") || "every platform is built and tested";
    fs.appendFileSync(e.GITHUB_OUTPUT, `skip=${l(r.skip)}\nreuse=${l(r.reuse)}\nwhy=${why}\n`); console.log(`::notice title=Build once::${why}`); return;
  }
  // keep: the tree that was really tested. use: no checkout needed.
  if (mode === "keep") await doKeep({ gh, repo, platform: input("platform"), suite: input("suite") || "full", dir: input("dir"), tree: await testedTree(gh, repo, e.GITHUB_SHA), run: e.GITHUB_RUN_ID, part: input("part"), parts: input("parts").split(",").map((s) => s.trim()).filter(Boolean) });
  else if (mode === "use") await doUse({ gh, repo, platform: input("platform"), tag: input("tag"), tree: await treeOf(gh, repo, e.GITHUB_SHA), commit: e.GITHUB_SHA });
  else throw new Error(`mode "${mode}" is not plan, keep or use`);
}
module.exports = { drafts, put, stagingDraft, main, plan, recordName, untouched, counts, doPlan, doKeep, doUse, draftTag, testedTree, PATIENT };
