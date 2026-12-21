#!/usr/bin/env node
// Re-adds the Registrar's registration record to a source-versioned app's manifest (games/**/app-manifest.json)
// on top of the newest Vault main. Those manifests are one line of JSON that the app's merge train also rewrites
// (version bumps), so a cherry-pick of the Registrar commit conflicts whenever the train moved in between
// (Dec 21 2026: the push step staged only programs/, so Kami Garden's record never reached main at all).
//
//   node reapply-registered.js <our-commit> <path>          take main's file (working tree), add our `registered`
//   node reapply-registered.js --check <our-commit> <path>  exit 1 unless the working tree file carries our record
"use strict";
const fs = require("fs");
const { execFileSync } = require("child_process");

function cmpVersion(a, b) {
  const pa = String(a || "0").split(".").map(Number), pb = String(b || "0").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// Keep the file's own layout: one line stays one line, an indented file keeps its indent.
function format(obj, likeText) {
  const m = /^\{\s*\n([ \t]+)"/.exec(likeText);
  return (m ? JSON.stringify(obj, null, m[1]) : JSON.stringify(obj)) + "\n";
}

// main: the newest Vault main's manifest text; ours: the Registrar commit's manifest text.
// Returns the merged text: main's file with our registration record, never moving a newer record or version back.
function mergeRegistered(mainText, oursText) {
  const main = JSON.parse(mainText), ours = JSON.parse(oursText);
  const rec = ours.registered;
  if (!rec || !rec.version) return mainText;
  const have = main.registered;
  if (have && cmpVersion(have.version, rec.version) > 0) return mainText;
  if (have && have.version === rec.version && have.tag === rec.tag) {
    main.registered = { ...have, ...rec, downloads: { ...(have.downloads || {}), ...(rec.downloads || {}) } };
  } else {
    main.registered = rec;
  }
  if (cmpVersion(main.version, rec.version) < 0) main.version = rec.version;
  return format(main, mainText);
}

function carries(text, oursText) {
  const rec = JSON.parse(oursText).registered, have = JSON.parse(text).registered;
  if (!rec) return true;
  if (!have || cmpVersion(have.version, rec.version) < 0) return false;
  if (have.version !== rec.version) return true;
  return Object.keys(rec.downloads || {}).every((k) => have.downloads && have.downloads[k] === rec.downloads[k]);
}

function main(argv) {
  const check = argv[0] === "--check";
  const [commit, file] = check ? argv.slice(1) : argv;
  if (!commit || !file) { console.error("usage: reapply-registered.js [--check] <commit> <path>"); return 2; }
  const oursText = execFileSync("git", ["show", `${commit}:${file}`], { encoding: "utf8" });
  const cur = fs.readFileSync(file, "utf8");
  if (check) {
    if (carries(cur, oursText)) { console.log(`  ${file}: registration record read back`); return 0; }
    console.error(`::error::${file}: the registration record is missing on Vault main`);
    return 1;
  }
  const out = mergeRegistered(cur, oursText);
  if (out !== cur) fs.writeFileSync(file, out);
  console.log(`  ${file}: registration record ${out !== cur ? "re-added" : "already there"} on the newest main`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { mergeRegistered, carries, cmpVersion };
