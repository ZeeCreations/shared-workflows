#!/usr/bin/env node
// lane-times — how long each lane's last releases took, measured from GitHub's own job times (Zee, Dec 25 2026: "optimize
// together, measured"). One release = every push run on main of one commit that ended with a passed registration job.
//   wall      first run created → last job done
//   waiting   the time its jobs stood ready with no free machine (added up over the jobs)
//   machine   the time its jobs held a machine (added up)
//   update    the new files installed apps fetch at most (the files named by their SHA-256 that release added), and the installers
// Nothing is estimated: what GitHub does not say is "unmeasured". Prints a table; with ISSUE set it replaces only the
// block between the two markers in that issue. Read-only everywhere else.
// Env: LANES_TOKEN (Actions: read on the lanes' repos), GITHUB_TOKEN (the issue, public releases), ISSUE, KEEP (3).
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { client } = require("./gh-api.js");
const START = "<!-- lane-times:start -->", END = "<!-- lane-times:end -->";
const ms = (a, b) => Math.max(0, Date.parse(b) - Date.parse(a));
const REGISTERED = /(^|[ /])(registered|await-registration)\b/i;

/** The runs of one commit ([{ run, jobs }]) → its release times, or null when it released nothing. A re-run (attempt > 1)
 *  is not measured: GitHub keeps only the last attempt's job times. Pure. */
function releaseOf(runs) {
  if (!runs.some(({ jobs }) => jobs.some((j) => REGISTERED.test(j.name) && j.conclusion === "success"))) return null;
  if (runs.some(({ run }) => run.run_attempt > 1)) return null;
  const jobs = runs.flatMap((r) => r.jobs).filter((j) => j.started_at && j.completed_at && j.conclusion !== "skipped");
  const from = runs.map((r) => r.run.created_at).sort()[0], to = jobs.map((j) => j.completed_at).sort().at(-1);
  const steps = jobs.flatMap((j) => (j.steps || []).filter((s) => s.started_at && s.completed_at).map((s) => ({ name: s.name, ms: ms(s.started_at, s.completed_at) })));
  return { sha: runs[0].run.head_sha, from, to, wall: ms(from, to), waiting: jobs.reduce((n, j) => n + ms(j.created_at, j.started_at), 0),
    machine: jobs.reduce((n, j) => n + ms(j.started_at, j.completed_at), 0), slowest: steps.sort((a, b) => b.ms - a.ms)[0] || null, urls: runs.map((r) => r.run.html_url) };
}
/** The public release that went out during those runs → { tag, update, installers } in bytes, or null. Pure. */
function sizesOf(t, releases) {
  const r = (releases || []).find((x) => !x.draft && x.published_at >= t.from && x.published_at <= t.to);
  if (!r) return null;
  const sum = (re) => r.assets.filter((a) => re.test(a.name)).reduce((n, a) => n + a.size, 0);
  return { tag: r.tag_name, update: sum(/^(f-)?[0-9a-f]{64}(\.bin)?$/), installers: sum(/\.(exe|dmg)$/i) };
}
const min = (n) => `${Math.round(n / 60000)} min`;
const mb = (n) => (n ? `${(n / 1e6).toFixed(1)} MB` : "unmeasured");
function row(name, t) {
  if (!t) return `| ${name} | unmeasured | | | | | |`;
  return `| ${name} | [${t.sizes?.tag || t.sha.slice(0, 7)}](${t.urls[0]}), ${t.from.slice(0, 10)} | ${min(t.wall)} | ${min(t.waiting)} | ${min(t.machine)} | ${t.slowest ? `${t.slowest.name}, ${min(t.slowest.ms)}` : "unmeasured"} | ${mb(t.sizes?.update)} / ${mb(t.sizes?.installers)} |`;
}
function table(rows) {
  return ["| Lane | Release | Start to registered | Waiting for a machine | Machine time | Slowest step | New update files / installers |", "| --- | --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}
/** The issue text with the measured block replaced (or added at the end). Pure. */
function withBlock(body, block) {
  const a = body.indexOf(START), b = body.indexOf(END), whole = `${START}\n${block}\n${END}`;
  return a >= 0 && b > a ? body.slice(0, a) + whole + body.slice(b + END.length) : `${body.trimEnd()}\n\n${whole}\n`;
}
async function laneTimes({ lane, gh, pub, publicRepo, keep }) {
  const get = async (c, p) => { const r = await c.request("GET", p); if (r.status !== 200) throw new Error(`${p.split("?")[0]}: HTTP ${r.status}`); return r.json; };
  const runs = (await get(gh, `/repos/${lane.repo}/actions/runs?event=push&branch=main&status=completed&per_page=60`)).workflow_runs;
  const releases = publicRepo ? await get(pub, `/repos/${publicRepo}/releases?per_page=30`) : [];
  const out = [];
  for (const sha of [...new Set(runs.map((r) => r.head_sha))]) {
    if (out.length >= keep) break;
    const mine = await Promise.all(runs.filter((r) => r.head_sha === sha).map(async (run) => ({ run, jobs: (await get(gh, `/repos/${lane.repo}/actions/runs/${run.id}/jobs?per_page=100`)).jobs })));
    const t = releaseOf(mine); if (t) out.push({ ...t, sizes: sizesOf(t, releases) });
  }
  return out;
}
async function main(e = process.env) {
  const { lanes, issue_title: title } = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "lanes.json"), "utf8"));
  const gh = client(e.LANES_TOKEN), pub = client(e.GITHUB_TOKEN), repo = e.GITHUB_REPOSITORY || "ZeeCreations/shared-workflows";
  const reg = await (await fetch(`https://raw.githubusercontent.com/${repo}/registry/public-registry.json`)).json();
  const rows = (await Promise.all(lanes.map(async (lane) => {
    const publicRepo = reg.apps.find((a) => a.id === lane.id)?.release?.repo;
    try { const t = await laneTimes({ lane, gh, pub, publicRepo, keep: Number(e.KEEP) || 3 }); return t.length ? t.map((x) => row(lane.name, x)) : [row(lane.name, null)]; }
    catch (x) { console.log(`::warning title=Lane times::${lane.name}: ${x.message}`); return [row(lane.name, null)]; }
  }))).flat();
  const block = `Measured ${new Date().toISOString().slice(0, 16)}Z from GitHub's job times, newest release first. A re-run release is left out.\n\n${table(rows)}`;
  console.log(block);
  if (e.ISSUE !== "true") return;
  const open = (await pub.request("GET", `/repos/${repo}/issues?state=open&labels=lane-times&per_page=20`)).json || [];
  const hit = open.find((i) => i.title === title); if (!hit) throw new Error(`no open issue "${title}"`);
  const r = await pub.request("PATCH", `/repos/${repo}/issues/${hit.number}`, { body: { body: withBlock(hit.body || "", block) } });
  if (r.status !== 200) throw new Error(`the issue could not be changed: HTTP ${r.status}`);
}
if (require.main === module) main().catch((x) => { console.error(`lane-times: ${x.message}`); process.exit(1); });
module.exports = { releaseOf, sizesOf, withBlock, row, START, END };
