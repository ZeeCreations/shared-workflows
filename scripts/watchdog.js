#!/usr/bin/env node
// watchdog — looks at every running job of every repo it may read, and flags (Zee Dec 24 2026)
//   - a step far past its usual time (twice the middle of its last good runs, and at least 5 minutes more; without
//     a history: 20 minutes), with the step and the runner;
//   - a job that no runner has taken for 20 minutes, with the labels it waits for.
// One issue here ("Test machines: a step is stuck") lists what is wrong now; it is changed, not repeated, and closed when
// all is well. Read-only everywhere else. Env: WATCH_TOKEN (App token, Actions: read), VAULT_WATCH_TOKEN
// (the same for AI-Vault: only its releases that wait for the Registrar are looked for), GITHUB_TOKEN (issues here).
"use strict";
const { client } = require("./gh-api.js");
const { macLine } = require("./mac-line.js");
const MIN = 60000; const TITLE = "Test machines: a step is stuck"; const VAULT = "ZeeCreations/AI-Vault";
const middle = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const limitFor = (usual) => (usual == null ? 20 * MIN : Math.max(usual * 2, usual + 5 * MIN));

/** This repo is public, and a run's name can be the title of a private program's change. Such a run is named by its workflow file only. */
const publicName = (repo, run) => (repo.private === false ? run.name : String(run.path || "a workflow").split("@")[0].split("/").pop());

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
/** The states of a run that isn't over. "pending": GitHub gives it to a whole run while one of its jobs waits for its
 *  concurrency group, also when its other jobs run. Perfect Suite 0.4.0 waited unseen like that behind the Mac build of
 *  0.3.0 (Dec 29 2026). */
const LIVE = ["in_progress", "queued", "pending"];
/** The app a job waits for the Registrar with, or "": from the job name await-registration.yml gives it. home is the app
 *  this repo builds (homes below). It is used for a caller pinned to an older await-registration.yml, whose job name has no
 *  app, and for a job in a step "Wait for the central publisher": the Registrar's run also publishes the staged draft. */
const waitsFor = (job, home = "") => {
  if (!["queued", "in_progress"].includes(job.status)) return "";
  const named = /(?:^| \/ )await-registration(?: \(([a-z0-9][a-z0-9-]{0,63})\))?$/.exec(job.name || "");
  if (named) return named[1] || home;
  return (job.steps || []).some((s) => s.status === "in_progress" && /^wait for the central publisher\b/i.test(s.name || "")) ? home : "";
};
/** What one live run waits for the Registrar with: [{ app, since }]. Besides the waiting jobs above: a finished stage
 *  (its step that uploads stage-ready.json passed) while the job that waits for the publisher has no computer yet. That
 *  job has no steps to read, and Vigil 0.6.9 sat staged for four hours behind the Mac's line (Dec 26 2026). */
function owedBy(run, jobs, home = "") {
  const owed = jobs.map((j) => ({ app: waitsFor(j, home), since: j.created_at || run.created_at })).filter((o) => o.app);
  if (owed.length || !home || run.event === "pull_request" || !jobs.some((j) => j.status === "queued")) return owed;
  const done = jobs.flatMap((j) => j.steps || []).filter((s) => s.conclusion === "success" && /\bstage-ready\b/i.test(s.name || "") && s.completed_at).map((s) => s.completed_at).sort();
  return done.length ? [{ app: home, since: done[done.length - 1] }] : [];
}
/** Public registry → Map(build repo → app id), by the <repo>-Releases name. A repo that builds several apps is left out. */
function homes(doc) {
  const m = new Map();
  for (const a of doc?.apps || []) { const r = String(a.manifest?.public_repo || a.release?.repo || ""); if (!r.endsWith("-Releases")) continue; const k = r.slice(0, -9).toLowerCase(); m.set(k, m.has(k) ? "" : a.id); }
  return m;
}
async function readHomes(repo, fetchFn = fetch) {
  try { const r = await fetchFn(`https://raw.githubusercontent.com/${repo}/registry/public-registry.json`); if (!r.ok) throw new Error(`HTTP ${r.status}`); return homes(await r.json()); }
  catch (x) { console.log(`::warning title=Registrar::the public registry could not be read (${x.message}): only jobs that name their app are seen`); return new Map(); }
}
/** Starts the Registrar once for each release that waits on it: not when a run for that app began after the job did. A run
 *  that failed is not started again; running the release's failed job again makes a new job, and so a new start. */
async function startRegistrar({ owed, here, repo, log = console.log }) {
  if (!owed.length) return [];
  const url = `/repos/${repo}/actions/workflows/public-registry.yml`;
  const r = await here.request("GET", `${url}/runs?per_page=100`); if (r.status !== 200) throw new Error(`the Registrar's runs could not be read: HTTP ${r.status}`);
  const started = [];
  for (const { app, since } of owed) {
    if (started.includes(app) || r.json.workflow_runs.some((x) => x.display_title === `Registrar: ${app}` && Date.parse(x.created_at) >= Date.parse(since))) continue;
    const s = await here.request("POST", `${url}/dispatches`, { body: { ref: "main", inputs: { only: app } } });
    if (s.status >= 300) { log(`::warning title=Registrar::not started for ${app}: HTTP ${s.status}`); continue; }
    started.push(app); log(`Registrar started for ${app}: its release waits for it.`);
  }
  return started;
}
/** The releases of one repo that wait for the Registrar (AI-Vault: a personal account, so not in the App's list above; and
 *  the quick looks, which read only the runs of one branch). */
async function waitingIn({ gh, name, home = "", branch = "" }) {
  const runs = new Map(); const owed = [];
  const get = async (path) => { const r = await gh.request("GET", `/repos/${name}/actions/${path}`); if (r.status !== 200) throw new Error(`${name}: ${path.split("?")[0]} could not be read: HTTP ${r.status}`); return r.json; };
  for (const st of LIVE) for (const r of (await get(`runs?status=${st}&per_page=100`)).workflow_runs) if (!branch || r.head_branch === branch) runs.set(r.id, r);
  for (const run of runs.values()) owed.push(...owedBy(run, (await get(`runs/${run.id}/jobs?per_page=100`)).jobs, home));
  return owed;
}
const mins = (ms) => `${Math.max(0, Math.round(ms / MIN))} min`;
const line = (f) => (f.kind === "waiting"
  ? `- **${f.repo}**, ${f.run}, job \`${f.job}\`: no runner has taken it for ${mins(f.ms)}. It waits for \`${f.runner}\`. ${f.url}`
  : `- **${f.repo}**, ${f.run}, step **${f.step}** on \`${f.runner}\`: ${mins(f.ms)} so far, ${f.usual == null ? "no usual time known yet" : `usually ${mins(f.usual)}`}. ${f.url}`);

/** What the own test machines are doing now, so a waiting job's cause can be seen. A machine that is missing here has no job: idle, or off. */
const holds = (busy) => `**Busy now**\n${busy.map((b) => `- \`${b.runner}\`: ${b.repo}, ${b.run}, step ${b.step}, job running for ${mins(b.ms)}. ${b.url}`).join("\n") || "- no test machine has a job"}`;

async function scan({ gh, now = Date.now(), log = console.log, home = new Map() }) {
  const list = []; for (let p = 1; p < 10; p++) { const r = await gh.request("GET", `/installation/repositories?per_page=100&page=${p}`); if (r.status !== 200) throw new Error(`repositories: HTTP ${r.status}`); list.push(...r.json.repositories); if (r.json.repositories.length < 100) break; }
  const found = []; const blind = []; const busy = []; const owed = []; const active = []; let live = 0;
  for (const repo of list.filter((r) => !r.archived && !r.disabled && now - Date.parse(r.pushed_at) < 14 * 24 * 60 * MIN)) {
    const name = repo.full_name; const runs = [];
    for (const st of LIVE) { const r = await gh.request("GET", `/repos/${name}/actions/runs?status=${st}&per_page=50`); if (r.status !== 200) { blind.push(`${name} (HTTP ${r.status})`); break; } runs.push(...r.json.workflow_runs); }
    const main = repo.default_branch || "main"; if (runs.some((r) => r.head_branch === main)) active.push({ name, branch: main });
    const past = new Map();
    for (const run of new Map(runs.map((r) => [r.id, { ...r, name: publicName(repo, r) }])).values()) {
      live++; const jr = await gh.request("GET", `/repos/${name}/actions/runs/${run.id}/jobs?per_page=100`); if (jr.status !== 200) { blind.push(`${name} run ${run.id}`); continue; }
      if (!past.has(run.workflow_id) && jr.json.jobs.some((j) => j.status === "in_progress")) {
        const good = await gh.request("GET", `/repos/${name}/actions/workflows/${run.workflow_id}/runs?status=success&per_page=5`); const jobs = [];
        for (const g of good.status === 200 ? good.json.workflow_runs : []) { const x = await gh.request("GET", `/repos/${name}/actions/runs/${g.id}/jobs?per_page=100`); if (x.status === 200) jobs.push(...x.json.jobs); }
        past.set(run.workflow_id, history(jobs));
      }
      for (const j of jr.json.jobs) if (j.status === "in_progress" && j.runner_name && (j.labels || []).includes("self-hosted")) { const s = (j.steps || []).find((x) => x.status === "in_progress"); busy.push({ runner: j.runner_name, repo: name, run: run.name, step: s ? s.name : j.name, ms: now - Date.parse(j.started_at), url: j.html_url }); }
      owed.push(...owedBy(run, jr.json.jobs, home.get(name.toLowerCase())));
      found.push(...look({ repo: name, run, jobs: jr.json.jobs, now, usual: past.get(run.workflow_id) || (() => null) }));
    }
  }
  log(`${list.length} repos, ${live} running or waiting, ${found.length} flagged${blind.length ? `; could not read: ${blind.join(", ")}` : ""}`);
  return { found, blind, live, busy, owed, active };
}
/** One issue, changed in place; a comment only when something new is stuck, so nobody is told twice. */
async function report({ found, busy = [], here, repo, run, log = console.log }) {
  const open = (await here.request("GET", `/repos/${repo}/issues?state=open&labels=watchdog&per_page=20`)).json || []; const hit = open.find((i) => i.title === TITLE);
  const key = (f) => `${f.url}#${f.step || "waiting"}`; const marks = found.map((f) => `<!-- at ${key(f)} -->`).join("\n");
  const body = `${found.map(line).join("\n")}\n\n${holds(busy)}\n\nLooked at by ${run}. This issue closes itself when nothing is stuck.\n${marks}`;
  if (!found.length) { if (hit) { await here.request("POST", `/repos/${repo}/issues/${hit.number}/comments`, { body: { body: `Nothing is stuck any more. ${run}` } }); await here.request("PATCH", `/repos/${repo}/issues/${hit.number}`, { body: { state: "closed" } }); } return "clear"; }
  for (const f of found) log(`::warning title=${f.step || "Waiting for a runner"}::${line(f).replace(/[*`]/g, "").slice(2)}`);
  if (!hit) { const r = await here.request("POST", `/repos/${repo}/issues`, { body: { title: TITLE, body, labels: ["watchdog"], assignees: ["arpeggi5150"] } }); if (r.status !== 201) throw new Error(`the issue could not be opened: HTTP ${r.status}`); return "opened"; }
  const fresh = found.filter((f) => !(hit.body || "").includes(`<!-- at ${key(f)} -->`)); await here.request("PATCH", `/repos/${repo}/issues/${hit.number}`, { body: { body } });
  if (fresh.length) await here.request("POST", `/repos/${repo}/issues/${hit.number}/comments`, { body: { body: `New:\n${fresh.map(line).join("\n")}` } });
  return fresh.length ? "added" : "same";
}
async function once(e) {
  const home = await readHomes(e.GITHUB_REPOSITORY);
  const { found, blind, live, busy, owed, active } = await scan({ gh: client(e.WATCH_TOKEN), home });
  // AI-Vault's trouble must not stop the look at the other repos, so it is only a warning.
  if (!e.VAULT_WATCH_TOKEN) console.log(`::warning title=Registrar::no App token for ${VAULT}: its waiting releases are not seen`);
  else try { owed.push(...await waitingIn({ gh: client(e.VAULT_WATCH_TOKEN), name: VAULT })); } catch (x) { console.log(`::warning title=Registrar::${x.message}`); }
  if (blind.length && !live) throw new Error("the watchdog can't read any run: the App needs Actions: read");
  if (e.DRY === "true") { console.log(`Releases waiting for the Registrar: ${owed.map((o) => o.app).join(", ") || "none"}\n${found.map(line).join("\n") || "nothing is stuck"}\n${holds(busy)}`); return { home, active }; }
  const here = client(e.GITHUB_TOKEN);
  try { await startRegistrar({ owed, here, repo: e.GITHUB_REPOSITORY }); } catch (x) { console.log(`::warning title=Registrar::${x.message}`); }
  console.log(await report({ found, busy, here, repo: e.GITHUB_REPOSITORY, run: `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}` }));
  return { home, active };
}
/** Between two full looks: only for releases that wait for the Registrar, and only on the main branch of repos that
 *  had a run there at the last full look (a release builds for longer than that before it waits; pull requests never release,
 *  so reading them would only use up the App's hourly calls). A build machine is held while a release waits. */
async function quick(e, { home, active }) {
  const watch = client(e.WATCH_TOKEN), owed = [];
  const places = active.map((r) => ({ ...r, gh: watch, home: home.get(r.name.toLowerCase()) }));
  if (e.VAULT_WATCH_TOKEN) places.push({ gh: client(e.VAULT_WATCH_TOKEN), name: VAULT, branch: "main" });
  for (const p of places) try { owed.push(...await waitingIn(p)); } catch (x) { console.log(`::warning title=Registrar::${x.message}`); }
  await startRegistrar({ owed, here: client(e.GITHUB_TOKEN), repo: e.GITHUB_REPOSITORY });
}
/** Urgent work first on the MacBook (mac-line.js). Its trouble must not stop the looks. */
async function macFirst(e) { try { await macLine(e); } catch (x) { console.log(`::warning title=Mac line::${x.message}`); } }
/** ROUNDS looks, 10 minutes apart, with a quick look every 2 minutes in between. One bad look is only logged; when none
 *  worked the run fails. The looks take time too, more with every repo: a round that would end past LAST isn't started, so
 *  the run always ends well inside its 55 minutes and starts the next one (Dec 28 2026: 5 rounds took 55, the chain broke). */
const LAST = 45 * MIN;
async function main({ e = process.env, look1 = once, look2 = quick, first = macFirst, clock = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const rounds = Math.max(1, Number(e.ROUNDS) || 1); let good = 0; let last; let seen = null;
  const start = clock(); let began = start; let longest = 10 * MIN;
  for (let n = 0; n < rounds; n++) {
    longest = Math.max(longest, clock() - began); began = clock();
    if (n && began - start + longest > LAST) { console.log(`${n} looks took ${mins(began - start)}: the next run goes on from here`); break; }
    if (n) for (let q = 1; q <= 5; q++) {
      await wait(2 * MIN);
      if (q < 5) await first(e);
      if (q < 5 && seen) try { await look2(e, seen); } catch (x) { console.log(`::warning title=Registrar::${x.message}`); }
    }
    console.log(`${new Date().toISOString()} look ${n + 1} of ${rounds}`);
    await first(e);
    try { seen = await look1(e) || null; good++; } catch (x) { last = x; console.log(`::warning title=Watchdog::${x.message}`); }
  }
  if (!good) throw last;
}
if (require.main === module) main().catch((e) => { console.error(`watchdog: ${e.message}`); process.exit(1); });
module.exports = { main, homes, look, history, limitFor, scan, report, waitsFor, owedBy, waitingIn, startRegistrar, TITLE };
