#!/usr/bin/env node
// software-list — keeps the Notion list "ZeeCreations Software" equal to the public registry, so nobody sets a version there
// by hand (Zee, Dec 24 2026: no manual steps). Runs after public-registry.json is built, matched by "Registry ID".
//   - a run for one app changes that app's Version only; a full run looks at every row
//   - a full run also adds the row of a program that has a public release and none yet (full runs never overlap, so a row
//     can't be added twice)
//   - only rows that differ are written, and each write is read back; a version never goes backwards; no row is removed
// Env: NOTION_TOKEN, OUT_DIR (holds public-registry.json), ONLY (one app id), DRY_RUN ("true": print only), LIST_DB_ID.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { compareVersions } = require("./registrar.js");
const DB = process.env.LIST_DB_ID || "43ca6f3f-cca7-8161-a92d-e8374ca1d169";
const PLATFORM = { windows: "Windows", macos: "Mac", web: "Web" };
const STATUS = ["Current", "In Progress", "Pre-release", "Test — unsigned", "Past"];
const text = (p) => (p?.title || p?.rich_text || []).map((t) => t.plain_text || "").join("").trim();
const rich = (s) => ({ rich_text: [{ text: { content: String(s).slice(0, 2000) } }] });

/** The version a program is registered at (a source-versioned app's manifest runs ahead of its builds). Pure. */
const versionOf = (a) => String(a.manifest?.registered?.version || a.manifest?.version || "");
/** What to write. Pure. → { change: [{ page, id, from, to }], add: [app], behind: [words] } */
function plan(apps, rows, only = "") {
  const byId = new Map(rows.map((r) => [text(r.properties["Registry ID"]), r])); const out = { change: [], add: [], behind: [] };
  for (const a of apps) {
    if ((only && a.id !== only) || !a.public || !a.release || !versionOf(a)) continue;
    const row = byId.get(a.id), to = versionOf(a);
    if (!row) { if (!only) out.add.push(a); continue; }
    const from = text(row.properties.Version); if (from === to) continue;
    if (from && compareVersions(from, to) > 0) { out.behind.push(`${a.id}: the list says ${from}, the registry ${to}; left as it is`); continue; }
    out.change.push({ page: row.id, id: a.id, from, to });
  }
  return out;
}
function newRow(a) {
  const m = a.manifest || {}, p = { Name: { title: [{ text: { content: String(a.name || a.id) } }] }, "Registry ID": rich(a.id), Version: rich(versionOf(a)), Description: rich(a.description || m.description || ""),
    Kind: rich(a.kind || ""), Genre: rich(a.genre || ""), Download: { url: `https://github.com/${a.release.repo}/releases/latest` },
    Platforms: { multi_select: (a.platforms || []).filter((x) => PLATFORM[x]).map((x) => ({ name: PLATFORM[x] })) } };
  if (STATUS.includes(a.status)) p.Status = { select: { name: a.status } };
  if (a.web_url) p.Web = { url: a.web_url };
  return p;
}
async function notion(method, where, body) {
  for (let n = 0; ; n++) {
    const res = await fetch(`https://api.notion.com/v1${where}`, { method, headers: { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const t = await res.text(); if (res.ok) return JSON.parse(t);
    if ((res.status === 429 || res.status >= 500) && method !== "POST" && n < 3) { await new Promise((r) => setTimeout(r, 2000 * (n + 1))); continue; }
    throw new Error(`Notion ${method} ${where}: ${res.status} ${t.slice(0, 200)}`);
  }
}
/** What to report for a failed run, in one line. A list the integration can't open answers 404, like a wrong id; who = the
 *  integration's own name. Pure. */
function reasonOf(message, who = "") {
  const m = String(message || "unknown").replace(/\s+/g, " ").trim();
  if (!/object_not_found/.test(m)) return m.slice(0, 400);
  return `the Notion integration ${who ? `"${who}" ` : ""}behind NOTION_TOKEN has no access to the list "ZeeCreations Software" (${DB}, on the Notion page "Apps by Zee"). It needs that connection on the page; the next full run then brings every row up to date`;
}
async function whoAmI() { try { return (await notion("GET", "/users/me")).name || ""; } catch { return ""; } }
async function rowsOf() {
  const rows = []; let cursor;
  do { const d = await notion("POST", `/databases/${DB}/query`, { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }); rows.push(...d.results); cursor = d.has_more ? d.next_cursor : null; } while (cursor);
  return rows;
}
async function main() {
  if (!process.env.NOTION_TOKEN) throw new Error("no NOTION_TOKEN");
  const doc = JSON.parse(fs.readFileSync(path.join(process.env.OUT_DIR || "out", "public-registry.json"), "utf8"));
  const only = (process.env.ONLY || "").trim(), dry = process.env.DRY_RUN === "true";
  const p = plan(doc.apps, await rowsOf(), only);
  for (const w of p.behind) console.log(`::warning title=Software list::${w}`);
  for (const c of p.change) {
    if (!dry) { const r = await notion("PATCH", `/pages/${c.page}`, { properties: { Version: rich(c.to) } }); if (text(r.properties?.Version) !== c.to) throw new Error(`${c.id}: Version did not read back`); }
    console.log(`${dry ? "would set" : "set"} ${c.id}: ${c.from || "(empty)"} -> ${c.to}`);
  }
  for (const a of p.add) { if (!dry) await notion("POST", "/pages", { parent: { database_id: DB }, properties: newRow(a) }); console.log(`${dry ? "would add" : "added"} ${a.id} ${versionOf(a)}`); }
  console.log(`Software list: ${p.change.length} changed, ${p.add.length} added${dry ? " (dry run)" : ""}.`);
}
if (require.main === module) main().catch(async (e) => {
  const why = reasonOf(e.message, /object_not_found/.test(e.message) ? await whoAmI() : "");
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `why=${why}\n`); // for the issue (public-registry.yml)
  console.log(`::warning title=Software list::not updated: ${why}`); process.exit(1);
});
module.exports = { plan, newRow, versionOf, reasonOf };
