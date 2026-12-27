#!/usr/bin/env node
// mac-line — urgent work goes first on the MacBook (Zee Dec 25 2026: self-learning, AI and the overall systems first,
// "unless specifically stated"; no rented Macs).
//
// Why a label: GitHub does not hand a free machine the oldest job (28 of 85 picks were, measured Dec 25 2026), so the order can't
// be set by when a job starts. Programs that are not urgent also ask for the label "mac-open". While a job of an urgent
// program waits for the Mac, the Watchdog takes that label off the Mac, so only urgent work fits; then it puts it back.
// It also keeps the labels in KEEP on their machines. No job is cancelled, and a job that already runs goes on.
//
// Env: LABELS_TOKEN (org ZeeCreations, Self-hosted runners: read and write; only this repo has it), WATCH_TOKEN (App token,
// Actions: read), DRY. Without LABELS_TOKEN nothing is changed. "node scripts/mac-line.js open" puts the label back.
"use strict";
const { client } = require("./gh-api.js");
const ORG = "ZeeCreations", OPEN = "mac-open";
/** Who goes first. A program here asks for [self-hosted, macOS] only; every other one asks for [self-hosted, macOS, mac-open]. */
const URGENT = ["BurstShot", "Software-Manager", "Master-Board", "Web-AI-Hub", "AI-Credential-Broker", "Shared-Auth-Helper", "Solution-Registry", "KiD17", "Brain-Garden", "Batcave-Security-AI"];

/** Labels that must be on a machine. Heavy Windows builds ask for sm-build; the Alienware R9 qualifies (Software-Manager run
 *  51768878831), and Zee wants them there when it has room (Dec 25 and 27 2026). GitHub then gives a build to whichever is free. */
const KEEP = { "Alienware-R9": ["sm-build"], "Alienware-R9-2": ["sm-build"] };

const names = (labels) => (labels || []).map((l) => String(l?.name || l).toLowerCase());
const isMac = (runner) => names(runner.labels).includes("macos");
/** A job that an own Mac could take right now, if it were free. */
const waitsForMac = (job, macs) => {
  const want = names(job.labels);
  return job.status === "queued" && want.includes("self-hosted") && want.includes("macos") && !want.includes(OPEN)
    && macs.some((m) => { const has = names(m.labels); return want.every((l) => has.includes(l)); });
};
/** Which Macs need the label on or off. */
const changes = (macs, urgent) => macs.filter((m) => names(m.labels).includes(OPEN) === urgent).map((m) => ({ id: m.id, name: m.name, open: !urgent }));

/** The labels in KEEP that a machine lacks. */
const missing = (runners) => runners.flatMap((r) => (KEEP[r.name] || []).filter((l) => !names(r.labels).includes(l)).map((label) => ({ id: r.id, name: r.name, label })));

async function readRunners(gh) {
  const r = await gh.request("GET", `/orgs/${ORG}/actions/runners?per_page=100`);
  if (r.status !== 200) throw new Error(`the runners could not be read: HTTP ${r.status}`);
  return r.json.runners;
}
async function setOpen(gh, { id, name, open }) {
  const url = `/orgs/${ORG}/actions/runners/${id}/labels`;
  const r = open ? await gh.request("POST", url, { body: { labels: [OPEN] } }) : await gh.request("DELETE", `${url}/${OPEN}`);
  if (r.status >= 300 && !(r.status === 404 && !open)) throw new Error(`the label on ${name} could not be changed: HTTP ${r.status}`);
}
/** Waiting Mac jobs of the urgent programs: a count per program. A program that can't be read counts as not waiting, so a
 *  bad read never keeps the others out. */
async function urgentWaiting({ gh, macs, log = console.log }) {
  const found = {};
  for (const name of URGENT) try {
    const runs = new Set();
    for (const st of ["queued", "in_progress"]) { const r = await gh.request("GET", `/repos/${ORG}/${name}/actions/runs?status=${st}&per_page=50`); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); for (const x of r.json.workflow_runs) runs.add(x.id); }
    let n = 0;
    for (const id of runs) { const r = await gh.request("GET", `/repos/${ORG}/${name}/actions/runs/${id}/jobs?per_page=100`); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); n += r.json.jobs.filter((j) => waitsForMac(j, macs)).length; }
    if (n) found[name] = n;
  } catch (x) { log(`::warning title=Mac line::${name} could not be read (${x.message}): its jobs are not put first now`); }
  return found;
}
async function macLine(e, { labels = client(e.LABELS_TOKEN), watch = client(e.WATCH_TOKEN), log = console.log } = {}) {
  if (!e.LABELS_TOKEN) { log("Mac line: LABELS_TOKEN is not set, so urgent work does not go first."); return null; }
  const runners = await readRunners(labels), macs = runners.filter(isMac);
  for (const m of missing(runners)) {
    if (e.DRY !== "true") { const r = await labels.request("POST", `/orgs/${ORG}/actions/runners/${m.id}/labels`, { body: { labels: [m.label] } }); if (r.status >= 300) { log(`::warning title=Machine labels::${m.label} could not be put on ${m.name}: HTTP ${r.status}`); continue; } }
    log(`Machine labels: ${m.label} ${e.DRY === "true" ? "is missing on" : "put on"} ${m.name}`);
  }
  if (!macs.length) { log("Mac line: no own Mac is registered."); return null; }
  const found = await urgentWaiting({ gh: watch, macs, log }), urgent = Object.keys(found).length > 0, todo = changes(macs, urgent);
  log(`Mac line: ${urgent ? `urgent work waits (${Object.entries(found).map(([k, n]) => `${k} ${n}`).join(", ")}), so only urgent work is taken` : "no urgent work waits, open to all"}${todo.length ? "" : "; no change"}`);
  if (e.DRY !== "true") for (const t of todo) { await setOpen(labels, t); log(`Mac line: ${OPEN} ${t.open ? "put on" : "taken off"} ${t.name}`); }
  return { urgent, found, todo };
}
/** Open to all again, for when the Watchdog itself stops with an error. */
async function openAll(e, { labels = client(e.LABELS_TOKEN) } = {}) {
  if (!e.LABELS_TOKEN) return;
  for (const t of changes((await readRunners(labels)).filter(isMac), false)) await setOpen(labels, t);
}
if (require.main === module) (process.argv[2] === "open" ? openAll(process.env) : macLine(process.env)).catch((e) => { console.error(`mac-line: ${e.message}`); process.exit(1); });
module.exports = { macLine, openAll, waitsForMac, changes, missing, OPEN, URGENT };
