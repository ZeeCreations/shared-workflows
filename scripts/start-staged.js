#!/usr/bin/env node
// Start the Registrar for a finished build nobody started it for (Zee hard rule, Dec 25 2026: no manual publish).
//
// A private app repo stages its release as a draft (stage-ready.json, uploaded last) and can't start anything here: on
// GitHub Free it gets no org secrets. Since the push-based Registrar (Dec 21 2026) such a draft waited for a start by
// hand or the daily run. The watchdog's workflow already looks every 10 minutes, so this looks with it, and starts
// public-registry.yml ONCE per staged build, scoped to that app and tag.
//
// Never a retry loop (locked Dec 21 2026, issue #45): "was it started?" is read from the workflow's own runs, whose
// title names the app and tag (run-name in public-registry.yml). Any run since the build was staged counts, also a
// failed one: that failure is already alerted, and the daily run is its safety net. Staging again starts again.
// Read-only apart from that start. Env: APP_TOKEN + VAULT_APP_TOKEN (GitHub shows drafts only to a token with
// Contents: write), GITHUB_TOKEN (Actions: write here), GITHUB_REPOSITORY, VAULT_DIR, DRY, ROUNDS.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { client } = require("./gh-api.js");
const { stageRepoOf, belongs, newestStaged, READY } = require("./publisher.js");
const { newestPublicRelease } = require("./public-registry.js");
const { main: rounds } = require("./watchdog.js");

const WORKFLOW = "public-registry.yml";
const MIN = 60000;
const SETTLE = 3 * MIN; // a release that starts the Registrar itself (registrar_start_key) does it within this time
const RECENT = 3 * 24 * 60 * MIN; // older drafts went through the daily run several times already

/** The title public-registry.yml gives a run (keep the two the same). Pure. */
const titleOf = (app, tag) => `Registrar: ${app || "all"}${tag ? ` ${tag}` : ""}`;

/** Did a run since the build was staged already cover it? One for this app and tag, or a full run that was not dropped. Pure. */
function started(runs, { app, tag, at }) {
  return runs.find((r) => Date.parse(r.created_at) >= at && (r.display_title === titleOf(app, tag) || r.display_title === titleOf(app)
    || ((r.event === "schedule" || r.event === "push" || r.display_title === titleOf()) && r.conclusion !== "cancelled"))) || null;
}

/** The programs that stage drafts: [{ id, m }], from the Vault's registry. */
function programs(vault) {
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const out = [];
  for (const e of registry.apps || []) {
    let m; try { m = JSON.parse(fs.readFileSync(path.join(vault, String(e.manifest_path || "")), "utf8")); } catch { continue; }
    if (e.id && stageRepoOf(m) && m.public_repo) out.push({ id: String(e.id), m });
  }
  return out;
}

/** Finished builds waiting in the app repos, newest per program, not public yet. → [{ app, tag, at }] */
async function waiting({ apps, ghFor, gh, now = Date.now(), log = console.log }) {
  const byRepo = new Map();
  for (const a of apps) { const s = stageRepoOf(a.m); byRepo.set(s, [...(byRepo.get(s) || []), a]); }
  const out = [];
  for (const [repo, mine] of byRepo) {
    try {
      const sg = ghFor(repo); if (!sg) continue;
      const r = await sg.all(`/repos/${repo}/releases`, 2);
      if (r.status === 404 || r.status === 403) continue; // the App is not on it: that app does not stage
      if (r.status !== 200) throw new Error(`releases: HTTP ${r.status}`);
      const drafts = [];
      for (const rel of r.items.filter((x) => x.draft)) {
        let a = (rel.assets || []).find((x) => x.name === READY);
        if (!a && (rel.assets || []).length >= 100) a = (await sg.all(`/repos/${repo}/releases/${rel.id}/assets`)).items.find((x) => x.name === READY);
        if (!a || a.state !== "uploaded") continue;
        const at = Date.parse(a.created_at);
        if (now - at < SETTLE || now - at > RECENT) continue;
        const b = await sg.request("GET", `/repos/${repo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true });
        if (b.status !== 200) throw new Error(`${READY} of ${rel.tag_name}: HTTP ${b.status}`);
        drafts.push({ rel, ready: JSON.parse(b.buf.toString("utf8")), at });
      }
      for (const { id, m } of mine) {
        const staged = drafts.filter((d) => belongs(d.ready, id, mine.length > 1));
        if (!staged.length) continue;
        const pub = await gh.all(`/repos/${m.public_repo}/releases`, 2);
        if (pub.status !== 200 && pub.status !== 404) throw new Error(`${m.public_repo} releases: HTTP ${pub.status}`);
        const isPublic = new Set((pub.items || []).filter((x) => !x.draft).map((x) => x.tag_name));
        const newest = pub.status === 200 ? newestPublicRelease(pub.items, m.public_repo, String(m.release?.tag_prefix || "")) : null;
        for (const d of newestStaged(staged, newest ? newest.tag_name : "").publish) {
          const tag = String(d.ready.public_tag || d.rel.tag_name);
          if (!isPublic.has(tag)) out.push({ app: id, tag, at: d.at });
        }
      }
    } catch (err) { log(`::warning title=Staged builds::${mine.map((a) => a.id).join(", ")}: ${err.message}`); }
  }
  return out;
}

/** One look: start the Registrar for every waiting build no run has covered. → the builds it started */
async function once(e = process.env, { fetchImpl, now = Date.now(), log = console.log } = {}) {
  const opts = fetchImpl ? { fetch: fetchImpl, backoffMs: [] } : {};
  const gh = client(e.APP_TOKEN, opts), vgh = e.VAULT_APP_TOKEN ? client(e.VAULT_APP_TOKEN, opts) : null, here = client(e.GITHUB_TOKEN, opts);
  const apps = programs(e.VAULT_DIR || "vault");
  const list = await waiting({ apps, gh, now, log, ghFor: (r) => (r.toLowerCase().startsWith("zeecreations/") ? gh : vgh) });
  if (!list.length) { log(`${apps.length} programs, no finished build is waiting.`); return []; }
  const since = new Date(Math.min(...list.map((x) => x.at))).toISOString().replace(/\.\d+Z$/, "Z");
  const base = `/repos/${e.GITHUB_REPOSITORY}/actions/workflows/${WORKFLOW}`, runs = [];
  for (let p = 1; p <= 10; p++) {
    const r = await here.request("GET", `${base}/runs?created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${p}`);
    if (r.status !== 200) throw new Error(`the Registrar's runs could not be read (HTTP ${r.status}); nothing started`);
    runs.push(...r.json.workflow_runs); if (r.json.workflow_runs.length < 100) break;
  }
  const out = [];
  for (const x of list) {
    const hit = started(runs, x);
    if (hit) { log(`${x.app} ${x.tag}: already handled by ${hit.html_url} (${hit.conclusion || hit.status}).`); continue; }
    if (e.DRY === "true") { log(`${x.app} ${x.tag}: would start the Registrar.`); out.push(x); continue; }
    const r = await here.request("POST", `${base}/dispatches`, { body: { ref: "main", inputs: { only: x.app, tag: x.tag } } });
    if (r.status !== 204 && r.status !== 200) { log(`::warning title=Staged builds::${x.app} ${x.tag}: the Registrar was not started (HTTP ${r.status})`); continue; }
    log(`${x.app} ${x.tag}: finished build found, Registrar started.`); out.push(x);
  }
  return out;
}

module.exports = { titleOf, started, programs, waiting, once };
if (require.main === module) rounds({ look1: (e) => once(e) }).catch((e) => { console.error(`start-staged: ${e.message}`); process.exit(1); });
