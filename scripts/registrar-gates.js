// Registrar gates (Zee hard rule, Dec 24 2026 7:23 PM: "Registrar gate fails if runner scope or Master Board push
// missing/unverified"). Two checks around every registration the registrar makes (a new release, or a backfill):
//   1. Runner scope, BEFORE registering: the app's build repo (manifest private_repo) must have a self-hosted runner that
//      serves THAT repo, for every platform asked for (Windows and macOS labels are checked separately). Org repos
//      (ZeeCreations/…): the org's runners (RUNNERS_TOKEN). Repos in a personal account (arpeggi5150/AI-Vault): that
//      repo's own runners, because org runners never serve a personal repo. GitHub refuses that list to the release App
//      and to VAULT_TOKEN (HTTP 403, run 51712353347), so there the proof is the repo's own jobs (Actions: read): a
//      self-hosted runner with the platform's label is running one now, or finished one in the last 24 hours. Any
//      online runner with the label counts, whichever machine it is. No build repo named, no token, no such runner, or
//      GitHub refuses both = unverified = fail.
//      A Mac file can come from a Windows computer (Godot exports Kami Garden's Mac zip on R7; AI-Vault has no Mac
//      runner). The manifest then says so, "built_on": { "macos": "windows" }, and the computer that really builds that
//      file is the one that must be proven. No entry, or an unknown one = its own platform.
//      Without an entry, for every app (Zee, Dec 25 2026): a platform the app ships for but has no runner on is looked up in
//      its own release workflow. No job there, and those files visibly made on another platform: that platform needs the
//      runner instead. When the workflow has a job there, can't be read or doesn't say, the gate fails (build-platforms.js).
//   2. Master Board push, AFTER the read-back passed: one schema-1.0 "work" event for the registration, pushed to the
//      board (merge-bot's boardPush and board target). Only HTTP 200/201 counts; no target, no MASTER_BOARD_TOKEN, a
//      refusal or no answer = fail.
// Pure apart from the fetch calls passed in. Never prints a token.
const { builtElsewhere, readWorkflows } = require("./build-platforms");
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const ORG = "ZeeCreations";

/** The repo an app is built in (where its release workflow runs), from its manifest. Pure. */
function buildRepoOf(m = {}) {
  const r = String(m.private_repo || "").trim();
  return REPO_RE.test(r) ? r : "";
}

/** A personal-account build repo other than AI-Vault: the pipeline's tokens can't read it, and its publisher can't write
 *  its Releases repo, so setup fails until the repos are in the org (Systems Buddy, Dec 25 2026). Pure. */
function personalHint(repo) {
  const [owner] = String(repo).split("/");
  if (owner.toLowerCase() === ORG.toLowerCase() || /^arpeggi5150\/AI-Vault$/i.test(repo)) return "";
  return `. ${repo} is a personal-account repo: the central pipeline (runners, publisher, Registrar, board) serves ${ORG} repos and arpeggi5150/AI-Vault only, so move it and its -Releases repo into ${ORG} (AI-Vault app-library/LAUNCH-PROGRAM-WORKFLOW.md, Step 1)`;
}

/** Online / idle runners from GitHub's runner list (the ones a repo's jobs can use). Pure. */
function runnerStateOf(runners = []) {
  const list = (Array.isArray(runners) ? runners : []).map((r) => ({ name: String(r?.name || ""), status: String(r?.status || ""), busy: !!r?.busy, labels: (r?.labels || []).map((l) => String(l?.name || l)) }));
  const online = list.filter((r) => r.status === "online");
  return { total: list.length, online: online.length, idle: online.filter((r) => !r.busy).length, names: online.map((r) => `${r.name}${r.busy ? " (busy)" : " (idle)"}`) };
}

const LABEL = { windows: "Windows", macos: "macOS" };
const JOB_WINDOW_MS = 24 * 3600000;
/** Manifest / installer platform names → ["windows", "macos"] (web and unknown names need no runner). Pure. */
function platformsOf(list) {
  const out = new Set();
  for (const p of Array.isArray(list) ? list : []) { const v = String(p).toLowerCase(); if (/^win/.test(v)) out.add("windows"); else if (/^(mac|osx|darwin)/.test(v)) out.add("macos"); }
  return ["windows", "macos"].filter((p) => out.has(p));
}
/** The runner platforms that build these files: a file's own platform, or what the manifest's built_on names. Pure. */
function buildersOf(m, platforms) {
  const map = m?.built_on && typeof m.built_on === "object" && !Array.isArray(m.built_on) ? m.built_on : {};
  const on = Object.fromEntries(Object.entries(map).map(([file, runner]) => [platformsOf([file])[0], platformsOf([runner])[0]]).filter(([f, r]) => f && r));
  return platformsOf(platformsOf(platforms).map((p) => on[p] || p));
}
const hasLabel = (labels, platform) => labels.some((l) => String(l).toLowerCase() === LABEL[platform].toLowerCase());
const HEADERS = (token) => ({ Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-registrar" });

/** The self-hosted runner that a job of this repo proves for a platform: running now, or finished in the window. Pure.
 *  → { name, at, now } (the newest) or null. A job no runner took (queued, skipped) has no runner_name. */
function jobProof(jobs, platform, now = Date.now()) {
  let best = null;
  for (const j of jobs || []) {
    const labels = (j?.labels || []).map(String);
    if (!j?.runner_name || !labels.includes("self-hosted") || !hasLabel(labels, platform)) continue;
    const running = j.status === "in_progress", at = running ? now : Date.parse(j.completed_at || "");
    if (!running && !(now - at >= 0 && now - at <= JOB_WINDOW_MS)) continue;
    if (!best || at > best.at) best = { name: String(j.runner_name), at, now: running };
  }
  return best;
}

/** Look through the repo's running, then newest finished runs until every platform is proven (at most 60 runs). */
async function proveByJobs(repo, platforms, { fetchFn, token, now = Date.now() }) {
  const get = async (p) => { const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/${p}`, { headers: HEADERS(token) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
  const jobs = [], seen = new Set();
  const missing = () => platforms.filter((p) => !jobProof(jobs, p, now));
  const since = new Date(now - JOB_WINDOW_MS - 12 * 3600000).toISOString(); // a run can start hours before its last job ends
  for (const q of ["runs?status=in_progress&per_page=20", `runs?status=completed&per_page=40&created=${encodeURIComponent(`>=${since}`)}`]) {
    for (const run of (await get(q)).workflow_runs || []) {
      if (!missing().length) break;
      if (seen.has(run.id)) continue; seen.add(run.id);
      jobs.push(...((await get(`runs/${run.id}/jobs?per_page=100`)).jobs || []));
    }
  }
  return Object.fromEntries(platforms.map((p) => [p, jobProof(jobs, p, now)]));
}

/**
 * Gate 1: runner scope. → { ok, repo, scope: "org"|"repo", platforms: { windows: { ok, why } }, online, idle, names, why }
 * deps: { platforms (default ["windows"]), fetchFn, env, now, cache } (env: RUNNERS_TOKEN, VAULT_APP_TOKEN, VAULT_TOKEN;
 * cache: a Map shared by one run, so 46 programs of one repo ask GitHub once).
 */
async function runnerScope(m, { platforms = ["windows"], fetchFn = fetch, env = process.env, now = Date.now(), cache = new Map(), built = true } = {}) {
  const repo = buildRepoOf(m);
  if (!repo) return { ok: false, repo: "", why: "the manifest names no build repo (private_repo), so its runner scope cannot be checked" };
  const org = repo.split("/")[0].toLowerCase() === ORG.toLowerCase(), scope = org ? "org" : "repo";
  const want = buildersOf(m, platforms);
  if (!want.length) want.push("windows");
  const tokens = [...new Set((org ? [env.RUNNERS_TOKEN] : [env.VAULT_APP_TOKEN, env.VAULT_TOKEN]).filter(Boolean))];
  if (!tokens.length) return { ok: false, repo, scope, why: `no token to read ${org ? `${ORG}'s` : `${repo}'s`} runners (${org ? "RUNNERS_TOKEN" : "VAULT_APP_TOKEN / VAULT_TOKEN"}), so the runner scope is unverified` };
  const url = org ? `https://api.github.com/orgs/${ORG}/actions/runners?per_page=100` : `https://api.github.com/repos/${repo}/actions/runners?per_page=100`;
  let list = cache.get(url);
  if (!list) {
    list = { runners: null, why: "" };
    for (const token of tokens) {
      try { const r = await fetchFn(url, { headers: HEADERS(token) }); if (r.ok) { list = { runners: (await r.json())?.runners || [], why: "" }; break; } list.why = `GitHub refused the runner list for ${org ? ORG : repo} (HTTP ${r.status})`; }
      catch (e) { list.why = `GitHub did not answer the runner list (${e.message})`; }
    }
    cache.set(url, list);
  }
  // An org runner serves this repo only if its runner group lets the repo in (Dec 25 2026: the Default group had
  // "Allow public repositories" off, so no runner took public shared-workflows' jobs while this gate listed 6 online).
  if (org && list.runners) {
    const access = await groupAccess(repo, { fetchFn, tokens, cache, runToken: env.GITHUB_TOKEN });
    if (!access.ok) return { ok: false, repo, scope, why: `${access.why}: runner scope unverified` };
    const blocked = new Map();
    list = { ...list, runners: list.runners.filter((r) => { const why = access.refuses(r); if (why) blocked.set(r.name, why); return !why; }) };
    list.blocked = blocked;
  }
  const out = {}, st = runnerStateOf(list.runners || []);
  if (list.runners) {
    for (const p of want) {
      const s = runnerStateOf(list.runners.filter((r) => hasLabel((r?.labels || []).map((l) => l?.name || l), p)));
      const shut = list.blocked?.size ? `; ${list.blocked.size} other runner(s) not allowed for ${repo}: ${[...new Set(list.blocked.values())].join("; ")}` : "";
      out[p] = s.online ? { ok: true, why: `${LABEL[p]}: ${s.online} online (${s.idle} idle): ${s.names.join(", ")}` } : { ok: false, why: `${LABEL[p]}: no online self-hosted runner serves ${repo} (${s.total} registered${shut})` };
    }
  } else if (org) return { ok: false, repo, scope, why: `${list.why}: runner scope unverified` };
  else {
    const key = `jobs ${repo} ${want.join()}`;
    let proof = cache.get(key), err = "";
    if (!proof) for (const token of tokens) { try { proof = await proveByJobs(repo, want, { fetchFn, token, now }); cache.set(key, proof); break; } catch (e) { err = e.message; } }
    if (!proof) return { ok: false, repo, scope, why: `${list.why}, and its jobs could not be read (${err}): runner scope unverified${personalHint(repo)}` };
    for (const p of want) {
      const x = proof[p];
      out[p] = x ? { ok: true, why: `${LABEL[p]}: ${x.name} ${x.now ? "is running a job of this repo now" : `finished a job of this repo at ${new Date(x.at).toISOString()}`}` } : { ok: false, why: `${LABEL[p]}: no self-hosted runner took a job of ${repo} in the last 24 hours` };
    }
  }
  // Shipped for a platform without a runner: does the app's own workflow build there at all?
  for (const p of built ? want.filter((x) => !out[x].ok) : []) {
    const files = await workflowsOf(repo, { fetchFn, env, cache, org });
    const b = files.why ? { ok: false, why: `can't tell where it is built: ${repo}'s workflows could not be read (${files.why})` } : builtElsewhere(files.list, { id: m.id, publicRepo: m.public_repo }, p);
    if (!b.ok) { out[p] = { ok: false, why: `${out[p].why} (${b.why})` }; continue; }
    const other = await runnerScope(m, { platforms: b.on, fetchFn, env, now, cache, built: false });
    out[p] = { ok: other.ok, why: other.ok ? b.why : `${b.why}, but ${other.why}` };
  }
  const ok = want.every((p) => out[p].ok);
  return { ok, repo, scope, platforms: out, runners: list.runners || null, total: st.total, online: st.online, idle: st.idle, names: st.names, why: want.map((p) => out[p].why).join("; ") };
}

/** A repo's workflow files, read once per run. → { list } or { why } */
async function workflowsOf(repo, { fetchFn, env, cache, org }) {
  const key = `workflows ${repo}`;
  if (!cache.has(key)) {
    let got = { why: "no token" };
    for (const token of [...new Set((org ? [env.ORG_APP_TOKEN] : [env.VAULT_APP_TOKEN, env.VAULT_TOKEN]).filter(Boolean))]) { try { got = { list: await readWorkflows(repo, { fetchFn, token }) }; break; } catch (e) { got = { why: e.message }; } }
    cache.set(key, got);
  }
  return cache.get(key);
}

/**
 * Which org runner groups let this repo in. → { ok, why, refuses(runner) → reason | "" }. A public repo needs a group
 * with allows_public_repositories; a group with visibility "selected" must list the repo. Cached per run.
 */
async function groupAccess(repo, { fetchFn, tokens, cache, runToken = "" }) {
  const key = `groups ${repo}`;
  if (cache.has(key)) return cache.get(key);
  const get = async (url) => {
    let why = "";
    for (const token of tokens) {
      try { const r = await fetchFn(url, { headers: HEADERS(token) }); if (r.ok) return { body: await r.json() }; why = `HTTP ${r.status}`; }
      catch (e) { why = e.message; }
    }
    return { why };
  };
  const done = (v) => { cache.set(key, v); return v; };
  const g = await get(`https://api.github.com/orgs/${ORG}/actions/runner-groups?per_page=100`);
  if (!g.body?.runner_groups) return done({ ok: false, why: `GitHub did not give ${ORG}'s runner groups (${g.why || "no list"})` });
  // Public or not: the repo's own record says (tokens first). Then this run's own GITHUB_TOKEN, to which a public repo
  // answers and a private one 404s; only then no token, because GitHub's hosted runners share that small rate limit
  // (HTTP 403 for RoomPerfect, run 51745966976).
  let isPublic = null, visWhy = "";
  const rec = await get(`https://api.github.com/repos/${repo}`);
  if (typeof rec.body?.private === "boolean") isPublic = !rec.body.private;
  else {
    const { Authorization, ...anon } = HEADERS("");
    for (const headers of [...(runToken ? [HEADERS(runToken)] : []), anon]) {
      try { const r = await fetchFn(`https://api.github.com/repos/${repo}`, { headers }); if (r.ok) isPublic = (await r.json())?.private === false; else if (r.status === 404) isPublic = false; else visWhy = `HTTP ${r.status}`; }
      catch (e) { visWhy = e.message; }
      if (isPublic !== null) break;
    }
  }
  if (isPublic === null) return done({ ok: false, why: `could not tell whether ${repo} is public (${visWhy || rec.why || "no answer"})` });
  const groups = new Map(), byName = new Map();
  for (const x of g.body.runner_groups) {
    let listed = null;
    if (x.visibility === "selected") {
      const sel = await get(`https://api.github.com/orgs/${ORG}/actions/runner-groups/${x.id}/repositories?per_page=100`);
      if (!sel.body) return done({ ok: false, why: `GitHub did not give the repos of runner group "${x.name}" (${sel.why})` });
      listed = (sel.body.repositories || []).some((r) => String(r.full_name).toLowerCase() === repo.toLowerCase());
    }
    // The org runner list leaves runner_group_id out (setup check run 51729583621 passed this public repo), so each
    // group's own runner list says which group a runner is in.
    const mem = await get(`https://api.github.com/orgs/${ORG}/actions/runner-groups/${x.id}/runners?per_page=100`);
    if (!mem.body) return done({ ok: false, why: `GitHub did not give the runners of runner group "${x.name}" (${mem.why})` });
    for (const r of mem.body.runners || []) byName.set(String(r.name), x.id);
    groups.set(x.id, { name: x.name, why: isPublic && !x.allows_public_repositories ? `runner group "${x.name}" does not allow public repositories` : listed === false ? `runner group "${x.name}" does not list ${repo}` : "" });
  }
  return done({ ok: true, why: "", refuses: (r) => {
    const id = r?.runner_group_id ?? byName.get(String(r?.name));
    if (id == null) return "in no runner group GitHub listed";
    return groups.get(id)?.why ?? `runner group ${id} is unknown`;
  } });
}

/** The board event for one registration (schema 1.0, facet work). Pure. */
function registrationEvent({ id, name, version, tag, repo, runId = "local", now = () => new Date().toISOString(), statusLine = "", evidence = null }) {
  return {
    schema_version: "1.0",
    event_id: `registrar-${runId}-${id}-${version}`,
    occurred_at: now(),
    facet: "work",
    target: { project_id: `sof-app-${String(id).toLowerCase()}` },
    project: { name: `SOF · ${name || id}` },
    data: { lane: "done", status_line: (statusLine || `registered v${version} (read back)`).slice(0, 200), waiting_on: "", next_action: "", decision: null }, // the board merges pushes: null drops an old question
    evidence: evidence || (tag && repo ? [{ url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`, label: `${tag}` }] : []),
  };
}

const cut = (t, n = 200) => { const s = String(t || "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : `${s.slice(0, n - 1).replace(/\s+\S*$/, "")}…`; };
/** A release that could not be registered, told on the program's card at once (Zee, Dec 31 2026, CharacterPerfect#6 step G: a silent failure is
 *  a defect). null: nothing to tell there: the board itself didn't answer, or GitHub didn't (the next run, minutes later, reads again).
 *  The next registration clears it (registrationEvent empties waiting_on). Pure. */
function failureEvent({ id, version = "", tag = "", step = "", error = "" }, { name, repo = "", runId = "local", now = () => new Date().toISOString() } = {}) {
  if (!id || id === "software-registry" || /^Master Board push/.test(step) || step === "read releases") return null;
  const v = version ? `v${version}` : tag || "a release", what = cut([step, error].filter(Boolean).join(": "));
  const ev = registrationEvent({ id, name, version: version || "?", tag: tag || (version && `v${version}`), repo, runId, now, statusLine: `${v} is built but not registered: it isn't offered as an update yet` });
  return { ...ev, event_id: `${ev.event_id}-failed`, data: { ...ev.data, lane: "blocked", waiting_on: what, next_action: "Claude fixes the cause; the next run then registers it by itself. Nothing for Zee to do." } };
}
/** Told already, for the same version and the same cause? Then not again every few minutes. Pure. */
const failureTold = (rec, ev) => !!rec && rec.ok === true && rec.why === ev.data.waiting_on && rec.status === ev.data.status_line;

/** Gate 2: Master Board push. → { ok, why } (boardPush from merge-bot: 200/201 only). */
async function boardGate(ev, { url, token, push }) {
  if (!url) return { ok: false, why: "no Master Board target (merge-bot/config.json board.target): push missing" };
  if (!token) return { ok: false, why: "MASTER_BOARD_TOKEN is not available to the registrar: push missing" };
  const r = await push(ev, { url, token, log: () => {} });
  return r?.ok ? { ok: true, why: `Master Board push landed (HTTP ${r.status}${r.outcome ? `, ${r.outcome}` : ""})` } : { ok: false, why: `Master Board push not verified (${r?.why || "no answer"})` };
}

// The landed (or failed) push of each program, one small file on the registry branch: board/<app>.json. Without it, a run
// repeated after a failed push found the release registered, did nothing, and passed with the board never told.
const boardFile = (dir, id) => require("path").join(dir, "board", `${String(id).replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
function readBoardRecord(dir, id) { try { return JSON.parse(require("fs").readFileSync(boardFile(dir, id), "utf8")); } catch { return null; } }
function writeBoardRecord(dir, id, rec) {
  const fs = require("fs"), f = boardFile(dir, id);
  fs.mkdirSync(require("path").dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ app: id, ...rec }, null, 1) + "\n");
}
/** Must a release that is registered already still be pushed? A failed push: always. A daily audit does not push the
 *  releases from before this rule (that would put dozens of cards on the board at once); a release run does, and so
 *  does an audit of one program (only + audit). That is how one older release gets its card. Pure. */
function boardOwed(rec, version, { audit = false } = {}) {
  if (!rec) return !audit;
  return !(rec.ok && rec.version === version);
}

/** An embedded engine (manifest kind "embedded-engine", App Library Protocol §0.1 exception, e.g. Sound Engine Suite)
 *  ships only inside its host apps: no public -Releases repo, no release, no installer. Its registration is the Vault
 *  manifest + registry entry, so the Registrar reads those back and owns its Master Board card (Zee Dec 24 2026: the
 *  board is told centrally, never by hand). → { ok, why, version }. Pure: versionFile is the text of its VERSION file. */
function embeddedReadBack(m = {}, entry = null, versionFile = null) {
  if (m.kind !== "embedded-engine") return { ok: false, why: `kind ${m.kind || "(none)"} is not embedded-engine` };
  const version = String(m.version || "").trim();
  if (!entry) return { ok: false, why: "no entry in programs/software-registry.json", version };
  if (!/^\d+\.\d+\.\d+/.test(version)) return { ok: false, why: "manifest has no version", version };
  if (!Array.isArray(m.hosts) || !m.hosts.length) return { ok: false, why: "manifest names no host app (hosts)", version };
  if (versionFile !== null && String(versionFile).trim() !== version) return { ok: false, why: `manifest version ${version} is not VERSION ${String(versionFile).trim()}`, version };
  return { ok: true, why: `embedded engine v${version} in ${m.hosts.join(", ")}`, version };
}

module.exports = { buildersOf, embeddedReadBack, personalHint, groupAccess, buildRepoOf, runnerStateOf, platformsOf, jobProof, runnerScope, registrationEvent, failureEvent, failureTold, boardGate, readBoardRecord, writeBoardRecord, boardOwed, ORG };
