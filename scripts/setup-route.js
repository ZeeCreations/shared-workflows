// Release, web and secret route of one program, for the Setup check (Zee hard rule, Dec 24 2026: no program hands Zee a
// runner, secret, signing key, publish, Master Board or web hosting step). Everything a first release needs must be in
// place BEFORE the build starts; what is missing here is what used to come up later as a "Needs you" item.
//   1. Library entry: AI-Vault's software registry lists the app and its manifest can be read.
//   2. Release route: the manifest's public_repo exists, is public, and the central publisher's App reaches it and the
//      repo the app stages in. So nobody publishes or deletes a release by hand.
//   3. Web route: the manifest names a Hosting site in the shared Firebase project (the publisher makes the site and
//      deploys it), or says that the app is self-hosted. So nobody picks a host.
//   4. Program-held secrets: the app's workflows use none that the central pipeline already holds.
//   5. Build disk: each job that checks code out on a build machine uses job-temp (or machine-care), so its test files
//      can't fill that machine and nobody has to clear a disk.
//   6. Test results: a job that keeps its workspace between builds empties the old test results first (fresh-results,
//      which job-temp also runs), so no test reads an earlier build's result as its own.
//   7. Cancel: no build machine job ignores a cancel (always() in its "if"), or a superseded run holds up the next one.
//   8. Build labels: every label set its jobs ask for (e.g. sm-build) is held by an online runner that serves the repo,
//      so no job waits for a label that somebody would have to add. Only when the caller could read the runner list.
//   9. Artifact storage: no job hands a build over as an Actions artifact, and no artifact upload can fail a job. The
//      storage is one small pot for all private repos, so one full pot would stop every program's release (Dec 26 2026).
// Read-only. Never prints a token or a secret's value.
"use strict";
const { stageRepoOf } = require("./publisher");
const { reach } = require("./app-check");
const { loadGenres, checkGenre } = require("./public-registry");

const VAULT = "ZeeCreations/AI-Vault";
/** AI-Vault moved to the org on Dec 26 2026. Manifests and callers may still use its old name, which GitHub redirects. Pure. */
const current = (repo) => String(repo || "").replace(/^arpeggi5150\/AI-Vault$/i, VAULT);
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const SITE_RE = /^[a-z0-9][a-z0-9-]{4,61}[a-z0-9]$/;
const FIREBASE_PROJECT = "gen-lang-client-0776257298"; // the project FIREBASE_SERVICE_ACCOUNT deploys to
const NO_PUBLIC_SITE = new Set(["self-hosted", "read-only"]); // served by the user's own copy, nothing to host
// What this repo already does for every program: board push, web deploy, signing, publishing, registration.
const CENTRAL = /MASTER_BOARD|FIREBASE|SIGNING_KEY|NOTION_TOKEN|VAULT_TOKEN|RUNNERS?_TOKEN|PUBLIC_TOKEN|RELEASES?(_TOKEN|_PAT)?$/;

/** Secret names a workflow text uses. Pure. */
function secretsIn(text) {
  const code = String(text || "").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  return [...new Set([...code.matchAll(/\bsecrets(?:\.|\[\s*['"])([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1].toUpperCase()))].filter((n) => n !== "GITHUB_TOKEN");
}

/** The workflow files that belong to this app. A repo that builds several apps: only files named after it or naming its
 *  Vault folder or public repo. Pure. */
function filesOf(files, { id, m, shared }) {
  if (!shared) return files;
  const dir = String(m.vault_path || "").replace(/^\/+|\/+$/g, "");
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = [dir, String(m.public_repo || "").split("/")[1]].filter(Boolean).map((s) => new RegExp(`(^|[^A-Za-z0-9-])${esc(s)}([^A-Za-z0-9-]|$)`));
  return files.filter((f) => f.name === `${id}.yml` || f.name.startsWith(`${id}-`) || names.some((r) => r.test(f.text)));
}

/** Verdict on program-held secrets. Pure. */
function secretVerdict(files) {
  const bad = [], other = new Set();
  for (const f of files) for (const n of secretsIn(f.text)) (CENTRAL.test(n) ? bad.push(`${n} (${f.name})`) : other.add(n));
  if (bad.length) return { ok: false, why: `held by the program, but the central pipeline does this: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? `none the central pipeline holds${other.size ? `; its own: ${[...other].join(", ")}` : ""}` : "no workflows yet" };
}

/** Jobs of one workflow text that check code out on a self-hosted machine without job-temp or machine-care. Pure. */
function diskJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1)
    .filter((j) => /self-hosted|^    runs-on:.*\$\{\{/m.test(j) && /uses:\s*actions\/checkout@/.test(j) && !/shared-workflows\/\.github\/actions\/(job-temp|machine-care)@/.test(j))
    .map((j) => j.match(/^  ([\w-]+):/)[1]);
}
/** Verdict on the build disk. Pure. */
function diskVerdict(files) {
  const bad = files.flatMap((f) => diskJobs(f.text).map((j) => `${j} (${f.name})`));
  if (bad.length) return { ok: false, why: `add ZeeCreations/shared-workflows/.github/actions/job-temp@main right after checkout in: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? "every build machine job cleans up after itself" : "no workflows yet" };
}

/**
 * Jobs of one workflow text that keep their workspace between builds (`clean: false`) and never empty test-results with
 * fresh-results or job-temp. Their tests could read an earlier build's result (Web AI Hub, Dec 25 2026). A job without
 * a test is named too: only its own code can tell. Pure.
 */
function keptJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1)
    .filter((j) => /self-hosted|^    runs-on:.*\$\{\{/m.test(j) && /uses:\s*actions\/checkout@/.test(j) && /\bclean:\s*["']?false\b/.test(j) && !/shared-workflows\/\.github\/actions\/(job-temp|fresh-results)@/.test(j))
    .map((j) => j.match(/^  ([\w-]+):/)[1]);
}

/** Verdict on kept workspaces. Pure. */
function keptVerdict(files) {
  const bad = files.flatMap((f) => keptJobs(f.text).map((j) => `${j} (${f.name})`));
  if (bad.length) return { ok: false, why: `the workspace is kept between builds, so a test could read an earlier build's result: add ZeeCreations/shared-workflows/.github/actions/fresh-results@main right after checkout in: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? "no job can read an earlier build's test results" : "no workflows yet" };
}

/**
 * Build machine jobs of one workflow text that ignore a cancel: `always()` in the job's own `if`. GitHub cancels a run by
 * asking each job's `if` again, and always() still says yes, so a job that waits for a machine keeps waiting. The run
 * that replaces it stays "pending" and never joins the line (Web AI Hub run 51753963684, Dec 25 2026: hours, until a
 * force-cancel). `!cancelled()` runs after a skipped or failed job just the same, but lets a cancel through.
 * Left out: a job that only runs for a release (it looks at outputs.publish), and one that already asks for "cancelled".
 * Pure.
 */
function stubbornJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  const cond = (j) => (j.match(/^    if:([\s\S]*?)(?=^ {4}[A-Za-z_-]+:|(?![\s\S]))/m) || [])[1] || "";
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1)
    .filter((j) => /^    runs-on:/m.test(j) && /self-hosted|^    runs-on:.*\$\{\{/m.test(j))
    .filter((j) => /\balways\(\)/.test(cond(j)) && !/cancelled/.test(cond(j)) && !/outputs\.publish\s*==\s*'true'/.test(cond(j)))
    .map((j) => j.match(/^  ([\w-]+):/)[1]);
}
/** Verdict on jobs that ignore a cancel. Pure. */
function stubbornVerdict(files) {
  const bad = files.flatMap((f) => stubbornJobs(f.text).map((j) => `${j} (${f.name})`));
  if (bad.length) return { ok: false, why: `these jobs ignore a cancel and then hold up the next build: write !cancelled() instead of always() in the job's "if" in: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? "every build machine job lets a cancel through" : "no workflows yet" };
}

/**
 * Build machine jobs of one workflow text that do the same work twice: the workflow runs for a pull request and again for the
 * merge, and the job never looks at the plan's `skip` (README, "Build once"). Zee, Dec 25 2026: no program ever repeats work.
 * Left out: a job that only runs for a release or never checks code out. Pure.
 */
function twiceJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  const on = code.slice(0, at); if (!/\bpull_request\b/.test(on) || !/\bpush\b/.test(on)) return [];
  const cond = (j) => (j.match(/^    if:([\s\S]*?)(?=^ {4}[A-Za-z_-]+:|(?![\s\S]))/m) || [])[1] || "";
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1)
    .filter((j) => /^    runs-on:.*(self-hosted|\$\{\{)/m.test(j) && /uses:\s*actions\/checkout@/.test(j))
    .filter((j) => !/outputs\.(skip|reuse)\b/.test(cond(j)) && !/outputs\.publish\s*==\s*'true'/.test(cond(j)))
    .map((j) => j.match(/^  ([\w-]+):/)[1]);
}
/** Verdict on work done twice. Pure. */
function twiceVerdict(files) {
  const bad = files.flatMap((f) => twiceJobs(f.text).map((j) => `${j} (${f.name})`));
  if (bad.length) return { ok: false, why: `a merge builds and tests the code again that just passed on the pull request: follow "Build once" in the shared-workflows README in: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? "no job repeats on the merge what the pull request already did" : "no workflows yet" };
}

/**
 * Jobs of one workflow text that hand a release over, or publish it, only when the Windows AND the Mac build are there: they
 * write stage-ready.json or make the release, and need a job of each. Zee, Dec 26 2026: Windows never waits for the Mac (README). A program that waits
 * inside its own script can't be seen here; the publisher names it at its next release. Pure.
 */
function waitingJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1).filter((j) => {
    const needs = ((j.match(/^    needs:([\s\S]*?)(?=^ {4}[A-Za-z_-]+:|(?![\s\S]))/m) || [])[1] || "").match(/[\w-]+/g) || [];
    const has = (re) => needs.some((n) => re.test(n) && !/^plan/.test(n));
    return /stage-ready|gh release (create|edit)/.test(j) && has(/(^|[-_])mac(os)?([-_]|$)/i) && has(/(^|[-_])win(dows)?([-_]|$)/i);
  }).map((j) => j.match(/^  ([\w-]+):/)[1]);
}
/** Verdict on a release that waits for both platforms. Pure. */
function waitingVerdict(files) {
  const bad = files.flatMap((f) => waitingJobs(f.text).map((j) => `${j} (${f.name})`));
  if (bad.length) return { ok: false, why: `Windows waits for the Mac: let each platform hand over its own build (action hand-over, README "Windows never waits for the Mac") in: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? "no release job waits for both platforms" : "no workflows yet" };
}

/**
 * Jobs of one workflow text that stop when GitHub's artifact storage is full: they download an artifact (a handover
 * between jobs), or upload one in a step without `continue-on-error: true`. The storage is shared by all private repos
 * (KiD17 run 51903243135, Dec 26 2026: "Artifact storage quota has been hit"). As [job, "download" | "upload"]. Pure.
 */
function artifactJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1).flatMap((j) => {
    const name = j.match(/^  ([\w-]+):/)[1], list = j.match(/^    steps:.*\n( +)- /m);
    if (!list) return [];
    const steps = j.slice(j.search(/^    steps:/m)).split(new RegExp(`^(?=${list[1]}- )`, "m")).slice(1);
    if (steps.some((s) => /uses:\s*["']?actions\/download-artifact@/.test(s))) return [[name, "download"]];
    const may = /^    continue-on-error:\s*true\b/m.test(j);
    return !may && steps.some((s) => /uses:\s*["']?actions\/upload-artifact@/.test(s) && !/^\s*(?:- )?continue-on-error:\s*true\b/m.test(s)) ? [[name, "upload"]] : [];
  });
}
/** Verdict on artifact storage. Pure. */
function artifactVerdict(files) {
  const all = files.flatMap((f) => artifactJobs(f.text).map(([j, kind]) => [`${j} (${f.name})`, kind])), of = (k) => all.filter((x) => x[1] === k).map((x) => x[0]);
  const down = of("download"), up = of("upload"), why = [];
  if (down.length) why.push(`hand builds over in the staged draft release, not as an Actions artifact, in: ${down.join(", ")}`);
  if (up.length) why.push(`add "continue-on-error: true" to the upload-artifact step in: ${up.join(", ")}`);
  if (why.length) return { ok: false, why: `full artifact storage would stop the job: ${why.join("; ")}` };
  return { ok: true, why: files.length ? "full artifact storage stops no job" : "no workflows yet" };
}

/**
 * Jobs of one workflow text that run on a Windows machine with PowerShell 7 (`shell: pwsh`). PowerShell 7 is not on
 * every build PC, and a runner service may not find it: Money Grows' Windows job failed on R7-WIN11 on Dec 22 2026 with
 * "pwsh: command not found". Windows PowerShell (`shell: powershell`) ships with Windows. Pure.
 */
function pwshJobs(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), at = code.search(/^jobs:\s*$/m);
  if (at < 0) return [];
  const top = /^defaults:[\s\S]*?^\s+shell:\s*pwsh\b/m.test(code.slice(0, at));
  return code.slice(at).split(/^(?=  [A-Za-z_][\w-]*:\s*(?:#.*)?$)/m).slice(1)
    .filter((j) => /^    runs-on:.*windows/im.test(j) || /^    runs-on:\s*\n(?:\s+-.*\n)*\s+-\s*windows\b/im.test(j))
    .filter((j) => /^\s+shell:\s*pwsh\b/m.test(j) || (top && !/^\s+shell:/m.test(j)))
    .map((j) => j.match(/^  ([\w-]+):/)[1]);
}
/** Verdict on the Windows shell. Pure. */
function shellVerdict(files) {
  const bad = files.flatMap((f) => pwshJobs(f.text).map((j) => `${j} (${f.name})`));
  if (bad.length) return { ok: false, why: `use "shell: powershell" (Windows PowerShell, always there) instead of "shell: pwsh" in: ${bad.join(", ")}` };
  return { ok: true, why: files.length ? "no Windows job needs PowerShell 7" : "no workflows yet" };
}

/** The label sets that the jobs of one workflow text ask for on self-hosted machines; expressions are left out. Pure. */
function labelSets(text) {
  const code = String(text || "").split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"), sets = [];
  const clean = (list) => list.map((s) => s.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  for (const m of code.matchAll(/^    runs-on:[ \t]*\[([^\]\n]*)\]/gm)) sets.push(clean(m[1].split(",")));
  for (const m of code.matchAll(/^    runs-on:[ \t]*(?:#.*)?\n((?:[ ]{4,}-[ ].*(?:\n|$))+)/gm)) sets.push(clean(m[1].split("\n").map((l) => l.replace(/^\s*-\s+/, ""))));
  for (const m of code.matchAll(/^    runs-on:[ \t]*(self-hosted)[ \t]*(?:#.*)?$/gm)) sets.push([m[1]]);
  return sets.filter((s) => s.includes("self-hosted") && !s.some((l) => l.includes("${{")));
}
/** Verdict on the build labels. runners = the org runners that serve the repo. "mac-open" is on and off the Mac by design
 *  (mac-line.js), so a Mac always counts as having it. Pure. */
function labelVerdict(files, runners) {
  const online = runners.filter((r) => r?.status === "online").map((r) => ({ name: r.name, labels: (r.labels || []).map((l) => String(l?.name || l).toLowerCase()) }));
  for (const r of online) if (r.labels.includes("macos")) r.labels.push("mac-open");
  const seen = new Map();
  for (const f of files) for (const s of labelSets(f.text)) seen.set(s.join(", "), s);
  const rows = [...seen].map(([key, s]) => [key, online.filter((r) => s.every((l) => r.labels.includes(l.toLowerCase()))).map((r) => r.name)]);
  const bad = rows.filter(([, n]) => !n.length).map(([k]) => `[${k}]`);
  if (bad.length) return { ok: false, why: `no online runner that serves this repo has ${bad.join(" or ")}: ask only for labels a runner has (sm-build only for a job that starts a new, unsigned program)` };
  return { ok: true, why: rows.length ? rows.map(([k, n]) => `[${k}]: ${n.join(", ")}`).join("; ") : "no fixed self-hosted labels to check" };
}

/**
 * What the release read-back asks of the library entry (await-registration.js recordGap), asked before any build: a genre on
 * the closed list, a name, a kind and a version. BackupPerfect 0.1.0 was public and registered, and its release run still
 * failed on the genre (run 51854862054, Dec 26 2026). Pure.
 */
function entryVerdict(m, file, lists = loadGenres()) {
  const g = checkGenre(m, lists), miss = ["name", "kind", "version"].filter((k) => !m[k]);
  const bad = [g.ok ? "" : `${g.problem}${g.genre ? " (data/genres.json)" : ""}`, ...miss.map((k) => `no ${k}`)].filter(Boolean);
  return bad.length ? { ok: false, why: `${file}: ${bad.join(", ")}` } : { ok: true, why: `${file}, genre ${g.genre}` };
}

/** Verdict on the web route, from the manifest. Pure. */
function webVerdict(m) {
  const w = m.web || {};
  if (m.kind === "library" && !w.firebase_site) return { ok: true, why: "a library: no web version" };
  if (NO_PUBLIC_SITE.has(w.kind)) return { ok: true, why: `${w.kind}: nothing to host` };
  if (!w.firebase_site) return { ok: false, why: `the manifest names no web.firebase_site (standard: a site in ${FIREBASE_PROJECT}; the publisher makes it), or web.kind "self-hosted"` };
  if (!SITE_RE.test(w.firebase_site)) return { ok: false, why: `web.firebase_site "${w.firebase_site}" is not a Hosting site id` };
  if (w.firebase_project !== FIREBASE_PROJECT) return { ok: false, why: `web.firebase_project is "${w.firebase_project || ""}"; the publisher deploys only to ${FIREBASE_PROJECT}` };
  return { ok: true, why: `${w.firebase_site}.web.app, deployed by the publisher` };
}

/** All rows: [what, ok, why][]. env: ORG_APP_TOKEN (App, ZeeCreations), VAULT_APP_TOKEN (App, AI-Vault). */
async function routeRows({ app, repo, env, runners = null, fetchFn = fetch, reachFn = reach }) {
  repo = current(repo);
  const rows = [], add = (what, v) => rows.push([what, v.ok, v.why]);
  const get = async (url, token, raw) => {
    const headers = { Accept: raw ? "application/vnd.github.raw" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-setup-check", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    try { const r = await fetchFn(url, { headers }); return { status: r.status, body: r.ok ? (raw ? await r.text() : await r.json()) : null }; } catch (e) { return { status: 0, body: null, why: e.message }; }
  };
  const api = (p, token, raw) => get(`https://api.github.com/repos/${p}`, token, raw);
  const tokenFor = (r) => (r.toLowerCase().startsWith("zeecreations/") ? env.ORG_APP_TOKEN : env.VAULT_APP_TOKEN);

  // 0. The build repo itself. Making it is part of setup, so it is the first thing named.
  const built = await api(repo, tokenFor(repo));
  if (built.status === 404) add("build repo", { ok: false, why: `${repo} does not exist, or the publisher's App is not installed on it: Muse makes it (private) as part of setup` });

  // 1. Library entry
  let reg = null, m = null, entry = null;
  const rr = await api(`${VAULT}/contents/programs/software-registry.json`, env.VAULT_APP_TOKEN, true);
  try { reg = JSON.parse(rr.body); } catch { /* below */ }
  if (!Array.isArray(reg?.apps)) { add("library entry", { ok: false, why: `the software registry could not be read (HTTP ${rr.status}): release route unverified` }); return rows; }
  entry = reg.apps.find((a) => a.id === app);
  if (!entry) { add("library entry", { ok: false, why: `${app} is not in programs/software-registry.json: add its manifest and entry first` }); return rows; }
  const mr = await api(`${VAULT}/contents/${String(entry.manifest_path || "").split("/").map(encodeURIComponent).join("/")}`, env.VAULT_APP_TOKEN, true);
  try { m = JSON.parse(mr.body); } catch { /* below */ }
  if (!m) { add("library entry", { ok: false, why: `its manifest ${entry.manifest_path || "(none named)"} could not be read (HTTP ${mr.status})` }); return rows; }
  add("library entry", entryVerdict(m, entry.manifest_path));

  // 2. Release route
  const pub = String(m.public_repo || ""), stage = current(stageRepoOf(m));
  const reached = new Map();
  const canReach = async (r) => {
    const t = tokenFor(r); if (!t) return "no App token";
    if (!reached.has(t)) reached.set(t, await reachFn(t).catch((e) => ({ ok: false, why: e.message, repos: [] })));
    const x = reached.get(t);
    return x.repos.includes(r.toLowerCase()) ? "" : x.ok ? "the publisher's App is not installed on it" : `the App's repo list could not be read (${x.why})`;
  };
  const release = await (async () => {
    if (!REPO_RE.test(pub)) return "the manifest names no public_repo";
    if (!stage) return "the manifest names no stage_repo or private_repo";
    if (stage.toLowerCase() !== repo.toLowerCase()) return `the manifest stages in ${stage}, but the program is built in ${repo}`;
    const p = await api(pub, tokenFor(pub));
    if (p.status !== 200) return `${pub} could not be read (HTTP ${p.status}): create it as a public repo`;
    if (p.body.private !== false) return `${pub} is not public`;
    for (const r of [pub, stage]) { const why = await canReach(r); if (why) return `${r}: ${why}`; }
    return "";
  })();
  add("release route", release ? { ok: false, why: release } : { ok: true, why: `${stage} -> central publisher -> ${pub}` });

  // 3. Web route
  add("web route", webVerdict(m));

  // 4. Program-held secrets
  const token = tokenFor(repo), list = await api(`${repo}/contents/.github/workflows`, token);
  const known = list.status === 404 ? await api(repo, token) : null; // no folder, or no access to the repo?
  if (list.status !== 200 && known?.status !== 200) add("program-held secrets", { ok: false, why: `${repo}'s workflows could not be read (HTTP ${list.status}): unverified` });
  else {
    const files = []; let miss = "";
    for (const f of (list.body || []).filter((x) => /\.ya?ml$/.test(x.name))) {
      const r = await api(`${repo}/contents/.github/workflows/${encodeURIComponent(f.name)}`, token, true);
      if (r.status === 200) files.push({ name: f.name, text: r.body }); else miss = `${f.name} (HTTP ${r.status})`;
    }
    const shared = repo.toLowerCase() === VAULT.toLowerCase();
    const own = filesOf(files, { id: app, m, shared }), unread = { ok: false, why: `could not read ${miss}: unverified` };
    add("program-held secrets", miss ? unread : secretVerdict(own));
    add("build disk", miss ? unread : diskVerdict(own));
    add("test results", miss ? unread : keptVerdict(own));
    add("cancel", miss ? unread : stubbornVerdict(own));
    add("work twice", miss ? unread : twiceVerdict(own));
    add("own pace", miss ? unread : waitingVerdict(own));
    add("artifact storage", miss ? unread : artifactVerdict(own));
    add("Windows shell", miss ? unread : shellVerdict(own));
    if (runners) add("build labels", miss ? unread : labelVerdict(own, runners));
  }
  return rows;
}

module.exports = { secretsIn, filesOf, secretVerdict, diskJobs, diskVerdict, keptJobs, keptVerdict, stubbornJobs, stubbornVerdict, twiceJobs, twiceVerdict, waitingJobs, waitingVerdict, artifactJobs, artifactVerdict, pwshJobs, shellVerdict, labelSets, labelVerdict, entryVerdict, webVerdict, routeRows, FIREBASE_PROJECT };
