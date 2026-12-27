#!/usr/bin/env node
// Which programs keep their workspace between builds, and could read an earlier build's test results? Which build jobs
// ignore a cancel (setup-route.js, stubbornJobs), and which runs are held up by an older one right now? (Dec 25 2026)
// Reads the workflows of every repo the publisher's App reaches, on the default branch. Read-only; prints repo, file and
// job names only. A job named here needs fresh-results or job-temp right after checkout (setup-route.js, keptJobs).
// Also: which jobs stop when GitHub's artifact storage is full, and which repos fill it (live artifacts, by repo).
// Env: APP_TOKEN (App, ZeeCreations), VAULT_APP_TOKEN (App, AI-Vault).
"use strict";
const { reach } = require("./app-check");
const { keptJobs, stubbornJobs, twiceJobs, waitingJobs, artifactJobs } = require("./setup-route");

/** Runs that wait ("pending") for an older run of the same workflow and branch, as [held, holder] pairs. Pure. */
function heldRuns(pending, active) {
  const same = (a, b) => a.workflow_id === b.workflow_id && a.head_branch === b.head_branch && a.event === b.event && a.id !== b.id;
  return pending.map((p) => [p, active.filter((a) => same(a, p) && a.id < p.id).sort((a, b) => b.id - a.id)[0]]).filter(([, a]) => a);
}

/** Live artifacts of one repo: { count, bytes, private, names: [[name without its run id or commit, bytes]] }, or null. */
async function storageOf(gh, repo) {
  const live = [];
  for (let page = 1; page <= 50; page++) {
    const x = await gh.request("GET", `/repos/${repo}/actions/artifacts?per_page=100&page=${page}`);
    if (x.status !== 200) return null;
    const list = x.json.artifacts || [];
    live.push(...list.filter((a) => !a.expired));
    if (list.length < 100) break;
  }
  if (!live.length) return { count: 0, bytes: 0, private: false, names: [] };
  const by = new Map(), info = await gh.request("GET", `/repos/${repo}`);
  for (const a of live) { const n = a.name.replace(/[-_]?(?:[0-9a-f]{40}|\d{6,})/g, ""); by.set(n, (by.get(n) || 0) + a.size_in_bytes); }
  return { count: live.length, bytes: live.reduce((n, a) => n + a.size_in_bytes, 0), private: info.json?.private !== false, names: [...by].sort((a, b) => b[1] - a[1]) };
}

async function scan(token, { reachFn = reach, seen = new Set() } = {}) {
  const r = await reachFn(token), out = { read: 0, unread: [], kept: [], stubborn: [], twice: [], waiting: [], held: [], quota: [], storage: [] };
  if (!r.ok) throw new Error(`the App's repo list could not be read (${r.why})`);
  for (const repo of r.repos.filter((x) => !x.endsWith("-releases"))) {
    if (seen.has(repo)) continue; // both tokens reach AI-Vault
    seen.add(repo);
    const list = await r.gh.request("GET", `/repos/${repo}/contents/.github/workflows`);
    if (list.status === 404) { out.read++; continue; } // no workflows
    if (list.status !== 200) { out.unread.push(repo); continue; }
    let whole = true;
    for (const f of list.json.filter((x) => /\.ya?ml$/.test(x.name))) {
      const x = await r.gh.request("GET", `/repos/${repo}/contents/.github/workflows/${encodeURIComponent(f.name)}`);
      if (x.status !== 200 || !x.json?.content) { whole = false; continue; }
      const text = Buffer.from(x.json.content, "base64").toString("utf8");
      for (const job of keptJobs(text)) out.kept.push(`${repo}: ${job} (${f.name})`);
      for (const [job, kind] of artifactJobs(text)) out.quota.push(`${repo}: ${job} (${f.name}, ${kind})`);
      for (const job of twiceJobs(text)) out.twice.push(`${repo}: ${job} (${f.name})`);
      for (const job of waitingJobs(text)) out.waiting.push(`${repo}: ${job} (${f.name})`);
      for (const job of stubbornJobs(text)) out.stubborn.push(`${repo}: ${job} (${f.name})`);
    }
    const used = await storageOf(r.gh, repo); if (!used) whole = false; else if (used.count) out.storage.push([repo, used]);
    const runs = async (status) => { const x = await r.gh.request("GET", `/repos/${repo}/actions/runs?per_page=100&status=${status}`); if (x.status !== 200) { whole = false; return []; } return x.json.workflow_runs || []; };
    const pending = await runs("pending");
    if (pending.length) for (const [p, a] of heldRuns(pending, [...await runs("queued"), ...await runs("in_progress")])) out.held.push(`${repo}: run ${p.id} (${p.name}, ${p.head_branch}) waits for run ${a.id} since ${p.created_at}`);
    if (whole) out.read++; else out.unread.push(repo);
  }
  return out;
}

async function main() {
  let read = 0; const seen = new Set(), kept = [], unread = [], stubborn = [], twice = [], waiting = [], held = [], quota = [], storage = [];
  for (const t of [process.env.APP_TOKEN, process.env.VAULT_APP_TOKEN].filter(Boolean)) { const x = await scan(t, { seen }); read += x.read; kept.push(...x.kept); unread.push(...x.unread); stubborn.push(...x.stubborn); twice.push(...x.twice); waiting.push(...x.waiting); held.push(...x.held); quota.push(...x.quota); storage.push(...x.storage); }
  const lines = [`Read the workflows of ${read} repos.`, ...unread.map((r) => `NOT READ ${r}`), ...kept.map((k) => `KEPT ${k}`), ...stubborn.map((k) => `IGNORES CANCEL ${k}`), ...twice.map((k) => `WORKS TWICE ${k}`), ...waiting.map((k) => `WINDOWS WAITS FOR THE MAC ${k}`), ...held.map((k) => `HELD ${k}`)];
  const mb = (n) => `${(n / 1e6).toFixed(1)} MB`, priv = storage.filter(([, u]) => u.private);
  lines.push(...quota.map((k) => `STOPS WHEN STORAGE IS FULL ${k}`));
  lines.push(`Artifact storage in private repos: ${mb(priv.reduce((n, [, u]) => n + u.bytes, 0))} live`);
  for (const [repo, u] of storage.sort((a, b) => b[1].bytes - a[1].bytes)) lines.push(`STORAGE ${repo}${u.private ? "" : " (public, free)"}: ${u.count} artifact(s), ${mb(u.bytes)}: ${u.names.slice(0, 4).map(([n, b]) => `${n} ${mb(b)}`).join(", ")}`);
  if (!kept.length) lines.push("No job can read an earlier build's test results.");
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Kept workspaces\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  if (twice.length) console.log(`::warning title=Build once::${twice.length} build job(s) repeat on the merge what the pull request already did`);
  if (stubborn.length || held.length) console.log(`::warning title=Cancel::${stubborn.length} build job(s) ignore a cancel, ${held.length} run(s) wait for an older one`);
  if (kept.length || unread.length) console.log(`::warning title=Kept workspaces::${kept.length} job(s) could read an earlier build's test results, ${unread.length} repo(s) not read`);
}

module.exports = { scan, heldRuns, storageOf };
if (require.main === module) main().catch((e) => { console.log(`::error::${e.message}`); process.exit(1); });
