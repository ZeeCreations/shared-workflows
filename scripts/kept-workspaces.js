#!/usr/bin/env node
// Which programs keep their workspace between builds, and could read an earlier build's test results? Which build jobs
// ignore a cancel (setup-route.js, stubbornJobs), and which runs are held up by an older one right now? (Dec 25 2026)
// Reads the workflows of every repo the publisher's App reaches, on the default branch. Read-only; prints repo, file and
// job names only. A job named here needs fresh-results or job-temp right after checkout (setup-route.js, keptJobs).
// Env: APP_TOKEN (App, ZeeCreations), VAULT_APP_TOKEN (App, AI-Vault).
"use strict";
const { reach } = require("./app-check");
const { keptJobs, stubbornJobs } = require("./setup-route");

/** Runs that wait ("pending") for an older run of the same workflow and branch, as [held, holder] pairs. Pure. */
function heldRuns(pending, active) {
  const same = (a, b) => a.workflow_id === b.workflow_id && a.head_branch === b.head_branch && a.event === b.event && a.id !== b.id;
  return pending.map((p) => [p, active.filter((a) => same(a, p) && a.id < p.id).sort((a, b) => b.id - a.id)[0]]).filter(([, a]) => a);
}

async function scan(token, { reachFn = reach } = {}) {
  const r = await reachFn(token), out = { read: 0, unread: [], kept: [], stubborn: [], held: [] };
  if (!r.ok) throw new Error(`the App's repo list could not be read (${r.why})`);
  for (const repo of r.repos.filter((x) => !x.endsWith("-releases"))) {
    const list = await r.gh.request("GET", `/repos/${repo}/contents/.github/workflows`);
    if (list.status === 404) { out.read++; continue; } // no workflows
    if (list.status !== 200) { out.unread.push(repo); continue; }
    let whole = true;
    for (const f of list.json.filter((x) => /\.ya?ml$/.test(x.name))) {
      const x = await r.gh.request("GET", `/repos/${repo}/contents/.github/workflows/${encodeURIComponent(f.name)}`);
      if (x.status !== 200 || !x.json?.content) { whole = false; continue; }
      const text = Buffer.from(x.json.content, "base64").toString("utf8");
      for (const job of keptJobs(text)) out.kept.push(`${repo}: ${job} (${f.name})`);
      for (const job of stubbornJobs(text)) out.stubborn.push(`${repo}: ${job} (${f.name})`);
    }
    const runs = async (status) => { const x = await r.gh.request("GET", `/repos/${repo}/actions/runs?per_page=100&status=${status}`); if (x.status !== 200) { whole = false; return []; } return x.json.workflow_runs || []; };
    const pending = await runs("pending");
    if (pending.length) for (const [p, a] of heldRuns(pending, [...await runs("queued"), ...await runs("in_progress")])) out.held.push(`${repo}: run ${p.id} (${p.name}, ${p.head_branch}) waits for run ${a.id} since ${p.created_at}`);
    if (whole) out.read++; else out.unread.push(repo);
  }
  return out;
}

async function main() {
  let read = 0; const kept = [], unread = [], stubborn = [], held = [];
  for (const t of [process.env.APP_TOKEN, process.env.VAULT_APP_TOKEN].filter(Boolean)) { const x = await scan(t); read += x.read; kept.push(...x.kept); unread.push(...x.unread); stubborn.push(...x.stubborn); held.push(...x.held); }
  const lines = [`Read the workflows of ${read} repos.`, ...unread.map((r) => `NOT READ ${r}`), ...kept.map((k) => `KEPT ${k}`), ...stubborn.map((k) => `IGNORES CANCEL ${k}`), ...held.map((k) => `HELD ${k}`)];
  if (!kept.length) lines.push("No job can read an earlier build's test results.");
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Kept workspaces\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  if (stubborn.length || held.length) console.log(`::warning title=Cancel::${stubborn.length} build job(s) ignore a cancel, ${held.length} run(s) wait for an older one`);
  if (kept.length || unread.length) console.log(`::warning title=Kept workspaces::${kept.length} job(s) could read an earlier build's test results, ${unread.length} repo(s) not read`);
}

module.exports = { scan, heldRuns };
if (require.main === module) main().catch((e) => { console.log(`::error::${e.message}`); process.exit(1); });
