// merge-bot — the central merge bot (brief Zee Dec 20 2026, Gemini pre-audit must-fixes; record: issue #31).
//
// Merges one queued pull request per managed repo per run, only when every gate passes at merge time. The gates are
// pure functions (tested in tests/merge-bot.test.js); run() strings them together over the GitHub API.
// It never checks out or runs pull request code: it reads metadata and checks, and calls the merge API.
//
//   node scripts/merge-bot.js repos            → JSON list of managed repos (never shared-workflows) for the matrix
//   node scripts/merge-bot.js run <owner/repo>  → evaluate (and in live mode merge) that repo's queue
// Env: BOT_TOKEN (App token scoped to that one repo), CONTROL_TOKEN (reads the kill-switch issues of shared-workflows),
//      AUDIT_TOKEN (writes the audit ledger, live mode only), MERGE_BOT_CONFIG (default merge-bot/config.json).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const OK = (extra = {}) => ({ ok: true, ...extra });
const STOP = (kind, reason, extra = {}) => ({ ok: false, kind, reason, ...extra }); // kind: block | wait | skip

// ---------- config ----------

function validateConfig(cfg) {
  const errs = [];
  if (!["dry-run", "live"].includes(cfg.mode)) errs.push(`mode must be "dry-run" or "live", not ${JSON.stringify(cfg.mode)}`);
  if (typeof cfg.kill_switch !== "boolean") errs.push("kill_switch must be true or false");
  for (const k of ["kill_label", "queue_label", "hold_label", "org", "self_repo"]) if (!cfg[k] || typeof cfg[k] !== "string") errs.push(`${k} is missing`);
  if (!Array.isArray(cfg.queue_actors) || !cfg.queue_actors.length) errs.push("queue_actors must name at least one login");
  if (!(Number(cfg.rate?.reserve) > 0)) errs.push("rate.reserve must be a positive number");
  if (cfg.mode === "live" && !cfg.audit?.store) errs.push("live mode needs audit.store (the append-only audit ledger)");
  if (cfg.audit?.store && !(cfg.audit.store.type === "github-contents" && /^[^/]+\/[^/]+$/.test(cfg.audit.store.repo || "") && cfg.audit.store.path)) errs.push("audit.store must be { type: github-contents, repo, path (a folder) }");
  for (const [repo, rc] of Object.entries(cfg.repos || {})) {
    if (!repo.startsWith(`${cfg.org}/`)) errs.push(`${repo}: not in ${cfg.org}`);
    if (!Array.isArray(rc.allowed_bases) || !rc.allowed_bases.length) errs.push(`${repo}: allowed_bases is empty`);
    if (rc.merge_method && !["squash", "merge", "rebase"].includes(rc.merge_method)) errs.push(`${repo}: merge_method ${rc.merge_method}`);
    for (const c of rc.required_checks || []) {
      const isRun = c.name && c.app_slug && Number.isInteger(c.app_id);
      const isStatus = c.status && c.creator;
      if (!isRun && !isStatus) errs.push(`${repo}: required check ${JSON.stringify(c)} needs name + app_slug + app_id, or status + creator`);
    }
    const forMac = (rc.required_checks || []).filter((c) => c.platform === "mac");
    if ((rc.required_checks || []).some((c) => c.platform && !["mac", "windows"].includes(c.platform))) errs.push(`${repo}: a required check's platform is "mac" or "windows"`);
    if (forMac.length && !rc.required_checks.some((c) => c.platform === "windows")) errs.push(`${repo}: a check for the Mac may come later only beside a required check with platform "windows"`);
    if (rc.duplicate_checks && !["block", "latest-completed", "all-success"].includes(rc.duplicate_checks)) errs.push(`${repo}: duplicate_checks ${rc.duplicate_checks}`);
  }
  return errs;
}

function loadConfig(file = process.env.MERGE_BOT_CONFIG || path.join(__dirname, "..", "merge-bot", "config.json")) {
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const errs = validateConfig(cfg);
  if (errs.length) throw new Error(`merge-bot config is not valid (nothing merged):\n- ${errs.join("\n- ")}`);
  return cfg;
}

const lc = (s) => String(s || "").toLowerCase();
const sameRepo = (a, b) => lc(a) === lc(b);

/** The repos the bot may touch: listed in config, in the org, never shared-workflows itself. */
function managedRepos(cfg) {
  return Object.keys(cfg.repos || {}).filter((r) => !sameRepo(r, cfg.self_repo) && lc(r).startsWith(`${lc(cfg.org)}/`));
}

// ---------- Merge-After ----------

const MERGE_AFTER = /^Merge-After: ([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9][0-9]{0,6})$/;

/** Predecessor marker in a PR body. One predecessor at most; anything odd fails closed. */
function parseMergeAfter(body, { org, self }) {
  const lines = String(body || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => /merge[-_ ]?after/i.test(l)); // anywhere on the line: a decorated marker must not fail open
  if (!lines.length) return OK({ ref: null });
  const refs = [];
  for (const l of lines) {
    const m = MERGE_AFTER.exec(l);
    if (!m) return STOP("block", `malformed Merge-After line (expected exactly "Merge-After: ${org}/<repo>#<number>" on its own line)`);
    if (lc(m[1]) !== lc(org)) return STOP("block", `Merge-After points outside ${org}: ${m[1]}/${m[2]}#${m[3]}`);
    refs.push({ repo: `${m[1]}/${m[2]}`, number: Number(m[3]) });
  }
  const uniq = [...new Set(refs.map((r) => `${lc(r.repo)}#${r.number}`))];
  if (uniq.length > 1) return STOP("block", `more than one Merge-After predecessor: ${uniq.join(", ")}`);
  const ref = refs[0];
  if (self && sameRepo(ref.repo, self.repo) && ref.number === self.number) return STOP("block", "Merge-After points at the pull request itself (circular)");
  return OK({ ref });
}

/**
 * Walk the Merge-After chain from the PR. getPr(repo, n) → PR object or null. The direct predecessor must be merged;
 * an open one means wait; closed-not-merged, unreadable, circular or too deep means block.
 */
async function predecessorGate(pr, cfg, getPr, maxDepth = 20) {
  const self = { repo: pr.base.repo.full_name, number: pr.number };
  const first = parseMergeAfter(pr.body, { org: cfg.org, self });
  if (!first.ok) return first;
  if (!first.ref) return OK({ predecessor: null });
  const seen = new Set([`${lc(self.repo)}#${self.number}`]);
  let ref = first.ref, direct = null;
  for (let depth = 0; ref; depth++) {
    const key = `${lc(ref.repo)}#${ref.number}`;
    if (seen.has(key)) return STOP("block", `circular Merge-After chain through ${ref.repo}#${ref.number}`);
    if (depth >= maxDepth) return STOP("block", `Merge-After chain deeper than ${maxDepth}`);
    seen.add(key);
    let p;
    try { p = await getPr(ref.repo, ref.number); } catch (e) { p = null; }
    if (!p) return STOP("block", `predecessor ${ref.repo}#${ref.number} could not be read`);
    if (!direct) direct = { repo: ref.repo, number: ref.number, merged: p.merged === true, state: p.state };
    if (p.merged === true) break; // a merged link ends the chain: what came before it already landed
    if (p.state === "closed") return STOP("block", `predecessor ${ref.repo}#${ref.number} was closed without merging`);
    const next = parseMergeAfter(p.body, { org: cfg.org, self: { repo: ref.repo, number: ref.number } });
    if (!next.ok) return STOP("block", `predecessor ${ref.repo}#${ref.number}: ${next.reason}`);
    ref = next.ref;
  }
  if (direct.merged) return OK({ predecessor: direct });
  return STOP("wait", `waiting for predecessor ${direct.repo}#${direct.number} to merge`, { predecessor: direct });
}

// ---------- queue label ----------

const HEAD_EVENTS = new Set(["committed", "head_ref_force_pushed", "head_ref_restored", "reopened"]);

/**
 * Is the queue label valid? Timeline items in GitHub's order. The latest queue label from an allowlisted actor must
 * come after the last head change, with no removal after it, and the head commit's date must not be after it.
 */
function queueGate(pr, timeline, cfg) {
  const label = cfg.queue_label;
  if (!(pr.labels || []).some((l) => l.name === label)) return STOP("skip", `no ${label} label`);
  const actors = new Set(cfg.queue_actors.map(lc));
  let lastHead = -1, lastQueue = -1, lastRemove = -1, lastCommit = null, foreignQueue = null;
  timeline.forEach((ev, i) => {
    if (HEAD_EVENTS.has(ev.event)) { lastHead = i; if (ev.event === "committed") lastCommit = ev; }
    if (ev.event === "labeled" && ev.label?.name === label) {
      if (actors.has(lc(ev.actor?.login))) lastQueue = i; else foreignQueue = ev.actor?.login || "unknown";
    }
    if (ev.event === "unlabeled" && ev.label?.name === label) lastRemove = i;
  });
  if (lastQueue < 0) return STOP("block", foreignQueue ? `${label} was added by ${foreignQueue}, who is not in queue_actors` : `${label} label has no labeled event from an allowed actor`);
  if (lastRemove > lastQueue) return STOP("block", `${label} was removed after the last allowed queue event`);
  if (lastHead > lastQueue) return STOP("block", `a push came after ${label} was added: re-queue the new head`);
  if (lastHead >= 0 && timeline[lastHead].event === "committed" && timeline[lastHead].sha !== pr.head.sha) return STOP("wait", `timeline's last commit ${String(timeline[lastHead].sha).slice(0, 7)} is not head ${pr.head.sha.slice(0, 7)}; try next run`);
  const q = timeline[lastQueue];
  const commitDate = lastCommit?.committer?.date ? Date.parse(lastCommit.committer.date) : null;
  if (commitDate && Date.parse(q.created_at) < commitDate) return STOP("block", `head commit is dated after ${label} was added: re-queue`);
  return OK({ queued_by: q.actor.login, queued_at: q.created_at });
}

/**
 * Server-side proof that the head was pushed before the label: the branch's latest push activity (GitHub's own
 * timestamp, which the pusher cannot set) must be the head SHA and must be older than the queue label.
 */
const PUSH_TYPES = new Set(["push", "force_push", "branch_creation"]);
function pushGate(pr, activity, queuedAt) {
  const last = activity[0]; // newest activity of any type on the head branch
  if (!last) return STOP("wait", "no push activity for the head branch yet");
  if (!PUSH_TYPES.has(last.activity_type)) return STOP("block", `latest activity on ${pr.head.ref} is ${last.activity_type}, not a push`);
  if (last.after !== pr.head.sha) return STOP("block", `latest push on ${pr.head.ref} is ${String(last.after).slice(0, 7)}, not head ${pr.head.sha.slice(0, 7)}: re-queue after the last push`);
  if (Date.parse(last.timestamp) >= Date.parse(queuedAt)) return STOP("block", "head was pushed after the queue label: re-queue the new head");
  return OK({ pushed_at: last.timestamp });
}

// ---------- pull request state ----------

function prGate(pr, cfg, rc) {
  if (pr.state !== "open") return STOP("skip", `pull request is ${pr.state}`);
  if (pr.draft) return STOP("skip", "draft");
  if (!pr.head?.repo || !sameRepo(pr.head.repo.full_name, pr.base.repo.full_name)) return STOP("block", "fork pull requests are refused");
  if ((pr.labels || []).some((l) => l.name === cfg.hold_label)) return STOP("skip", `${cfg.hold_label} label`);
  if (!rc.allowed_bases.includes(pr.base.ref)) return STOP("block", `base ${pr.base.ref} is not an allowed base (${rc.allowed_bases.join(", ")})`);
  return OK();
}

/** Names of the required checks that may still be open at the merge: the Mac's, beside Windows' (README, "Windows never waits for the Mac"). */
const macChecks = (rc) => (rc?.required_checks || []).filter((c) => c.platform === "mac" && c.name).map((c) => c.name);

function mergeableGate(pr, rc) {
  if (pr.mergeable === null || pr.mergeable === undefined) return STOP("wait", "GitHub has not worked out mergeability yet (mergeable: null)");
  if (pr.mergeable_state === "unknown") return STOP("wait", "mergeable_state unknown");
  if (pr.mergeable === false || pr.mergeable_state === "dirty") return STOP("block", "merge conflict");
  if (pr.mergeable_state === "unstable" && macChecks(rc).length) return OK({ unstable: true }); // a check is open or red: restGate says which
  if (pr.mergeable_state !== "clean") return STOP("block", `mergeable_state is ${pr.mergeable_state}, not clean`);
  return OK();
}

// ---------- changed files ----------

/** Workflow or CI changes can rewrite the very checks that gate them: never bot-merged (Claude merges those by hand). */
function filesGate(files) {
  const touched = files.filter((f) => [f.filename, f.previous_filename].some((n) => n && /^\.github\//.test(n)));
  if (touched.length) return STOP("block", `changes .github/ (${touched.length} file(s)): workflow changes are merged by hand, never by the bot`);
  return OK();
}

/** Docs-only needs every file added or modified (no renames or deletions) and matching the docs paths. */
function docsOnly(files, globs) {
  return globs.length > 0 && files.length > 0 && files.every((f) => ["added", "modified"].includes(f.status) && !f.previous_filename && matchesAny(f.filename, globs));
}

// ---------- checks ----------

function globRe(g) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") { re += ".*"; i++; if (g[i + 1] === "/") i++; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
const matchesAny = (file, globs) => globs.some((g) => globRe(g).test(file));

/**
 * Required checks on the exact head SHA. runs = check runs for the head; statuses = commit statuses (latest first);
 * files = changed file names (for the docs-only policy).
 */
const notRed = (r) => r.status !== "completed" || ["success", "neutral", "skipped"].includes(r.conclusion);
/** For a pull request GitHub calls unstable: only the Mac's checks may be the reason, and only because they are not done. */
function restGate({ headSha, runs, rc }) {
  const mac = new Set(macChecks(rc)); const mine = runs.filter((r) => r.head_sha === headSha);
  const red = mine.find((r) => !notRed(r)); if (red) return STOP("block", `check "${red.name}" concluded ${red.conclusion}`);
  const open = mine.find((r) => r.status !== "completed" && !mac.has(r.name)); if (open) return STOP("wait", `check "${open.name}" is ${open.status}`);
  if (!mine.some((r) => r.status !== "completed")) return STOP("block", "mergeable_state is unstable, and no open Mac check explains it");
  return OK();
}

function checksGate({ headSha, runs, statuses, files, rc }) {
  const req = rc.required_checks || [];
  if (!req.length) {
    const docs = rc.docs_only_paths || [];
    if (docsOnly(files, docs)) return OK({ checks: [], policy: "docs-only" });
    return STOP("block", "no required checks configured for this repo, and not a docs-only change (fail closed)");
  }
  const seen = [];
  for (const c of req) {
    if (c.status) {
      const same = statuses.filter((s) => s.context === c.status);
      if (same.some((s) => lc(s.creator?.login) !== lc(c.creator))) return STOP("block", `status "${c.status}" posted by someone other than ${c.creator} (spoofed)`);
      const latest = same[0];
      if (!latest) return STOP("wait", `required status "${c.status}" not reported yet`);
      if (latest.state === "pending") return STOP("wait", `required status "${c.status}" pending`);
      if (latest.state !== "success") return STOP("block", `required status "${c.status}" is ${latest.state}`);
      seen.push({ status: c.status, state: latest.state });
      continue;
    }
    const same = runs.filter((r) => r.name === c.name);
    const wrong = same.filter((r) => r.app?.slug !== c.app_slug || r.app?.id !== c.app_id);
    if (wrong.length) return STOP("block", `check "${c.name}" also reported by ${wrong.map((r) => `${r.app?.slug}(${r.app?.id})`).join(", ")}, not only ${c.app_slug}(${c.app_id}) (spoofed)`);
    let mine = same.filter((r) => r.head_sha === headSha);
    if (mine.length !== same.length) return STOP("block", `check "${c.name}" has runs for another commit`);
    // Zee, Dec 26 2026: a waiting Mac never holds Windows back. Open is fine, red is not.
    if (c.platform === "mac" && mine.every(notRed) && (!mine.length || mine.some((r) => r.status !== "completed"))) { seen.push({ name: c.name, app: c.app_slug, conclusion: null, later: "the Mac's check comes later" }); continue; }
    if (!mine.length) return STOP("wait", `required check "${c.name}" has not started on ${headSha.slice(0, 7)}`);
    if (mine.length > 1 && rc.duplicate_checks === "all-success") {
      // e.g. one run from the push event and one from pull_request: every one must have passed
      if (mine.some((r) => r.status !== "completed")) return STOP("wait", `a run of "${c.name}" is still going`);
      const bad = mine.find((r) => r.conclusion !== "success");
      if (bad) return STOP("block", `required check "${c.name}" (one of ${mine.length} runs) concluded ${bad.conclusion}`);
      seen.push({ name: c.name, app: c.app_slug, ids: mine.map((r) => r.id), conclusion: "success" });
      continue;
    }
    if (mine.length > 1) {
      if (rc.duplicate_checks !== "latest-completed") return STOP("block", `${mine.length} runs of "${c.name}" on the same commit (ambiguous)`);
      const done = mine.filter((r) => r.status === "completed").sort((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at));
      if (mine.some((r) => r.status !== "completed")) return STOP("wait", `a run of "${c.name}" is still going`);
      mine = [done[0]];
    }
    const r = mine[0];
    if (r.status !== "completed") return STOP("wait", `required check "${c.name}" is ${r.status}`);
    if (r.conclusion !== "success") return STOP("block", `required check "${c.name}" concluded ${r.conclusion}`);
    seen.push({ name: c.name, app: c.app_slug, id: r.id, conclusion: r.conclusion });
  }
  return OK({ checks: seen });
}

// ---------- kill switch / rate ----------

class RateStop extends Error {}

function guardRate(gh, reserve) {
  const request = async (method, url, opts) => {
    const r = await gh.request(method, url, opts);
    if (gh.rate.remaining != null && gh.rate.remaining < reserve) throw new RateStop(`rate reserve reached: ${gh.rate.remaining} calls left (< ${reserve} kept for the publisher), resets ${gh.rate.reset ? new Date(gh.rate.reset * 1000).toISOString() : "unknown"}`);
    if (r.status === 429 || (r.status === 403 && /rate limit/i.test(r.text || ""))) throw new RateStop(`HTTP ${r.status} rate limit on ${method} ${url}: stopping this repo`);
    return r;
  };
  /** Every page; key = the array's field when the endpoint wraps it (check-runs). */
  const all = async (url, max = 20, key = null) => {
    const out = [];
    for (let p = 1; p <= max; p++) {
      const r = await request("GET", `${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${p}`);
      if (r.status !== 200) return { status: r.status, items: out };
      const arr = key ? r.json[key] : r.json;
      out.push(...arr);
      if (arr.length < 100) return { status: 200, items: out };
    }
    return { status: 0, items: out, reason: `more than ${max} pages` };
  };
  return { request, all, rate: gh.rate, rateLine: gh.rateLine };
}

/** Kill switch: config flag, or an open issue in shared-workflows with the kill label. Unreadable means stopped. */
async function killSwitch(cfg, control) {
  if (cfg.kill_switch) return { on: true, why: "kill_switch is true in merge-bot/config.json" };
  const r = await control.request("GET", `/repos/${cfg.self_repo}/issues?state=open&labels=${encodeURIComponent(cfg.kill_label)}&per_page=1`);
  if (r.status !== 200) return { on: true, why: `kill switch could not be read (HTTP ${r.status}): treated as on` };
  if (r.json.length) return { on: true, why: `open issue #${r.json[0].number} has the ${cfg.kill_label} label` };
  return { on: false };
}

// ---------- audit ----------

/**
 * Audit ledger in a private repo: one create-only file per record (PUT without sha, so an existing record can never
 * be overwritten through this path), named by time, repo, PR and a hash of the record.
 */
function contentsAudit(gh, store) {
  const crypto = require("node:crypto");
  return {
    async append(rec) {
      const body = JSON.stringify(rec) + "\n";
      const h = crypto.createHash("sha256").update(body).digest("hex").slice(0, 16);
      const ts = String(rec.ts || new Date().toISOString()).replace(/[:.]/g, "-");
      const file = `${store.path.replace(/\/$/, "")}/${ts.slice(0, 10)}/${ts}-${rec.repo.split("/")[1]}-${rec.pr ?? "repo"}-${h}.json`;
      const put = await gh.request("PUT", `/repos/${store.repo}/contents/${file}`, { body: { message: `audit: ${rec.repo}#${rec.pr ?? "-"} ${rec.decision}`, content: Buffer.from(body).toString("base64") } });
      if (put.status !== 201) throw new Error(`audit write HTTP ${put.status} (${file})`);
    },
  };
}

/** Dry-run ledger: run summary + a local JSONL file. Never accepted in live mode. */
function localAudit(file = "merge-bot-audit.jsonl") {
  return { local: true, async append(rec) { fs.appendFileSync(file, JSON.stringify(rec) + "\n"); } };
}

// ---------- one repo ----------

/**
 * Evaluate one repo's queue and merge at most one pull request. deps: { cfg, gh (repo-scoped), control, audit, now, log }.
 * Returns { repo, results: [{ pr, decision, reason, ... }] }.
 */
async function runRepo(repo, deps) {
  const { cfg, control, audit, log = console.log } = deps;
  const now = deps.now || (() => new Date().toISOString());
  const results = [];
  const record = async (rec) => { const full = { ts: now(), repo, mode: cfg.mode, ...rec }; await audit.append(full); results.push(full); return full; };

  if (sameRepo(repo, cfg.self_repo)) { await record({ pr: null, decision: "refused", reason: "the bot never merges into shared-workflows itself" }); return { repo, results }; }
  const rc = Object.entries(cfg.repos || {}).find(([k]) => sameRepo(k, repo))?.[1];
  if (!rc) { log(`${repo}: not in the managed-repo allowlist; ignored`); return { repo, results }; }
  if (cfg.mode === "live" && audit.local) throw new Error("live mode needs the real audit ledger");

  const gh = guardRate(deps.gh, cfg.rate.reserve);
  try {
    const ks = await killSwitch(cfg, control);
    if (ks.on) { await record({ pr: null, decision: "stopped", reason: `kill switch: ${ks.why}` }); return { repo, results }; }

    // Open pull requests (Pull requests: read is enough; no Issues permission needed), queued ones by number.
    let list = await gh.all(`/repos/${repo}/pulls?state=open&sort=created&direction=asc`, 10);
    if (list.status === 404) { log(`${repo}: HTTP 404 listing pull requests with a fresh token; retrying once in 5 s`); await (deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))))(5000); list = await gh.all(`/repos/${repo}/pulls?state=open&sort=created&direction=asc`, 10); }
    if (list.status !== 200) throw new Error(`listing open pull requests: HTTP ${list.status}`);
    const queued = list.items.filter((p) => (p.labels || []).some((l) => l.name === cfg.queue_label)).map((p) => p.number).sort((a, b) => a - b);
    if (!queued.length) log(`${repo}: queue empty`);

    const getPr = async (r, n) => { const x = await gh.request("GET", `/repos/${r}/pulls/${n}`); return x.status === 200 ? x.json : null; };

    for (const n of queued) {
      const pr = await getPr(repo, n);
      if (!pr) { await record({ pr: n, decision: "blocked", reason: "pull request could not be read" }); continue; }
      const base = { pr: n, head_sha: pr.head.sha };
      const g1 = prGate(pr, cfg, rc);
      if (!g1.ok) { await record({ ...base, decision: g1.kind === "skip" ? "skipped" : "blocked", reason: g1.reason }); continue; }
      const tl = await gh.all(`/repos/${repo}/issues/${n}/timeline`, 10);
      if (tl.status !== 200) { await record({ ...base, decision: "blocked", reason: `timeline HTTP ${tl.status}` }); continue; }
      const q = queueGate(pr, tl.items, cfg);
      if (!q.ok) { await record({ ...base, decision: q.kind === "wait" ? "waiting" : q.kind === "skip" ? "skipped" : "blocked", reason: q.reason }); continue; }
      const act = await gh.request("GET", `/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${pr.head.ref}`)}&direction=desc&per_page=1`); // a branch's first push is "branch_creation", so no type filter
      if (act.status !== 200) { await record({ ...base, decision: "blocked", reason: `push activity could not be read (HTTP ${act.status})` }); continue; }
      const pg = pushGate(pr, act.json, q.queued_at);
      if (!pg.ok) { await record({ ...base, decision: pg.kind === "wait" ? "waiting" : "blocked", reason: pg.reason }); continue; }
      const m = mergeableGate(pr, rc);
      if (!m.ok) { await record({ ...base, decision: m.kind === "wait" ? "waiting" : "blocked", reason: m.reason, queued_by: q.queued_by }); continue; }
      const p = await predecessorGate(pr, cfg, getPr);
      if (!p.ok) { await record({ ...base, decision: p.kind === "wait" ? "waiting" : "blocked", reason: p.reason, predecessor: p.predecessor || null }); continue; }
      const runs = await gh.all(`/repos/${repo}/commits/${pr.head.sha}/check-runs?filter=latest`, 5, "check_runs"); // latest per suite: a re-run replaces its failed try
      // Legacy statuses only when the repo's config asks for one (needs the App's "Commit statuses: read").
      const st = (rc.required_checks || []).some((x) => x.status) ? await gh.request("GET", `/repos/${repo}/commits/${pr.head.sha}/statuses?per_page=100`) : { status: 200, json: [] };
      const files = await gh.all(`/repos/${repo}/pulls/${n}/files`, 30);
      if (runs.status !== 200 || st.status !== 200 || files.status !== 200) { await record({ ...base, decision: "blocked", reason: "checks or files could not be read" }); continue; }
      const fg = filesGate(files.items);
      if (!fg.ok) { await record({ ...base, decision: "blocked", reason: fg.reason }); continue; }
      const c = checksGate({ headSha: pr.head.sha, runs: runs.items, statuses: st.json, files: files.items, rc });
      const rest = c.ok && m.unstable ? restGate({ headSha: pr.head.sha, runs: runs.items, rc }) : c;
      if (!rest.ok) { await record({ ...base, decision: rest.kind === "wait" ? "waiting" : "blocked", reason: rest.reason, predecessor: p.predecessor }); continue; }

      // Every gate passed. Re-check what can change in between, write the audit record, then merge the pinned head.
      const ks2 = await killSwitch(cfg, control);
      if (ks2.on) { await record({ ...base, decision: "stopped", reason: `kill switch: ${ks2.why}` }); break; }
      const again = await getPr(repo, n);
      if (!again || again.head.sha !== pr.head.sha) { await record({ ...base, decision: "waiting", reason: "head moved during the run: start over next run" }); break; }
      const g2 = prGate(again, cfg, rc);
      const stillQueued = (again.labels || []).some((l) => l.name === cfg.queue_label);
      if (!g2.ok || !stillQueued || String(again.body || "") !== String(pr.body || "")) { await record({ ...base, decision: "waiting", reason: !g2.ok ? `changed during the run: ${g2.reason}` : !stillQueued ? "queue label removed during the run" : "body changed during the run: start over next run" }); break; }
      const ready = { ...base, queued_by: q.queued_by, checks: c.checks, policy: c.policy || "required-checks", predecessor: p.predecessor, merge_method: rc.merge_method || "squash" };
      if (cfg.mode !== "live") { await record({ ...ready, decision: "would-merge", reason: "all gates pass (dry-run: nothing merged)" }); break; }
      try { await record({ ...ready, decision: "merging", reason: "all gates pass" }); } catch (e) { results.push({ ...ready, decision: "blocked", reason: `audit write failed, merge not attempted: ${e.message}` }); break; }
      const mr = await gh.request("PUT", `/repos/${repo}/pulls/${n}/merge`, { body: { sha: pr.head.sha, merge_method: rc.merge_method || "squash" } });
      const back = await getPr(repo, n);
      const okMerge = mr.status === 200 && back?.merged === true;
      const after = okMerge ? { ...ready, decision: "merged", merge_commit: back.merge_commit_sha } : { ...ready, decision: "merge-failed", reason: `HTTP ${mr.status}: ${String(mr.json?.message || mr.text).slice(0, 200)}`, merged: back?.merged === true };
      try { await record(after); } catch (e) { results.push({ ...after, decision: "merge-failed", reason: `${okMerge ? `merged as ${back.merge_commit_sha}` : after.reason}, but the audit record after the merge failed: ${e.message}` }); }
      break; // one merge per repo per run
    }
  } catch (e) {
    const reason = e instanceof RateStop ? e.message : `error: ${e.message}`;
    try { await record({ pr: null, decision: "stopped", reason }); } catch { results.push({ pr: null, decision: "stopped", reason: `${reason}; audit write also failed` }); }
  }
  return { repo, results };
}

// ---------- Master Board ----------

/** One schema-1.0 work push per repo run (Master-Board deploy/README.md "Push contract"). */
function boardEvent(out, { runId = "local", now = () => new Date().toISOString() } = {}) {
  const r = out.results;
  const has = (d) => r.some((x) => x.decision === d);
  const lane = has("stopped") || has("merge-failed") || has("refused") ? "blocked" : has("blocked") ? "blocked" : has("merged") ? "done" : "cooking";
  const count = (d) => r.filter((x) => x.decision === d).length;
  const parts = [["merged", "merged"], ["would-merge", "would merge"], ["waiting", "waiting"], ["blocked", "blocked"], ["stopped", "stopped"]].filter(([d]) => count(d)).map(([d, w]) => `${count(d)} ${w}`);
  const first = r.find((x) => ["blocked", "stopped", "merge-failed"].includes(x.decision));
  return {
    schema_version: "1.0",
    event_id: `merge-bot-${runId}-${out.repo}`,
    occurred_at: now(),
    facet: "work",
    target: { project_id: `sof-merge-bot-${out.repo.split("/")[1].toLowerCase()}` },
    project: { name: `SOF · Merge bot · ${out.repo.split("/")[1]}` },
    data: { lane, status_line: `${r[0]?.mode || "dry-run"}: ${parts.join(", ") || "queue empty"}`.slice(0, 200), waiting_on: "", next_action: first ? `${first.pr ? `#${first.pr}: ` : ""}${first.reason}`.slice(0, 200) : "" },
    evidence: r.filter((x) => x.merge_commit).map((x) => ({ url: `https://github.com/${out.repo}/pull/${x.pr}`, label: `PR #${x.pr} merged ${x.merge_commit.slice(0, 7)}` })),
  };
}

/** The board's JSON answer, or {} when there is none. */
async function answerOf(r) { try { return (await r.json()) || {}; } catch { return {}; } }

/** Read a program's live cards back: its own id and every card whose id ends in it (an older card can stand next to the
 *  Registrar's "sof-app-<id>"). Lane and "has an open question" only: these logs are public. The central token may lack
 *  the board's read scope; that is said, never guessed. → { ok, cards: [{ id, lane, question }] } or { ok: false, why } */
async function boardRead(id, { url, token, fetchFn = fetch }) {
  if (!url || !token) return { ok: false, why: "not configured" };
  try {
    const r = await fetchFn(new URL("/api/v1/board", url).toString(), { headers: { accept: "application/json", authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (r.status === 401 || r.status === 403) return { ok: false, why: `the central token may not read the board (HTTP ${r.status})` };
    if (r.status !== 200) return { ok: false, why: `HTTP ${r.status}` };
    const app = String(id).replace(/^sof-app-/, "");
    const cards = ((await answerOf(r)).cards || []).filter((c) => c.id === app || String(c.id).endsWith(`-${app}`));
    return { ok: true, cards: cards.map((c) => ({ id: c.id, lane: c.lane, question: !!c.decision })) };
  } catch (e) { return { ok: false, why: e.message }; }
}

/** Ask the board whether it holds this push: the same event sent again changes nothing, and the board answers "duplicate" with
 *  the card and the time it first took it. Needs the push right only. It says nothing about a later push to the same card. */
async function boardHolds(ev, { url, token, fetchFn = fetch }) {
  try {
    const r = await fetchFn(new URL("/api/v1/push", url).toString(), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(ev), signal: AbortSignal.timeout(10000) });
    const said = r.status === 200 ? await answerOf(r) : {};
    if (said.status !== "duplicate" || said.project_id !== ev.target.project_id || !said.first_received_at) return { ok: false, why: `HTTP ${r.status}${said.status ? `, ${said.status}` : ""}` };
    return { ok: true, card: said.project_id, at: said.first_received_at };
  } catch (e) { return { ok: false, why: e.message }; }
}

/** The read-back of a push that landed, as one log line: the live card, or without the read right the board's own record. */
async function boardReadBack(ev, opts) {
  const live = await boardRead(ev.target.project_id, opts); if (live.ok) return readLine(live);
  const held = await boardHolds(ev, opts);
  if (!held.ok) return `${readLine(live)}; the board did not confirm the push either (${held.why})`;
  return `Push confirmed by the board: ${held.card} took this event at ${held.at}. The live card's text was not read (${live.why})`;
}

/** One log line for a read-back. Pure. */
function readLine(b) {
  if (!b.ok) return `Live card not read back: ${b.why}`;
  return `Live cards read back: ${b.cards.map((c) => `${c.id} [${c.lane || "no lane"}]${c.question ? " with an open question" : ""}`).join(", ") || "none"}`;
}

/** Push to the board; a failure warns and retries, and never blocks a merge (the audit ledger is what blocks). */
async function boardPush(ev, { url, token, fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, tries = 3 }) {
  if (!url || !token) { log("::warning::Master Board push skipped: board.target or MASTER_BOARD_TOKEN not set."); return { ok: false, why: "not configured" }; }
  for (let a = 1; a <= tries; a++) {
    try {
      const r = await fetchFn(new URL("/api/v1/push", url).toString(), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(ev), signal: AbortSignal.timeout(10000) });
      if (r.status === 200 || r.status === 201) {
        // 200 alone does not say the card changed: the board also answers 200 when it set the push aside.
        const said = await answerOf(r), card = said.project_id || ev?.target?.project_id || "?";
        if (said.status === "triage" || said.status === "ignored_out_of_order") { log(`::warning::Master Board took the push but changed no card: ${said.status}.`); return { ok: false, status: r.status, outcome: said.status, why: `the board changed no card: ${said.status}` }; }
        log(`Master Board push landed: HTTP ${r.status}, card ${card}${said.status ? ` ${said.status}` : ""} (event ${ev?.event_id || "?"}).`);
        return { ok: true, status: r.status, outcome: said.status || "", card };
      }
      if (r.status === 401 || r.status === 403) { log(`::warning::Master Board refused the push (HTTP ${r.status}): check the push token.`); return { ok: false, why: `HTTP ${r.status}` }; }
      log(`Master Board push HTTP ${r.status} (try ${a} of ${tries})`);
    } catch (e) { log(`Master Board push failed: ${e.message} (try ${a} of ${tries})`); }
    if (a < tries) await sleep(2000 * a);
  }
  log("::warning::Master Board push failed after retries; the state is in this run's summary.");
  return { ok: false, why: "unreachable" };
}

function summary(out) {
  const rows = out.results.map((r) => `| ${r.pr ? `#${r.pr}` : "-"} | ${r.head_sha ? r.head_sha.slice(0, 7) : "-"} | ${r.decision} | ${String(r.reason || r.merge_commit || "").replace(/\|/g, "/")} |`);
  return `### Merge bot: ${out.repo}\n\n| PR | head | decision | why |\n| --- | --- | --- | --- |\n${rows.join("\n") || "| - | - | queue empty | |"}\n`;
}

async function main(argv) {
  const cfg = loadConfig();
  const [cmd, repo] = argv;
  if (cmd === "repos") { process.stdout.write(JSON.stringify(managedRepos(cfg))); return; }
  if (cmd === "mode") { process.stdout.write(cfg.mode); return; }
  if (cmd !== "run" || !repo) throw new Error("usage: merge-bot.js repos | mode | run <owner/repo>");
  const { client } = require("./gh-api.js");
  const gh = client(process.env.BOT_TOKEN, { rateWaitMaxS: 0 });
  const control = client(process.env.CONTROL_TOKEN, { rateWaitMaxS: 0 });
  const audit = cfg.mode === "live" ? contentsAudit(client(process.env.AUDIT_TOKEN, { rateWaitMaxS: 0 }), cfg.audit.store) : localAudit();
  const out = await runRepo(repo, { cfg, gh, control, audit });
  const s = summary(out);
  console.log(s); console.log(gh.rateLine());
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n${gh.rateLine()}\n`);
  await boardPush(boardEvent(out, { runId: process.env.GITHUB_RUN_ID }), { url: cfg.board?.target, token: process.env.MASTER_BOARD_TOKEN });
  const failed = out.results.find((r) => r.decision === "merge-failed");
  if (failed && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `trip=${repo}#${failed.pr} at ${failed.head_sha}: ${String(failed.reason).replace(/[\r\n]/g, " ")}\n`);
  if (out.results.some((r) => ["merge-failed", "stopped"].includes(r.decision))) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2)).catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });

module.exports = { validateConfig, managedRepos, parseMergeAfter, predecessorGate, queueGate, prGate, mergeableGate, checksGate, restGate, globRe, killSwitch, guardRate, RateStop, contentsAudit, localAudit, runRepo, summary, boardEvent, boardPush, boardRead, boardHolds, boardReadBack, readLine, filesGate, docsOnly, pushGate };
