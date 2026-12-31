#!/usr/bin/env node
// rest-full-pc — a build PC whose disk is full takes no builds until it has room again (Dec 31 2026: DESKTOP-ILE9VD2 had 0 GB
// free, about 10 of its 239 GB ours, and builds still landed there).
//
// How: a runner's own labels (self-hosted, Windows) can't be taken off, so the runner moves to the group "Resting", which only
// Batcave-Security-AI may use. Its machine-care job still reaches the PC every 6 hours and reports the free space, and with
// enough room the runner moves back to the default group by itself. Nothing is deleted and the runner stays registered.
// By hand: move the runner back to "Default" in the organization's runner groups, and take it out of PCS here.
//
// Env: LABELS_TOKEN (org ZeeCreations, Self-hosted runners: read and write), WATCH_TOKEN (App token, reads the reports), DRY.
"use strict";
const { client } = require("./gh-api.js");
const { reader, reports } = require("./disk-alert.js");
const ORG = "ZeeCreations", GROUP = "Resting", CARE = "Batcave-Security-AI";
const PCS = ["DESKTOP-ILE9VD2"], FULL_GB = 5, ROOM_GB = 25;

/** "rest", "work" or "" (leave it as it is: in between, or no report). Pure. */
const wants = (report) => (!report ? "" : report.free_gb < FULL_GB ? "rest" : report.free_gb >= ROOM_GB ? "work" : "");

async function restFull(e, { org = client(e.LABELS_TOKEN), watch = reader(e.WATCH_TOKEN), log = console.log, latest } = {}) {
  if (!e.LABELS_TOKEN) { log("Full PCs: LABELS_TOKEN is not set, so nothing is changed."); return []; }
  const ask = async (method, p, body, ok = []) => { const r = await org.request(method, `/orgs/${ORG}/actions/${p}`, body ? { body } : {}); if (r.status >= 300 && !ok.includes(r.status)) throw new Error(`${method} ${p}: HTTP ${r.status} ${r.json?.message || ""}`.trim()); return r.json; };
  const found = latest || await reports(watch), did = [];
  const groups = (await ask("GET", "runner-groups?per_page=100")).runner_groups, usual = groups.find((g) => g.default); let resting = groups.find((g) => g.name === GROUP);
  const inRest = resting ? (await ask("GET", `runner-groups/${resting.id}/runners?per_page=100`)).runners : [];
  const all = (await ask("GET", "runners?per_page=100")).runners;
  for (const name of PCS) {
    const report = found.get(name), want = wants(report), runner = all.find((r) => r.name === name), rests = inRest.some((r) => r.name === name);
    log(`Full PCs: ${name} ${report ? `${report.free_gb} GB free (${report.at.slice(0, 16)}Z)` : "has no report"}, ${!runner ? "not registered" : rests ? "resting" : "takes builds"}`);
    if (!runner || !want || (want === "rest") === rests) continue;
    if (e.DRY === "true") { log(`Full PCs: would let ${name} ${want}`); did.push({ name, want }); continue; }
    if (want === "rest" && !resting) {
      const repo = await watch.request("GET", `/repos/${ORG}/${CARE}`); if (repo.status !== 200) throw new Error(`${CARE} could not be read: HTTP ${repo.status}`);
      resting = await ask("POST", "runner-groups", { name: GROUP, visibility: "selected", selected_repository_ids: [repo.json.id], allows_public_repositories: false });
    }
    await ask("PUT", `runner-groups/${want === "rest" ? resting.id : usual.id}/runners/${runner.id}`);
    log(`Full PCs: ${name} ${want === "rest" ? `takes no builds until it has ${ROOM_GB} GB free` : "has room and takes builds again"}`); did.push({ name, want });
  }
  return did;
}
if (require.main === module) restFull(process.env).catch((x) => { console.error(`rest-full-pc: ${x.message}`); process.exit(1); });
module.exports = { restFull, wants, PCS, GROUP };
