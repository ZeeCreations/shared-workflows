#!/usr/bin/env node
// learning-gate — may this small fix from the Learning Loop merge without a person's yes? (BurstShot spec section 14.1,
// Zee Dec 23-24 2026.) Fixed rules only; how sure a model was never decides. It reads pull request data and never checks
// out or runs its code. Every "no" means: a person decides. Nothing can wave it through, a label least of all.
//   node scripts/learning-gate.js <owner/repo> <pull request number>
// Env: APP_TOKEN (reads that one repo), VAULT_TOKEN (reads AI-Vault). This repo is public, so the log names rules, never
// file names, titles or text of a private repo.
"use strict";
const crypto = require("node:crypto");
const VAULT = "ZeeCreations/AI-Vault"; const LABEL = "learning-auto"; const LIST = "learning-paths.json"; const MAX_FILES = 5; const MAX_LINES = 150;
const TEST = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|\.(?:test|spec)\.[a-z]+$/i;
// Never in the automatic lane, also when an app's own list allows them.
const NEVER = [
  ["dependencies", /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|[^/]+\.(?:csproj|vcxproj|gradle|podspec)|Podfile(?:\.lock)?|\.npmrc|\.gitmodules)$/i],
  ["workflows, build or update files", /(?:^|\/)(?:\.github|\.circleci|\.husky|build|scripts?|ci|updater|update|installer|release|deploy|tools)\/|(?:^|\/)(?:Dockerfile|Makefile|VERSION|\.git[^/]*)$|\.(?:ya?ml|sh|bash|ps1|psm1|bat|cmd|nsi|nsh|plist|entitlements)$/i],
  ["permissions, sign-in, payment or privacy", /(?:permission|entitlement|auth|login|sign-?in|sign-?up|oauth|session|credential|secret|token|passw|payment|billing|checkout|invoice|stripe|paypal|privacy|consent|terms|legal|licen[cs]e)/i],
  ["data formats", /(?:schema|migrat|\.sql$|\.prisma$|\.proto$|(?:^|\/)store\/)/i],
  ["instructions to an AI", /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|(?:^|\/)\.(?:claude|cursor|agents)\//i],
  ["the gate's own list", /(?:^|\/)learning-paths\.json$/i],
];
const ADDS = [
  ["a network address", /\b(?:https?|wss?|ftp):\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b/i],
  ["a network call", /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|require\(\s*["'`](?:node:)?(?:https?|net|tls|dgram|dns)["'`]|from\s+["'](?:node:)?(?:https?|net|tls|dgram|dns)["']|\b(?:axios|urllib|requests|HttpClient|URLSession)\b/],
  ["running other programs or text as code", /child_process|\bexec(?:File|Sync|FileSync)?\s*\(|\bspawn(?:Sync)?\s*\(|\beval\s*\(|new\s+Function\s*\(|\bimport\s*\(|subprocess|os\.system|Process\.Start|Invoke-Expression|dangerouslySetInnerHTML|\.innerHTML\s*=/],
  ["a new library", /\brequire\(\s*["'`](?![./]|node:)[^"'`]+["'`]\s*\)|\bfrom\s+["'](?![./]|node:)[^"']+["']|^\s*import\s+["'](?![./]|node:)/m],
  ["secrets or the environment", /process\.env|secrets?\.|api[_-]?key|private[_-]?key|BEGIN [A-Z ]*KEY|password/i],
  ["switched-off checks", /\b(?:test|it|describe)\.(?:skip|only|todo)\b|\bxit\s*\(|\bxdescribe\s*\(|eslint-disable|@ts-ignore|@ts-nocheck|--no-verify/],
];
const plain = (p) => typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.split("/").some((x) => x === ".." || x === "." || x === "") && !/[\u0000-\u001f\\*?[\]]/.test(p);
/** A list allows whole folders ("src/screens/") and single files. */
const allowed = (paths, f) => paths.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p));
const NAMED = /^Learning-Entry:\s*(programs\/([a-z0-9][a-z0-9-]{0,59})\/learning-ledger\/(\d{8}-[0-9a-f]{12})\.json)@([0-9a-f]{40})\s+sha256:([0-9a-f]{64})\s*$/gm;
/** The one line that names the entry, or null. Two lines are no answer. */
function named(body) { const l = [...String(body || "").replace(/\r/g, "").matchAll(NAMED)]; return l.length === 1 ? { path: l[0][1], app: l[0][2], id: l[0][3], commit: l[0][4], sha256: l[0][5] } : null; }

/** pr: { state, draft, labels, body, base, defaultBranch, sameRepo }, files: [{ filename, previous_filename, status, additions, deletions, patch }], list: the text of learning-paths.json on the base branch or null,
 *  entry: the bytes of the ledger entry at its commit or null, onMain: that commit is in AI-Vault's main, checks: [{ name, status, conclusion }] → { ok, rows: [{ rule, ok, say }] } */
function judge({ pr, files, list, entry, onMain, checks }) {
  const rows = []; const rule = (name, ok, say = "") => rows.push({ rule: name, ok: !!ok, say: ok ? "" : say }); let paths = null; let app = "";
  rule("open, ready, labelled, into the main branch, from the repo itself", pr.state === "open" && !pr.draft && pr.labels.includes(LABEL) && pr.base === pr.defaultBranch && pr.sameRepo, "one of these does not hold");
  try { const j = JSON.parse(list); if (j && typeof j.app === "string" && Array.isArray(j.paths) && j.paths.length && j.paths.every((p) => plain(p.replace(/\/$/, "")))) { paths = j.paths; app = j.app; } } catch { /* no list */ }
  rule("the app has a list of allowed paths", paths, "without a list there is no automatic lane"); const names = files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]); const isTest = (f) => TEST.test(f); const code = files.filter((f) => !isTest(f.filename)); const lines = code.reduce((n, f) => n + f.additions + f.deletions, 0);
  rule("every changed file is on the list", paths && names.length > 0 && names.every((n) => plain(n) && (allowed(paths, n) || isTest(n))), `${paths ? names.filter((n) => !plain(n) || !(allowed(paths, n) || isTest(n))).length : names.length} are not`);
  rule(`at most ${MAX_FILES} files and ${MAX_LINES} lines without tests`, code.length > 0 && code.length <= MAX_FILES && lines <= MAX_LINES, `${code.length} files, ${lines} lines`);
  for (const [what, re] of NEVER) rule(`no change to ${what}`, !names.some((n) => re.test(n) && !(isTest(n) && what !== "dependencies" && what !== "the gate's own list" && what !== "instructions to an AI" && !/\.(?:ya?ml|sh|bash|ps1|psm1|bat|cmd)$/i.test(n) && !/(?:^|\/)\.github\//i.test(n))), "a file of that kind is changed");
  rule("every change can be read as text", files.every((f) => typeof f.patch === "string" || (f.additions === 0 && f.deletions === 0 && f.status === "renamed")), "a file is binary or too large to be shown");
  const added = files.map((f) => ({ test: isTest(f.filename), text: String(f.patch || "").split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)).join("\n") })); for (const [what, re] of ADDS) rule(`adds no ${what.replace(/^an? /, "")}`, !added.some((a) => (!a.test || what === "switched-off checks" || what === "a new library") && re.test(a.text)), "a line of that kind was added");
  rule("a test was added or changed", files.some((f) => isTest(f.filename) && f.status !== "removed" && f.additions > 0) && !files.some((f) => isTest(f.filename) && f.status === "removed"), "there is no new test, or one was removed");
  const own = checks.filter((c) => c.name !== "learning-gate"); rule("all checks are green", own.length > 0 && own.every((c) => c.status === "completed" && ["success", "skipped", "neutral"].includes(c.conclusion)) && own.some((c) => c.conclusion === "success"), own.length ? "one is red or still running" : "there are none");
  const n = named(pr.body); rule("it names one ledger entry of this app", n && n.app === app, "the line Learning-Entry is missing, doubled or of another app"); const sum = entry ? crypto.createHash("sha256").update(entry).digest("hex") : ""; rule("the entry is in AI-Vault's main at that commit, unchanged", n && onMain && sum === n.sha256, "it is not there, or its checksum is another one"); let e = null; try { e = JSON.parse(entry); } catch { /* not readable */ }
  rule("the entry is in the lane for small fixes, or approved as it is", n && e && e.id === n.id && e.app === app && ((["automatic", "sent"].includes(e.status) && e.class === "small" && Array.isArray(e.flags) && !e.flags.length) || (["approved", "sent"].includes(e.status) && e.approvedSum && e.approvedSum === e.sum)), "it is not"); return { ok: rows.every((r) => r.ok), rows };
}

async function main([repo, number]) {
  if (!/^ZeeCreations\/[A-Za-z0-9._-]+$/.test(repo || "") || !/^\d+$/.test(number || "")) throw new Error("usage: learning-gate.js ZeeCreations/<repo> <pull request number>");
  const api = async (token, p, raw = false) => { const r = await fetch(`https://api.github.com/${p}`, { headers: { Authorization: `Bearer ${token}`, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "learning-gate" } }); if (r.status === 404) return null; if (!r.ok) throw new Error(`GitHub answered ${r.status}`); return raw ? Buffer.from(await r.arrayBuffer()) : r.json(); };
  const all = async (token, p, key) => { const out = []; for (let page = 1; page <= 10; page++) { const j = await api(token, `${p}${p.includes("?") ? "&" : "?"}per_page=100&page=${page}`); const l = key ? j && j[key] : j; if (!l) break; out.push(...l); if (l.length < 100) return out; } throw new Error("the list could not be read completely"); };
  const { APP_TOKEN: a, VAULT_TOKEN: v } = process.env; const p = await api(a, `repos/${repo}/pulls/${number}`); if (!p) throw new Error("no such pull request"); const n = named(p.body); const list = await api(a, `repos/${repo}/contents/${LIST}?ref=${p.base.sha}`, true); let entry = null; let onMain = false; if (n) { entry = await api(v, `repos/${VAULT}/contents/${n.path}?ref=${n.commit}`, true); const c = await api(v, `repos/${VAULT}/compare/${n.commit}...main`); onMain = !!c && ["ahead", "identical"].includes(c.status); }
  const r = judge({ pr: { state: p.state, draft: p.draft, labels: p.labels.map((l) => l.name), body: p.body, base: p.base.ref, defaultBranch: p.base.repo.default_branch, sameRepo: !!p.head.repo && p.head.repo.full_name === p.base.repo.full_name }, files: await all(a, `repos/${repo}/pulls/${number}/files`), list: list && list.toString("utf8"), entry, onMain, checks: await all(a, `repos/${repo}/commits/${p.head.sha}/check-runs`, "check_runs") });
  const now = await api(a, `repos/${repo}/pulls/${number}`); if (now.head.sha !== p.head.sha) { r.ok = false; r.rows.push({ rule: "nothing changed while it was looked at", ok: false, say: "there is a newer commit" }); }
  const text = `## Learning gate: ${r.ok ? "pass" : "a person decides"}\n\n${repo} pull request ${number} at ${p.head.sha}\n\n| Rule | Result |\n|---|---|\n${r.rows.map((x) => `| ${x.rule} | ${x.ok ? "yes" : `**no**: ${x.say}`} |`).join("\n")}\n`; console.log(text); if (process.env.GITHUB_STEP_SUMMARY) require("node:fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, text); return r.ok ? 0 : 1;
}
if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`learning-gate: ${e.message}. A person decides.`); process.exit(1); });
module.exports = { judge, named, allowed, LABEL };
