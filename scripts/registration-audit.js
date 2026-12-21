#!/usr/bin/env node
// Registration audit (Zee Dec 21 2026, permanent rule: "every program setup/release must include the Registrar step;
// no release is complete without registration proof"). Runs after the registrar's AUDIT pass in public-registry.yml.
//
// For every app in AI-Vault programs/software-registry.json whose manifest names a public -Releases repo:
//   1. Registrar step: the repo that builds it (stage_repo, else private_repo) must have a release workflow that
//      waits on the central registrar (await-registration.yml) or registers + reads back itself (register.yml AND
//      check-registration.yml). In a repo that builds several apps (AI-Vault), only workflows naming the app count.
//   2. Registration: the registrar's read-back of its newest public release (registrar-report.json audit_results:
//      ok / fixed (backfilled) / registered / gap).
//   3. Software Manager visible: the raw public-registry.json (no sign-in) shows it at that version and release.
// Writes registration-audit.md + registration-audit.json, exit 1 when any app has a gap.
// Env: VAULT_DIR, APP_TOKEN (ZeeCreations App installation), VAULT_REPO_TOKEN (AI-Vault), REPORT (registrar report),
//      PUBLIC_REGISTRY (URL or file), OUTPUT (default registration-audit.md).
"use strict";
const fs = require("fs");
const path = require("path");
const { registeredIn } = require("./await-registration");

const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** Does this workflow text call the Registrar step? Pure. */
function hasRegistrarStep(text) {
  const t = String(text || "");
  if (/shared-workflows\/\.github\/workflows\/await-registration\.yml@/.test(t)) return "await-registration";
  if (/shared-workflows\/\.github\/workflows\/register\.yml@/.test(t) && /shared-workflows\/\.github\/workflows\/check-registration\.yml@/.test(t)) return "register + check-registration";
  return "";
}
/** Step verdict for one app from its build repo's workflow files ({ name, text }[]). Pure.
 *  shared: the repo builds several apps, so only files naming the app (id or public repo name) count. */
function stepVerdict(files, { id, publicRepo, shared }) {
  const pubName = String(publicRepo || "").split("/")[1] || "\u0000";
  // Shared repo: the workflow that publishes to this app's own -Releases repo (exact name: Kami-Garden-Releases is not
  // Kami-Garden-Music-Editor-Releases), else one named exactly <id>-release.yml / <id>.yml.
  const names = (f) => new RegExp(`(^|[^A-Za-z0-9-])${pubName.replace(/[.-]/g, "\\$&")}([^A-Za-z0-9-]|$)`).test(f.text);
  const rel = !shared ? files : files.filter(names).length ? files.filter(names) : files.filter((f) => f.name === `${id}-release.yml` || f.name === `${id}.yml`);
  if (!rel.length) return { ok: false, why: shared ? "no release workflow names this app" : "no workflows" };
  const hit = rel.map((f) => ({ f: f.name, how: hasRegistrarStep(f.text) })).find((x) => x.how);
  return hit ? { ok: true, why: `${hit.f}: ${hit.how}` } : { ok: false, why: `no Registrar step in ${rel.map((f) => f.name).join(", ")}` };
}

async function workflows(repo, token) {
  const h = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-registration-audit" };
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/.github/workflows`, { headers: h });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub ${res.status} listing ${repo} workflows`);
  const out = [];
  for (const f of (await res.json()).filter((x) => /\.ya?ml$/.test(x.name))) {
    const r = await fetch(`https://api.github.com/repos/${repo}/contents/.github/workflows/${encodeURIComponent(f.name)}`, { headers: { ...h, Accept: "application/vnd.github.raw" } });
    if (r.ok) out.push({ name: f.name, text: await r.text() });
  }
  return out;
}

async function main() {
  const vault = path.resolve(process.env.VAULT_DIR || "vault");
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  let rep = { audit_results: [], registered: [], failed: [] };
  try { rep = JSON.parse(fs.readFileSync(process.env.REPORT || "registrar-report.json", "utf8")); } catch { /* registrar did not run */ }
  const src = process.env.PUBLIC_REGISTRY || "https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/public-registry.json";
  const sm = /^https?:/.test(src) ? await (await fetch(`${src}?t=${Date.now()}`)).json() : JSON.parse(fs.readFileSync(src, "utf8"));
  const tokenFor = (repo) => (/^arpeggi5150\//i.test(repo) ? process.env.VAULT_REPO_TOKEN : process.env.APP_TOKEN) || "";

  const apps = [];
  for (const e of registry.apps || []) {
    let m; try { m = JSON.parse(fs.readFileSync(path.join(vault, String(e.manifest_path || "")), "utf8")); } catch { continue; }
    if (!REPO_RE.test(String(m.public_repo || ""))) continue;
    apps.push({ id: e.id, m, build: String(m.stage_repo || m.private_repo || "") });
  }
  const perRepo = new Map();
  for (const a of apps) perRepo.set(a.build.toLowerCase(), (perRepo.get(a.build.toLowerCase()) || 0) + 1);
  const cache = new Map();
  const rows = [];
  for (const a of apps) {
    const row = { id: a.id, step: null, registration: null, sm: null };
    // 1. Registrar step in the release workflow.
    if (!REPO_RE.test(a.build)) row.step = { ok: false, why: "manifest names no private_repo / stage_repo" };
    else {
      const k = a.build.toLowerCase();
      try {
        if (!cache.has(k)) cache.set(k, await workflows(a.build, tokenFor(a.build)));
        row.step = stepVerdict(cache.get(k), { id: a.id, publicRepo: a.m.public_repo, shared: perRepo.get(k) > 1 });
      } catch (err) { row.step = { ok: false, why: `could not read ${a.build} workflows (${err.message})` }; }
    }
    // 2. Registration read-back (registrar AUDIT pass).
    const ar = (rep.audit_results || []).filter((x) => x.id === a.id).pop();
    const smApp = (sm.apps || []).find((x) => x.id === a.id);
    if (!smApp?.release) row.registration = { ok: true, why: "no public release yet" };
    else if (!ar) row.registration = { ok: false, why: "not read back by the registrar audit" };
    else row.registration = { ok: !["gap", "not checked"].includes(ar.result), why: `${ar.result}${ar.version ? ` ${ar.version}` : ""}${ar.why ? `: ${ar.why}` : ""}` };
    // 3. Software Manager view.
    if (!smApp?.release) row.sm = { ok: !!smApp, why: smApp ? "listed (no release)" : "not in the public registry" };
    else if (ar?.version) { const v = registeredIn(sm, a.id, ar.version); row.sm = { ok: v.ok, why: v.words }; }
    else row.sm = { ok: false, why: `listed at ${smApp.manifest?.version}, release ${smApp.release.tag_name}, registration not proven` };
    rows.push(row);
  }
  const gaps = rows.filter((r) => !r.step.ok || !r.registration.ok || !r.sm.ok);
  const cell = (c) => `${c.ok ? "✅" : "❌"} ${String(c.why).replace(/\|/g, "/")}`;
  const md = [`# Registration audit ${new Date().toISOString()}`, "",
    `${rows.length} programs with public builds; ${gaps.length} with a gap. Backfilled this run: ${(rep.audit_results || []).filter((x) => /fixed|registered/.test(x.result)).map((x) => `${x.id} ${x.version}`).join(", ") || "none"}.`, "",
    "| Program | Registrar step in release workflow | Registration read-back | Software Manager visible |", "| --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.id} | ${cell(r.step)} | ${cell(r.registration)} | ${cell(r.sm)} |`)].join("\n") + "\n";
  fs.writeFileSync(process.env.OUTPUT || "registration-audit.md", md);
  fs.writeFileSync((process.env.OUTPUT || "registration-audit.md").replace(/\.md$/, ".json"), JSON.stringify({ rows, gaps: gaps.map((g) => g.id) }, null, 1) + "\n");
  console.log(md);
  if (gaps.length) { console.log(`::error::Registration audit: ${gaps.length} program(s) with a gap: ${gaps.map((g) => g.id).join(", ")}`); process.exit(1); }
}

module.exports = { hasRegistrarStep, stepVerdict };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
