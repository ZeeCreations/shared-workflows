#!/usr/bin/env node
// Hard Rule (Zee, Dec 9 2026): NEVER GENERIC NAMES IN TASK MANAGER. Every app shows its own real name everywhere the OS
// shows it, never a runtime name like "Electron" (a hung Web AI Hub hid as "Electron (7)" in Task Manager on Dec 9).
// This check reads an Electron app's build config (package.json, electron-builder "build" key or
// electron-builder.json/.yml when present as JSON) and, when given one, its BUILT Windows program, and says exactly
// what to change. What Windows shows:
//   - Task Manager → Processes: the exe's FileDescription. electron-builder writes package.json "description" there
//     (falling back to productName), so a long tagline in "description" shows up as the process name.
//   - Task Manager → Details: the exe file name (<productName>.exe).
//   - Both: ProductName = productName.
// Usage: node scripts/name-check.js [--dir <app folder>] [--exe <built .exe>] [--enforce]
//   Prints ::warning / ::error lines for GitHub, a ::notice with the names when everything is right.
//   Exit 1 only with --enforce and a problem (so an app can opt in once it is fixed; until then it warns on every run).
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const GENERIC = /^(electron|electron helper.*|node|nw|app|main|my app|index)$/i;
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };

/** Pure: the problems in a package.json (+ optional electron-builder config). → { name, problems: [..], names: {..} } */
function check(pkg, builder = null) {
  const b = { ...(pkg.build || {}), ...(builder || {}) };
  const productName = String(b.productName || pkg.productName || "").trim();
  const description = String(pkg.description || "").trim();
  const fileDescription = description || productName; // what electron-builder writes into the exe
  const problems = [];
  if (!productName) problems.push(`no productName: set "productName" (or build.productName) to the app's real name, or Windows shows the package name "${pkg.name}"`);
  else if (GENERIC.test(productName)) problems.push(`productName "${productName}" is a generic name: use the app's real name`);
  if (productName && fileDescription !== productName) problems.push(`Task Manager's Processes list would show "${fileDescription}" (package.json "description" becomes the exe's FileDescription): set "description" to "${productName}"`);
  return { name: productName || pkg.name || "", problems, names: { productName, fileDescription, exe: productName ? `${productName}.exe` : `${pkg.name}.exe` } };
}
/** Windows: the built program's own metadata (what Task Manager reads). → { FileDescription, ProductName } | null */
function exeInfo(exe) {
  if (process.platform !== "win32" || !exe || !fs.existsSync(exe)) return null;
  const ps = `$v = (Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo; @{ FileDescription = $v.FileDescription; ProductName = $v.ProductName } | ConvertTo-Json -Compress`;
  try { return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 30000 })); } catch { return null; }
}

function main() {
  const dir = path.resolve(arg("--dir") || "."), exe = arg("--exe"), enforce = process.argv.includes("--enforce");
  const pf = path.join(dir, "package.json");
  if (!fs.existsSync(pf)) { console.log(`::notice title=names::no package.json in ${dir}: not an Electron/Node app, nothing to check`); return 0; }
  const pkg = JSON.parse(fs.readFileSync(pf, "utf8"));
  let builder = null;
  const bj = path.join(dir, "electron-builder.json");
  if (fs.existsSync(bj)) { try { builder = JSON.parse(fs.readFileSync(bj, "utf8")); } catch { /* not JSON */ } }
  const r = check(pkg, builder);
  if (exe) {
    const info = exeInfo(exe);
    if (info) {
      for (const [k, v] of Object.entries(info)) if (r.names.productName && String(v || "").trim() !== r.names.productName) r.problems.push(`the built ${path.basename(exe)} has ${k} "${v}", not "${r.names.productName}"`);
      if (GENERIC.test(path.basename(exe, ".exe"))) r.problems.push(`the built program is named ${path.basename(exe)}: generic`);
      r.names.built = info;
    }
  }
  const level = enforce ? "error" : "warning";
  for (const p of r.problems) console.log(`::${level} title=Never generic names in Task Manager (${r.name || pkg.name})::${p}`);
  if (!r.problems.length) console.log(`::notice title=names::${r.name}: Task Manager Processes "${r.names.fileDescription}", Details "${r.names.exe}", ProductName "${r.names.productName}"${r.names.built ? ` · built exe: FileDescription "${r.names.built.FileDescription}", ProductName "${r.names.built.ProductName}"` : ""}`);
  return r.problems.length && enforce ? 1 : 0;
}

module.exports = { check, GENERIC };
if (require.main === module) process.exit(main());
