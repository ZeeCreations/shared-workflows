// Registrar gates (Zee hard rule, Dec 24 2026 7:23 PM: "Registrar gate fails if runner scope or Master Board push
// missing/unverified"). Two checks around every registration the registrar makes (a new release, or a backfill):
//   1. Runner scope, BEFORE registering: the app's build repo (manifest private_repo) must have at least one online
//      self-hosted runner that can take its jobs. Org repos (ZeeCreations/…): the org's runners (RUNNERS_TOKEN). Repos in a
//      personal account (arpeggi5150/AI-Vault): that repo's own runners (VAULT_APP_TOKEN, else VAULT_TOKEN), because
//      org runners never serve a personal repo. No build repo named, no token, or GitHub refuses = unverified = fail.
//   2. Master Board push, AFTER the read-back passed: one schema-1.0 "work" event for the registration, pushed to the
//      board (merge-bot's boardPush and board target). Only HTTP 200/201 counts; no target, no MASTER_BOARD_TOKEN, a
//      refusal or no answer = fail.
// Pure apart from the fetch calls passed in. Never prints a token.
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const ORG = "ZeeCreations";

/** The repo an app is built in (where its release workflow runs), from its manifest. Pure. */
function buildRepoOf(m = {}) {
  const r = String(m.private_repo || "").trim();
  return REPO_RE.test(r) ? r : "";
}

/** Online / idle runners from GitHub's runner list (the ones a repo's jobs can use). Pure. */
function runnerStateOf(runners = []) {
  const list = (Array.isArray(runners) ? runners : []).map((r) => ({ name: String(r?.name || ""), status: String(r?.status || ""), busy: !!r?.busy, labels: (r?.labels || []).map((l) => String(l?.name || l)) }));
  const online = list.filter((r) => r.status === "online");
  return { total: list.length, online: online.length, idle: online.filter((r) => !r.busy).length, names: online.map((r) => `${r.name}${r.busy ? " (busy)" : " (idle)"}`) };
}

/**
 * Gate 1: runner scope. → { ok, repo, scope: "org"|"repo", online, idle, names, why }
 * deps: { fetchFn, env } (env: RUNNERS_TOKEN, VAULT_APP_TOKEN, VAULT_TOKEN)
 */
async function runnerScope(m, { fetchFn = fetch, env = process.env } = {}) {
  const repo = buildRepoOf(m);
  if (!repo) return { ok: false, repo: "", why: "the manifest names no build repo (private_repo), so its runner scope cannot be checked" };
  const org = repo.split("/")[0].toLowerCase() === ORG.toLowerCase();
  const token = org ? env.RUNNERS_TOKEN : (env.VAULT_APP_TOKEN || env.VAULT_TOKEN);
  const scope = org ? "org" : "repo";
  if (!token) return { ok: false, repo, scope, why: `no token to read ${org ? `${ORG}'s` : `${repo}'s`} runners (${org ? "RUNNERS_TOKEN" : "VAULT_APP_TOKEN / VAULT_TOKEN"}), so the runner scope is unverified` };
  const url = org ? `https://api.github.com/orgs/${ORG}/actions/runners?per_page=100` : `https://api.github.com/repos/${repo}/actions/runners?per_page=100`;
  let res;
  try { res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-registrar" } }); }
  catch (e) { return { ok: false, repo, scope, why: `GitHub did not answer the runner list (${e.message}): runner scope unverified` }; }
  if (!res.ok) return { ok: false, repo, scope, why: `GitHub refused the runner list for ${org ? ORG : repo} (HTTP ${res.status}): runner scope unverified` };
  const st = runnerStateOf((await res.json())?.runners);
  if (!st.online) return { ok: false, repo, scope, ...st, why: `${repo} has no online self-hosted runner in scope (${st.total} registered, 0 online)` };
  return { ok: true, repo, scope, ...st, why: `${st.online} online runner${st.online === 1 ? "" : "s"} in scope for ${repo} (${st.idle} idle): ${st.names.join(", ")}` };
}

/** The board event for one registration (schema 1.0, facet work). Pure. */
function registrationEvent({ id, name, version, tag, repo, runId = "local", now = () => new Date().toISOString() }) {
  return {
    schema_version: "1.0",
    event_id: `registrar-${runId}-${id}-${version}`,
    occurred_at: now(),
    facet: "work",
    target: { project_id: `sof-app-${String(id).toLowerCase()}` },
    project: { name: `SOF · ${name || id}` },
    data: { lane: "done", status_line: `registered v${version} (read back)`.slice(0, 200), waiting_on: "", next_action: "" },
    evidence: tag && repo ? [{ url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`, label: `${tag}` }] : [],
  };
}

/** Gate 2: Master Board push. → { ok, why } (boardPush from merge-bot: 200/201 only). */
async function boardGate(ev, { url, token, push }) {
  if (!url) return { ok: false, why: "no Master Board target (merge-bot/config.json board.target): push missing" };
  if (!token) return { ok: false, why: "MASTER_BOARD_TOKEN is not available to the registrar: push missing" };
  const r = await push(ev, { url, token, log: () => {} });
  return r?.ok ? { ok: true, why: `Master Board push landed (HTTP ${r.status})` } : { ok: false, why: `Master Board push not verified (${r?.why || "no answer"})` };
}

module.exports = { buildRepoOf, runnerStateOf, runnerScope, registrationEvent, boardGate, ORG };
