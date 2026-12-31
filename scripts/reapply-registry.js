#!/usr/bin/env node
// Puts the Registrar's own entries into the newest Vault main's programs/software-registry.json. That file is one line of JSON
// for every program, so two registrations at the same moment always conflict there (Dec 31 2026: three editors at once,
// Kami Raising 0.1.2 was published and lost its registration).
//
//   node reapply-registry.js <our-commit> <path>    main's file (working tree) + the entries our commit added or changed
"use strict";
const fs = require("fs");
const { execFileSync } = require("child_process");

/** before / ours: the file around our commit; main: the newest one. → main with only the entries that we touched taken from us. Pure. */
function mergeEntries(mainText, beforeText, oursText) {
  const main = JSON.parse(mainText), was = new Map((JSON.parse(beforeText).apps || []).map((a) => [a.id, JSON.stringify(a)])), ours = JSON.parse(oursText);
  const mine = (ours.apps || []).filter((a) => was.get(a.id) !== JSON.stringify(a)), apps = [...(main.apps || [])];
  for (const a of mine) { const i = apps.findIndex((x) => x.id === a.id); if (i < 0) apps.push(a); else apps[i] = a; }
  if (String(ours.updated || "") > String(main.updated || "")) main.updated = ours.updated;
  main.apps = apps;
  return { text: JSON.stringify(main) + "\n", ids: mine.map((a) => a.id) };
}

function main([commit, file]) {
  if (!commit || !file) { console.error("usage: reapply-registry.js <commit> <path>"); return 2; }
  const at = (rev) => execFileSync("git", ["show", `${rev}:${file}`], { encoding: "utf8", maxBuffer: 64 << 20 });
  const r = mergeEntries(fs.readFileSync(file, "utf8"), at(`${commit}^`), at(commit));
  fs.writeFileSync(file, r.text);
  console.log(`  ${file}: ${r.ids.join(", ") || "nothing of ours"} put on the newest main`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { mergeEntries };
