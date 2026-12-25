// Which machines does an app's release workflow really build on? (Kami Garden 1.2.3567, Dec 25 2026: it ships a Mac
// version that its Windows job makes, so the runner gate asked for a Mac that no release of it ever uses.)
// The runner gate (registrar-gates.js) asks this only when a platform the app SHIPS for has no runner. The answer can
// clear that platform in one case: the app's own release workflow has no job on it, and visibly makes its files in a
// job on another platform. Anything this cannot read with certainty is "can't tell", which keeps the gate failing.
"use strict";
const NAME = { windows: "Windows", macos: "macOS" };
// Labels that name one machine instead of its system. backup-builder: LuisV-PC (kami-garden-release.yml, 1.2.5620).
const CUSTOM = { "backup-builder": "windows" };
// Jobs from here that build nothing.
const NOT_BUILDS = /^ZeeCreations\/shared-workflows\/\.github\/workflows\/(await-registration|register|check-registration|notify-registrar)\.yml@/i;
// Proof that a workflow makes a platform's files.
const MAKES = { macos: /-mac(?:os)?\.zip\b|\.dmg\b|\s--mac\b/i, windows: /-win(?:dows)?(?:-x64)?\.zip\b|\.exe\b|\s--win\b/i };

/** Labels of one job → "windows" | "macos" | "linux" | "" (can't tell). Pure. */
function systemOf(labels) {
  const found = new Set();
  for (const raw of labels) {
    const l = String(raw).trim().toLowerCase();
    if (/^windows(-|$)/.test(l)) found.add("windows"); else if (/^macos(-|$)/.test(l)) found.add("macos"); else if (/^(ubuntu|linux)(-|$)/.test(l)) found.add("linux"); else if (CUSTOM[l]) found.add(CUSTOM[l]);
  }
  return found.size === 1 ? [...found][0] : "";
}

/** One runs-on value → the systems it can mean, or null (can't tell). An expression counts only when every outcome is
 *  written out in it: `a && '["self-hosted","Windows"]' || 'macos-latest'`. Pure. */
function runsOnSystems(value) {
  const list = (t) => { const s = t.trim(); return (s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1).split(",") : [s]).map((x) => x.trim().replace(/^["']|["']$/g, "")); };
  let v = String(value).trim(), outcomes;
  if (v.includes("${{")) {
    const m = /^["']?\$\{\{([\s\S]*)\}\}["']?$/.exec(v); if (!m || m[1].includes("${{")) return null;
    v = m[1].trim(); const f = /^fromJSON\(([\s\S]*)\)$/i.exec(v); if (f) v = f[1];
    outcomes = v.split("||").map((x) => /^'([^']*)'$/.exec(x.split("&&").pop().trim())?.[1]);
    if (outcomes.some((x) => !x)) return null;
  } else outcomes = [v];
  const systems = outcomes.map((o) => systemOf(list(o)));
  return systems.some((s) => !s) ? null : [...new Set(systems)];
}

/** Workflow text without comments, as lines. Pure. */
const linesOf = (text) => String(text || "").split(/\r?\n/).map((l) => (/^\s*#/.test(l) ? "" : l.replace(/\s+#.*$/, "")));

/** Every runs-on value of a workflow, and every reusable workflow it calls. Pure. */
function jobsOf(text) {
  const lines = linesOf(text), runsOn = [], calls = [];
  for (let i = 0; i < lines.length; i++) {
    const u = /^\s+uses:\s*["']?([^\s"']*\.github\/workflows\/[^\s"']+)/.exec(lines[i]); if (u) calls.push(u[1]);
    const r = /^(\s+)runs-on:\s*(.*)$/.exec(lines[i]); if (!r) continue;
    if (r[2].trim()) { runsOn.push(r[2].trim()); continue; }
    const items = []; // a block list; a runner group (group: / labels:) stays unreadable on purpose
    for (let k = i + 1; k < lines.length && (/^\s*$/.test(lines[k]) || lines[k].search(/\S/) >= r[1].length); k++) { const it = /^\s*-\s+(.+)$/.exec(lines[k]); if (it) items.push(it[1].trim()); else if (lines[k].trim()) break; }
    runsOn.push(items.length ? `[${items.join(",")}]` : "?");
  }
  return { runsOn, calls };
}

/** The workflow files that belong to one app: they name its public repo or its id, or are called <id>-release.yml /
 *  <id>.yml. Exact names: kami-garden is not kami-garden-music-editor. Pure. */
function filesOf(files, { id = "", publicRepo = "" }) {
  const names = [String(publicRepo).split("/")[1], id].filter(Boolean).map((n) => new RegExp(`(^|[^A-Za-z0-9-])${n.replace(/[.-]/g, "\\$&")}([^A-Za-z0-9-]|$)`));
  return files.filter((f) => (id && (f.name === `${id}-release.yml` || f.name === `${id}.yml`)) || names.some((n) => n.test(linesOf(f.text).join("\n"))));
}

/** Can the platform `missing` be left out of the runner gate for this app? Pure.
 *  → { ok: true, on: ["windows"], why } : it is made on `on`, which the gate must then find runners for
 *  → { ok: false, why }                 : it has a job there, or can't tell */
function builtElsewhere(files, app, missing) {
  const mine = filesOf(files, app), systems = new Set(), seen = new Set();
  const no = (why) => ({ ok: false, why });
  if (!mine.length) return no("can't tell where it is built: no workflow names this app");
  const queue = [...mine];
  while (queue.length) {
    const f = queue.shift(); if (seen.has(f.name)) continue; seen.add(f.name);
    const { runsOn, calls } = jobsOf(f.text);
    for (const v of runsOn) { const s = runsOnSystems(v); if (!s) return no(`can't tell where it is built: ${f.name} has a job with runs-on ${v.slice(0, 80)}`); s.forEach((x) => systems.add(x)); }
    for (const c of calls) {
      if (NOT_BUILDS.test(c)) continue;
      const local = /^\.\/\.github\/workflows\/([^/@]+)$/.exec(c), hit = local && files.find((x) => x.name === local[1]);
      if (!hit) return no(`can't tell where it is built: ${f.name} calls ${c}`);
      queue.push(hit);
    }
  }
  if (systems.has(missing)) return no(`its workflow has a ${NAME[missing]} job`);
  const on = ["windows", "macos"].filter((p) => systems.has(p));
  if (!on.length) return no("can't tell where it is built: its workflow has no Windows or macOS job");
  const maker = files.find((f) => seen.has(f.name) && MAKES[missing].test(linesOf(f.text).join("\n")));
  if (!maker) return no(`can't tell where its ${NAME[missing]} files are made: its workflow has no ${NAME[missing]} job and does not name them`);
  return { ok: true, on, why: `${NAME[missing]}: no runner needed, ${maker.name} makes those files on ${on.map((p) => NAME[p]).join(" + ")}` };
}

/** All workflow files of a repo. Throws when any of them can't be read, so a missing one never looks like "no job". */
async function readWorkflows(repo, { fetchFn = fetch, token = "" }) {
  const h = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-registrar", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const url = `https://api.github.com/repos/${repo}/contents/.github/workflows`;
  const r = await fetchFn(url, { headers: h }); if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Promise.all((await r.json()).filter((x) => /\.ya?ml$/.test(x.name)).map(async (x) => {
    const t = await fetchFn(`${url}/${encodeURIComponent(x.name)}`, { headers: { ...h, Accept: "application/vnd.github.raw" } });
    if (!t.ok) throw new Error(`${x.name}: HTTP ${t.status}`);
    return { name: x.name, text: await t.text() };
  }));
}
module.exports = { systemOf, runsOnSystems, jobsOf, filesOf, builtElsewhere, readWorkflows };
