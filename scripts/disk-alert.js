#!/usr/bin/env node
// disk-alert: one issue here lists the build machines that are low on disk or stopped reporting (Zee Dec 24 2026).
// Reads the MACHINE-CARE lines in the logs of the latest machine-care runs. Those logs are private, so only the machine
// name and its numbers come here. The issue is changed in place, assigned to nobody (it is work for Claude, never a
// Needs You item for Zee), and closes itself. Env: WATCH_TOKEN (App token, Actions: read), GITHUB_TOKEN (issues here).
"use strict";
const { client } = require("./gh-api.js");
const TITLE = "Build machines: low disk space", LABEL = "disk-alert", SILENT = 26 * 3600e3, WEEK = 7 * 24 * 3600e3;
const SOURCE = { repo: "ZeeCreations/Batcave-Security-AI", workflow: "machine-care.yml" };
// Each has a job of its own there. The other Windows runners share one job, so one of them may go days without a report.
const EXPECTED = ["Zees-MacBook-Neo", "R7-WIN11", "Alienware-R9"];

/** The report in a job's log, or null. Only known fields, each checked: the log is not trusted. */
function parse(text) {
  const m = [...String(text || "").matchAll(/MACHINE-CARE (\{[^\n]*\})/g)].pop(); if (!m) return null;
  let r; try { r = JSON.parse(m[1]); } catch { return null; }
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(r.machine || "") || !Number.isFinite(r.free_gb) || !Number.isFinite(Date.parse(r.at))) return null;
  return { machine: r.machine, at: new Date(r.at).toISOString(), free_gb: r.free_gb, freed_gb: Number(r.freed_gb) || 0, kept: Number(r.kept) || 0, low: r.low === true };
}
/** Runners of one PC share its disk: R7-WIN11-2 is R7-WIN11. */
const pcOf = (name) => name.replace(/^(R7-WIN11|Alienware-R9|LuisV-PC)-\d+$/, "$1");

async function reports(gh, { source = SOURCE } = {}) {
  const r = await gh.request("GET", `/repos/${source.repo}/actions/workflows/${source.workflow}/runs?per_page=12`);
  if (r.status !== 200) throw new Error(`the machine-care runs could not be read: HTTP ${r.status}`);
  const latest = new Map();
  for (const run of r.json.workflow_runs) {
    const jobs = await gh.request("GET", `/repos/${source.repo}/actions/runs/${run.id}/jobs?per_page=50`);
    if (jobs.status !== 200) throw new Error(`the jobs of run ${run.id} could not be read: HTTP ${jobs.status}`);
    for (const j of jobs.json.jobs.filter((x) => x.status === "completed" && x.runner_name)) {
      const got = parse(await gh.log(source.repo, j.id)); if (!got) continue;
      const pc = pcOf(got.machine), was = latest.get(pc);
      if (!was || was.at < got.at) latest.set(pc, { ...got, machine: pc, url: j.html_url });
    }
  }
  return latest;
}

/** What is wrong now. A low report older than SILENT says nothing about now, but nobody has seen room there since either: a PC
 *  that shares its job with others stays listed for a week, or until its next report. Without that, DESKTOP-ILE9VD2 (6 GB on
 *  Dec 26 2026) left the list unseen and ran full on Dec 29. Pure. */
function wrong(latest, now, expected = EXPECTED) {
  const out = [];
  for (const m of latest.values()) if (m.low && now - Date.parse(m.at) <= SILENT) out.push(`- \`${m.machine}\` has ${m.free_gb} GB free after its clean-up (${m.at.slice(0, 16)}Z). ${m.kept} known test folders were left. ${m.url}`);
  for (const m of latest.values()) { const age = now - Date.parse(m.at); if (m.low && age > SILENT && age <= WEEK && !expected.includes(m.machine)) out.push(`- \`${m.machine}\` had ${m.free_gb} GB free on ${m.at.slice(0, 16)}Z and has sent no report since. ${m.url}`); }
  for (const name of expected) { const m = latest.get(name); if (!m || now - Date.parse(m.at) > SILENT) out.push(`- \`${name}\` has sent no disk report ${m ? `since ${m.at.slice(0, 16)}Z` : "yet"}: it is off, or its line of waiting jobs is that long.`); }
  return out;
}

async function tell({ lines, latest, here, repo, run }) {
  const open = await here.request("GET", `/repos/${repo}/issues?state=open&labels=${LABEL}&per_page=20`);
  if (open.status !== 200) throw new Error(`the issues here could not be read: HTTP ${open.status}`);
  const hit = open.json.find((i) => i.title === TITLE);
  const all = [...latest.values()].sort((a, b) => a.free_gb - b.free_gb).map((m) => `| ${m.machine} | ${m.free_gb} GB | ${m.at.slice(0, 16)}Z |`).join("\n");
  const body = `${lines.join("\n")}\n\n| Machine | Free | Reported |\n| --- | --- | --- |\n${all}\n\nFor Claude, not a Needs You item for Zee: run **Machine care** in ${SOURCE.repo} with mode \`report\` to see what fills the disk, then add what a test makes to \`.github/actions/machine-care/rules.js\`.\n\nLast look: ${run}. This issue closes itself.`;
  const must = async (method, p, b) => { const r = await here.request(method, p, { body: b }); if (r.status >= 300) throw new Error(`the issue could not be changed: HTTP ${r.status}`); };
  if (!lines.length) { if (hit) await must("PATCH", `/repos/${repo}/issues/${hit.number}`, { state: "closed" }); return hit ? "closed" : "clear"; }
  if (hit) { await must("PATCH", `/repos/${repo}/issues/${hit.number}`, { body }); return "same"; }
  await must("POST", `/repos/${repo}/issues`, { title: TITLE, body, labels: [LABEL] }); return "opened";
}

/** A client that can also read a job's log. */
function reader(token) {
  const gh = client(token);
  gh.log = async (repo, id) => { // answers with a redirect to a signed address
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${id}/logs`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "zee-pipeline" } });
    if (r.status === 404 || r.status === 410) return ""; // GitHub removed the old log
    if (!r.ok) throw new Error(`the log of job ${id} could not be read: HTTP ${r.status}`);
    return r.text();
  };
  return gh;
}

async function main(e = process.env) {
  const gh = reader(e.WATCH_TOKEN), latest = await reports(gh), lines = wrong(latest, Date.now());
  for (const m of latest.values()) console.log(`${m.machine}: ${m.free_gb} GB free, ${m.freed_gb} GB freed, at ${m.at}`);
  console.log(lines.join("\n") || "every machine has room");
  if (e.DRY === "true") return;
  console.log(await tell({ lines, latest, here: client(e.GITHUB_TOKEN), repo: e.GITHUB_REPOSITORY, run: `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}` }));
}
if (require.main === module) main().catch((e) => { console.error(`disk-alert: ${e.message}`); process.exit(1); });
module.exports = { reader, parse, reports, wrong, tell, TITLE };
