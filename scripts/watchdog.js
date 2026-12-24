#!/usr/bin/env node
// watchdog — looks at every running job of every repo it may read, and flags (Zee Dec 24 2026)
//   - a step far past its usual time (twice the middle of its last good runs, and at least 5 minutes more; without
//     a history: 20 minutes), with the step and the runner;
//   - a job that no runner has taken for 20 minutes, with the labels it waits for.
// One issue here ("Test machines: a step is stuck") lists what is wrong now; it is changed, not repeated, and closed when
// all is well. Read-only everywhere else. Env: WATCH_TOKEN (App token, Actions: read), GITHUB_TOKEN (issues here).
"use strict";
const { client } = require("./gh-api.js");
const MIN = 60000; const TITLE = "Test machines: a step is stuck";
const middle = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const limitFor = (usual) => (usual == null ? 20 * MIN : Math.max(usual * 2, usual + 5 * MIN));

/** jobs of one run → what is wrong. usual(job, step) → ms or null. */
function look({ repo, run, jobs, now, usual }) {
  const out = [];
  for (const j of jobs) {
    const at = { repo, run: run.name, branch: run.head_branch, job: j.name, url: j.html_url };
    if (j.status === "queued") { const ms = now - Date.parse(j.created_at || run.created_at); if (ms > 20 * MIN) out.push({ ...at, kind: "waiting", ms, runner: (j.labels || []).join(", ") }); continue; }
    if (j.status !== "in_progress") continue;
    const s = (j.steps || []).find((x) => x.status === "in_progress"); if (!s || !s.started_at) continue;
    const u = usual(j.name, s.name); const ms = now - Date.parse(s.started_at);
    if (ms > limitFor(u)) out.push({ ...at, kind: "slow", step: s.name, ms, usual: u, runner: j.runner_name || "unknown" });
  }
  return out;
}
/** Good runs of a workflow → usual(job, step). */
function history(jobs) {
  const m = new Map();
  for (const j of jobs) for (const s of j.steps || []) { if (s.conclusion !== "success" || !s.started_at || !s.completed_at) continue; const k = `${j.name}\n${s.name}`; if (!m.has(k)) m.set(k, []); m.get(k).push(Date.parse(s.completed_at) - Date.parse(s.started_at)); }
  return (job, step) => middle(m.get(`${job}\n${step}`) || []);
}
const mins = (ms) => `${Math.round(ms / MIN)} min`;
const line = (f) => (f.kind === "waiting"
  ? `- **${f.repo}**, ${f.run}, job \`${f.job}\`: no runner has taken it for ${mins(f.ms)}. It waits for \`${f.runner}\`. ${f.url}`
  : `- **${f.repo}**, ${f.run}, step **${f.step}** on \`${f.runner}\`: ${mins(f.ms)} so far, ${f.usual == null ? "no usual time known yet" : `usually ${mins(f.usual)}`}. ${f.url}`);

async function scan({ gh, now = Date.now(), log = console.log }) {
  const list = []; for (let p = 1; p < 10; p++) { const r = await gh.request("GET", `/installation/repositories?per_page=100&page=${p}`); if (r.status !== 200) throw new Error(`repositories: HTTP ${r.status}`); list.push(...r.json.repositories); if (r.json.repositories.length < 100) break; }
  const found = []; const blind = []; let live = 0;
  for (const repo of list.filter((r) => !r.archived && !r.disabled && now - Date.parse(r.pushed_at) < 14 * 24 * 60 * MIN)) {
    const name = repo.full_name; const runs = [];
    for (const st of ["in_progress", "queued"]) { const r = await gh.request("GET", `/repos/${name}/actions/runs?status=${st}&per_page=50`); if (r.status !== 200) { blind.push(`${name} (HTTP ${r.status})`); break; } runs.push(...r.json.workflow_runs); }
    const past = new Map();
    for (const run of new Map(runs.map((r) => [r.id, r])).values()) {
      live++; const jr = await gh.request("GET", `/repos/${name}/actions/runs/${run.id}/jobs?per_page=100`); if (jr.status !== 200) { blind.push(`${name} run ${run.id}`); continue; }
      if (!past.has(run.workflow_id) && jr.json.jobs.some((j) => j.status === "in_progress")) {
        const good = await gh.request("GET", `/repos/${name}/actions/workflows/${run.workflow_id}/runs?status=success&per_page=5`); const jobs = [];
        for (const g of good.status === 200 ? good.json.workflow_runs : []) { const x = await gh.request("GET", `/repos/${name}/actions/runs/${g.id}/jobs?per_page=100`); if (x.status === 200) jobs.push(...x.json.jobs); }
        past.set(run.workflow_id, history(jobs));
      }
      found.push(...look({ repo: name, run, jobs: jr.json.jobs, now, usual: past.get(run.workflow_id) || (() => null) }));
    }
  }
  log(`${list.length} repos, ${live} running or waiting, ${found.length} flagged${blind.length ? `; could not read: ${blind.join(", ")}` : ""}`);
  return { found, blind, live };
}
/** One issue, changed in place; a comment only when something new is stuck, so nobody is told twice. */
async function report({ found, here, repo, run, log = console.log }) {
  const open = (await here.request("GET", `/repos/${repo}/issues?state=open&labels=watchdog&per_page=20`)).json || []; const hit = open.find((i) => i.title === TITLE);
  const key = (f) => `${f.url}#${f.step || "waiting"}`; const marks = found.map((f) => `<!-- at ${key(f)} -->`).join("\n");
  const body = `${found.map(line).join("\n")}\n\nLooked at by ${run}. This issue closes itself when nothing is stuck.\n${marks}`;
  if (!found.length) { if (hit) { await here.request("POST", `/repos/${repo}/issues/${hit.number}/comments`, { body: { body: `Nothing is stuck any more. ${run}` } }); await here.request("PATCH", `/repos/${repo}/issues/${hit.number}`, { body: { state: "closed" } }); } return "clear"; }
  for (const f of found) log(`::warning title=${f.step || "Waiting for a runner"}::${line(f).replace(/[*`]/g, "").slice(2)}`);
  if (!hit) { const r = await here.request("POST", `/repos/${repo}/issues`, { body: { title: TITLE, body, labels: ["watchdog"], assignees: ["arpeggi5150"] } }); if (r.status !== 201) throw new Error(`the issue could not be opened: HTTP ${r.status}`); return "opened"; }
  const fresh = found.filter((f) => !(hit.body || "").includes(`<!-- at ${key(f)} -->`)); await here.request("PATCH", `/repos/${repo}/issues/${hit.number}`, { body: { body } });
  if (fresh.length) await here.request("POST", `/repos/${repo}/issues/${hit.number}/comments`, { body: { body: `New:\n${fresh.map(line).join("\n")}` } });
  return fresh.length ? "added" : "same";
}
async function main() {
  const { found, blind, live } = await scan({ gh: client(process.env.WATCH_TOKEN) });
  if (blind.length && !live) throw new Error("the watchdog can't read any run: the App needs Actions: read");
  const e = process.env; if (e.DRY === "true") { console.log(found.map(line).join("\n") || "nothing is stuck"); return; }
  console.log(await report({ found, here: client(e.GITHUB_TOKEN), repo: e.GITHUB_REPOSITORY, run: `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}` }));
}
if (require.main === module) main().catch((e) => { console.error(`watchdog: ${e.message}`); process.exit(1); });
module.exports = { look, history, limitFor, scan, report, TITLE };
