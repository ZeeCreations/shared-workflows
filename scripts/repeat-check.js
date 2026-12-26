#!/usr/bin/env node
// repeat-check — which programs do the same work twice on our own machines? (Zee, Dec 25 2026: "Why are we repeating any
// work anywhere?", "make sure NO programs ARE EVER doing that".)
// Reads every repo's finished jobs of the last DAYS days and adds up, per program and per kind of machine (mac, windows):
//   again      the job ran on code (the same git tree) that the same job had already passed, and that pass took at least
//              60% as long (a quick pull request check before the full suite is not the same work)
//   replaced   the job was stopped because a newer version of the change came
//   all        everything
// One issue here lists it, changed in place, closed when nothing repeats. Otherwise read-only. This repo is public: only repo, workflow file and job names are printed, never a run's title.
// Env: APP_TOKEN (App, ZeeCreations, Actions + Contents: read), VAULT_APP_TOKEN (App, AI-Vault), GITHUB_TOKEN
// (the issue; without it nothing is written), DAYS (1).
"use strict";
const fs = require("fs");
const { reach } = require("./app-check"); const { client } = require("./gh-api");
const TITLE = "Programs that do the same work twice";
const MIN = 60000;
const kindOf = (j) => { const l = (j.labels || []).map((x) => x.toLowerCase()); if (!l.includes("self-hosted")) return ""; const r = String(j.runner_name || "").toLowerCase(); return l.includes("macos") || /mac/.test(r) ? "mac" : "windows"; };
const took = (j) => (j.started_at && j.completed_at ? Math.max(0, Date.parse(j.completed_at) - Date.parse(j.started_at)) : 0);

/** Jobs of one repo, each { file, job, kind, tree, ok, cancelled, ms, start } → those that ran again on code the same job
 *  had already passed. The first pass is the real work, every later run of it a repeat. Pure. */
function repeats(jobs) {
  const passed = new Map(), out = [];
  for (const j of [...jobs].sort((a, b) => a.start - b.start)) {
    if (!j.tree) continue; const k = `${j.file}\n${j.job}\n${j.tree}`, before = passed.get(k) || 0;
    if (before >= 0.6 * j.ms && j.ms > MIN / 2) out.push(j);
    if (j.ok) passed.set(k, Math.max(before, j.ms));
  }
  return out;
}

async function readRepo(gh, repo, since) {
  const jobs = [], runs = [];
  for (let p = 1; p <= 5; p++) {
    const x = await gh.request("GET", `/repos/${repo}/actions/runs?per_page=100&page=${p}&created=%3E%3D${since}`);
    if (x.status !== 200) return null;
    runs.push(...x.json.workflow_runs); if (x.json.workflow_runs.length < 100) break;
  }
  for (const run of runs) {
    const tree = run.head_commit?.tree_id || "";
    const x = await gh.request("GET", `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100&filter=all`); if (x.status !== 200) continue;
    for (const j of x.json.jobs) {
      const kind = kindOf(j); if (!kind || !j.runner_name) continue;
      jobs.push({ repo, file: String(run.path || "").split("@")[0].split("/").pop(), job: j.name, kind, tree, ok: j.conclusion === "success", cancelled: j.conclusion === "cancelled", ms: took(j), start: Date.parse(j.started_at), wait: Math.max(0, Date.parse(j.started_at) - Date.parse(j.created_at)), run: run.id, event: run.event, runner: j.runner_name });
    }
  }
  return jobs;
}

const m = (ms) => Math.round(ms / MIN), sum = (a) => a.reduce((n, j) => n + j.ms, 0);
/** One line per program and kind of machine, the busiest first. */
function table(jobs) {
  const rows = [];
  for (const kind of ["mac", "windows"]) for (const repo of new Set(jobs.filter((j) => j.kind === kind).map((j) => j.repo))) {
    const own = jobs.filter((j) => j.kind === kind && j.repo === repo), rep = repeats(own);
    rows.push({ kind, repo, all: sum(own), again: sum(rep), replaced: sum(own.filter((j) => j.cancelled)), jobs: own.length, rep });
  }
  return rows.sort((a, b) => a.kind.localeCompare(b.kind) || b.all - a.all);
}

/** One issue, for Claude and never a question for Zee: it names the programs, and closes itself when none repeats work. */
async function report({ here, repo, again, body }) {
  const hit = ((await here.request("GET", `/repos/${repo}/issues?state=open&labels=repeat-check&per_page=20`)).json || []).find((i) => i.title === TITLE), url = `/repos/${repo}/issues`;
  if (!again) { if (hit) await here.request("PATCH", `${url}/${hit.number}`, { body: { state: "closed", body } }); return hit ? "closed" : "clear"; }
  const r = hit ? await here.request("PATCH", `${url}/${hit.number}`, { body: { body } }) : await here.request("POST", url, { body: { title: TITLE, body, labels: ["repeat-check"] } });
  if (r.status >= 300) throw new Error(`the issue could not be written: HTTP ${r.status}`); return hit ? "changed" : "opened";
}

async function main() {
  const days = Number(process.env.DAYS || 1), since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 19) + "Z";
  const jobs = [], unread = [], seen = new Set(); // both tokens reach AI-Vault: read it once
  for (const t of [process.env.APP_TOKEN, process.env.VAULT_APP_TOKEN].filter(Boolean)) {
    const r = await reach(t); if (!r.ok) throw new Error(`the App's repo list could not be read (${r.why})`);
    for (const repo of r.repos.filter((x) => !x.endsWith("-releases") && !seen.has(x))) { seen.add(repo); const j = await readRepo(r.gh, repo, since); if (j) jobs.push(...j); else unread.push(repo); }
    console.log(r.gh.rateLine());
  }
  const rows = table(jobs), lines = [`Since ${since}.`, "", "| Machine | Program | Jobs | All min | Same code again, min | Replaced by a newer version, min |", "| --- | --- | --- | --- | --- | --- |"];
  for (const kind of ["mac", "windows"]) { const k = rows.filter((r) => r.kind === kind); lines.push(`| ${kind} | **all** | ${k.reduce((n, r) => n + r.jobs, 0)} | ${m(k.reduce((n, r) => n + r.all, 0))} | ${m(k.reduce((n, r) => n + r.again, 0))} | ${m(k.reduce((n, r) => n + r.replaced, 0))} |`); }
  for (const r of rows) lines.push(`| ${r.kind} | ${r.repo.split("/")[1]} | ${r.jobs} | ${m(r.all)} | ${m(r.again)} | ${m(r.replaced)} |`);
  lines.push("", "Same code again, by job:");
  const by = new Map(); for (const j of rows.flatMap((r) => r.rep)) { const k = `${j.kind} ${j.repo.split("/")[1]} ${j.file} ${j.job.split(" (")[0]}`; by.set(k, (by.get(k) || 0) + j.ms); }
  for (const [k, v] of [...by].sort((a, b) => b[1] - a[1]).slice(0, 60)) lines.push(`- ${k}: ${m(v)} min`);
  if (unread.length) lines.push("", `Not read: ${unread.join(", ")}`);
  console.log(lines.join("\n"));
  const again = rows.reduce((n, r) => n + r.again, 0), e = process.env;
  if (e.GITHUB_TOKEN) console.log(`Issue: ${await report({ here: client(e.GITHUB_TOKEN), repo: e.GITHUB_REPOSITORY, again, body: `No program does the same work twice (Zee, Dec 25 2026). A program named here has not taken over "Build once" from the README yet, or slipped back. Fix it in that program's next pull request.\n\n${lines.join("\n")}` })}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Work done twice\n\n${lines.join("\n")}\n`);
}
module.exports = { repeats, table, kindOf, report };
if (require.main === module) main().catch((e) => { console.log(`::error::${e.message}`); process.exit(1); });
