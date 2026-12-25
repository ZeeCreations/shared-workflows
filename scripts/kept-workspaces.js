#!/usr/bin/env node
// Which programs keep their workspace between builds, and could read an earlier build's test results? (Dec 25 2026)
// Reads the workflows of every repo the publisher's App reaches, on the default branch. Read-only; prints repo, file and
// job names only. A job named here needs fresh-results or job-temp right after checkout (setup-route.js, keptJobs).
// Env: APP_TOKEN (App, ZeeCreations), VAULT_APP_TOKEN (App, AI-Vault).
"use strict";
const { reach } = require("./app-check");
const { keptJobs } = require("./setup-route");

async function scan(token, { reachFn = reach } = {}) {
  const r = await reachFn(token), out = { read: 0, unread: [], kept: [] };
  if (!r.ok) throw new Error(`the App's repo list could not be read (${r.why})`);
  for (const repo of r.repos.filter((x) => !x.endsWith("-releases"))) {
    const list = await r.gh.request("GET", `/repos/${repo}/contents/.github/workflows`);
    if (list.status === 404) { out.read++; continue; } // no workflows
    if (list.status !== 200) { out.unread.push(repo); continue; }
    let whole = true;
    for (const f of list.json.filter((x) => /\.ya?ml$/.test(x.name))) {
      const x = await r.gh.request("GET", `/repos/${repo}/contents/.github/workflows/${encodeURIComponent(f.name)}`);
      if (x.status !== 200 || !x.json?.content) { whole = false; continue; }
      for (const job of keptJobs(Buffer.from(x.json.content, "base64").toString("utf8"))) out.kept.push(`${repo}: ${job} (${f.name})`);
    }
    if (whole) out.read++; else out.unread.push(repo);
  }
  return out;
}

async function main() {
  let read = 0; const kept = [], unread = [];
  for (const t of [process.env.APP_TOKEN, process.env.VAULT_APP_TOKEN].filter(Boolean)) { const x = await scan(t); read += x.read; kept.push(...x.kept); unread.push(...x.unread); }
  const lines = [`Read the workflows of ${read} repos.`, ...unread.map((r) => `NOT READ ${r}`), ...kept.map((k) => `KEPT ${k}`)];
  if (!kept.length) lines.push("No job can read an earlier build's test results.");
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Kept workspaces\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  if (kept.length || unread.length) console.log(`::warning title=Kept workspaces::${kept.length} job(s) could read an earlier build's test results, ${unread.length} repo(s) not read`);
}

module.exports = { scan };
if (require.main === module) main().catch((e) => { console.log(`::error::${e.message}`); process.exit(1); });
