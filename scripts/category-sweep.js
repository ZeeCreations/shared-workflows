#!/usr/bin/env node
// Category sweep (issue #55 acceptance proof 2): the genre of EVERY app from ONE read of the public registry
// (scripts/registry-reader.js), never one manifest at a time. Prints one line per app, then the totals and how many
// requests the read took. Exit 1 when any app has no genre or one off the closed list.
// Env/args: --source <url> (repeatable; default: the registry's sources in order), --json (machine-readable).
const { readCatalog, genreSweep, SOURCES } = require("./registry-reader.js");

async function main() {
  const argv = process.argv.slice(2), sources = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--source") sources.push(argv[++i]);
  const r = await readCatalog({ sources: sources.length ? sources : SOURCES });
  const s = genreSweep(r.doc);
  if (argv.includes("--json")) { console.log(JSON.stringify({ source: r.source, requests: r.requests, bytes: r.bytes, apps: s.rows.length, missing: s.missing, offList: s.offList, rows: s.rows })); }
  else {
    for (const x of s.rows) console.log(`${x.ok ? "ok      " : x.problem.padEnd(8)} ${x.name} (${x.id}): ${x.genre || "-"}`);
    console.log(`\n${s.rows.length} apps from ${r.source} in ${r.requests} request(s), ${r.bytes} bytes; ${s.missing.length} missing, ${s.offList.length} off-list.`);
    if (r.tried.length) console.log(`Failed sources first: ${r.tried.map((t) => `${t.source} (${t.error})`).join("; ")}`);
  }
  if (s.missing.length || s.offList.length) process.exit(1);
}
main().catch((err) => { console.error(err.message); process.exit(1); });
