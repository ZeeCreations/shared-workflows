// proven-source — is a staged build from code that is really on the app's main branch? (PassMaster's security audit, Dec 30 2026)
//
// Why: anything that holds a write token of an app's repo can make a staging draft, and the publisher signed whatever was
// staged. For a password manager that is too much trust. An app in data/proven-source.json is only signed and published when
// GitHub itself confirms where the draft says it comes from:
//   1. the commit it names is on the default branch (merged, not just pushed),
//   2. the app's version file at that commit holds exactly this version, and it is at least `from`,
//   3. the run it names is that app's release workflow, on that commit and that branch, not started by a pull request.
// The list is here and not in the app's repo, so a change there can't switch it off.
"use strict";
const LIST = require("../data/proven-source.json");
const parts = (v) => String(v).split(".").map(Number);
const older = (a, b) => { const [x, y] = [parts(a), parts(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };

/** Throws with the reason when it can't be confirmed. An app that isn't on the list passes. */
async function provenSource(gh, { id, stageRepo, ready, tag, log = () => {}, list = LIST }) {
  const want = Object.hasOwn(list, id) ? list[id] : null; if (!want) return null;
  const no = (why) => { throw new Error(`not signed and not published: ${why}`); };
  const version = (/v(\d+\.\d+\.\d+)$/.exec(tag) || [])[1]; if (!version) no(`${tag} is not a plain version`);
  if (older(version, want.from)) no(`version ${version} is before ${want.from}, the first one that may go out`);
  const { commit, run_id: run } = ready;
  if (!/^[0-9a-f]{40}$/.test(commit || "") || !/^\d+$/.test(String(run || ""))) no("the draft doesn't say which commit and which run made it");
  const get = async (what, url) => { const r = await gh.request("GET", url); if (r.status !== 200) no(`${what} could not be read (HTTP ${r.status})`); return r.json; };
  const main = (await get("the repository", `/repos/${stageRepo}`)).default_branch;
  const c = await get("the commit", `/repos/${stageRepo}/compare/${commit}...${encodeURIComponent(main)}`);
  if (!["ahead", "identical"].includes(c.status)) no(`commit ${commit.slice(0, 7)} is not on ${main}`);
  const f = await get(want.version_file, `/repos/${stageRepo}/contents/${want.version_file}?ref=${commit}`);
  const there = Buffer.from(String(f.content || ""), "base64").toString("utf8").trim();
  if (there !== version) no(`${want.version_file} at ${commit.slice(0, 7)} says ${there}, not ${version}`);
  const r = await get("the run", `/repos/${stageRepo}/actions/runs/${run}`);
  if (r.head_sha !== commit || r.head_branch !== main || !["push", "workflow_dispatch"].includes(r.event) || String(r.path).split("@")[0] !== want.workflow) no(`run ${run} is not ${want.workflow} on ${main} at ${commit.slice(0, 7)}`);
  log(`${id} ${tag}: made by run ${run} of ${want.workflow} from ${commit.slice(0, 7)}, which is on ${main}`);
  return { commit, run };
}
/** Said in every publisher run, so a missing permission shows long before a release needs it. */
async function canAsk(gh, { id, stageRepo, log = console.log, list = LIST }) {
  if (!Object.hasOwn(list, id)) return true;
  const bad = [];
  for (const url of [`/repos/${stageRepo}/contents/${list[id].version_file}`, `/repos/${stageRepo}/actions/runs?per_page=1`]) { const r = await gh.request("GET", url); if (r.status !== 200) bad.push(`${url} (HTTP ${r.status})`); }
  log(bad.length ? `::warning::${id}: its releases can't be proven, so none would go out: the App can't read ${bad.join(", ")}` : `${id}: its releases can be proven (commit, version and run are readable).`);
  return !bad.length;
}
module.exports = { provenSource, canAsk };
