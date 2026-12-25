#!/usr/bin/env node
// App check (GitHub App brief, Zee Dec 13 2026): is the release GitHub App installed where the pipeline needs it?
// Run before any brief that depends on it, and in every registrar run.
//   - APP_TOKEN (ZeeCreations installation): must reach every app's public -Releases repo and private repo
//     named in AI-Vault programs/software-registry.json manifests.
//   - VAULT_APP_TOKEN (arpeggi5150 installation): must reach arpeggi5150/AI-Vault.
// Prints one line per repo, the rate limit of each installation token (calls left + reset), and exits 1 when a
// needed repo is missing. Env: VAULT_DIR (sparse AI-Vault clone with programs/), APP_TOKEN, VAULT_APP_TOKEN.
"use strict";
const fs = require("fs");
const path = require("path");
const { client } = require("./gh-api");

const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** Which repos the pipeline needs, from the registry + manifests. Pure (readManifest injected). */
function neededRepos(registry, readManifest) {
  const need = new Map(); // repo (lower case) -> why
  for (const e of registry.apps || []) {
    let m; try { m = readManifest(String(e.manifest_path || "")); } catch { continue; }
    if (!REPO_RE.test(String(m.public_repo || ""))) continue;
    need.set(m.public_repo.toLowerCase(), `${e.id}: public releases`);
    const stage = String(m.stage_repo || m.private_repo || "");
    if (REPO_RE.test(stage)) need.set(stage.toLowerCase(), `${e.id}: staged drafts`);
  }
  return need;
}

async function reach(token) {
  const gh = client(token);
  const repos = []; // /installation/repositories answers { repositories: [...] }
  for (let p = 1; p <= 20; p++) {
    const x = await gh.request("GET", `/installation/repositories?per_page=100&page=${p}`);
    if (x.status !== 200) return { ok: false, why: `HTTP ${x.status}: ${String(x.text).slice(0, 160)}`, repos, gh };
    repos.push(...x.json.repositories.map((v) => v.full_name.toLowerCase()));
    if (x.json.repositories.length < 100) break;
  }
  return { ok: true, repos, gh };
}

async function main() {
  const vault = path.resolve(process.env.VAULT_DIR || "vault");
  const lines = [];
  let bad = 0;
  const org = process.env.APP_TOKEN, mine = process.env.VAULT_APP_TOKEN;
  if (!org) { console.log("::error::No App token for ZeeCreations: set org secrets RELEASE_APP_ID + RELEASE_APP_PRIVATE_KEY and install the App on ZeeCreations (All repositories)."); process.exit(1); }
  const a = await reach(org);
  if (!a.ok) { console.log(`::error::ZeeCreations installation token refused: ${a.why}`); process.exit(1); }
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const need = neededRepos(registry, (p) => JSON.parse(fs.readFileSync(path.join(vault, p), "utf8")));
  for (const [repo, why] of need) {
    if (!repo.startsWith("zeecreations/")) continue;
    const ok = a.repos.includes(repo);
    if (!ok) bad++;
    lines.push(`${ok ? "OK  " : "MISS"} ${repo} (${why})`);
  }
  lines.push(`ZeeCreations installation: ${a.repos.length} repos. ${a.gh.rateLine()}`);
  if (mine) {
    const b = await reach(mine);
    const ok = b.ok && b.repos.includes("arpeggi5150/ai-vault");
    if (!ok) bad++;
    lines.push(`${ok ? "OK  " : "MISS"} arpeggi5150/AI-Vault (manifests + registry)${b.ok ? "" : `: ${b.why}`}`);
    lines.push(`arpeggi5150 installation: ${b.repos.length} repos. ${b.gh.rateLine()}`);
  } else { bad++; lines.push("MISS arpeggi5150/AI-Vault: no installation token (install the App on arpeggi5150, only AI-Vault)."); }
  for (const l of lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### GitHub App check\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  if (bad) { console.log(`::error::GitHub App is missing on ${bad} repo(s) the pipeline needs (see MISS lines).`); process.exit(1); }
  console.log("GitHub App reaches every repo the pipeline needs.");
}

module.exports = { neededRepos, reach };
if (require.main === module) main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
