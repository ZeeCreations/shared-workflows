"use strict";
// fresh-results (see action.yml). No dependencies.
const fs = require("node:fs"), path = require("node:path");
const { execFileSync } = require("node:child_process");

/** The folder as a full path. Throws unless it is a plain folder name inside the checkout: never "." or a way out. */
function inside(root, name) {
  const p = path.resolve(root, name), rel = path.relative(root, p);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || /^(\.git|node_modules)([\\/]|$)/i.test(rel)) throw new Error(`"${name}" is not a result folder inside the checkout`);
  return p;
}

/** Full paths of the committed files in this folder. No git or no repository here: none. */
function committed(root, dir) {
  if (!fs.existsSync(path.join(root, ".git"))) return new Set();
  // safe.directory: runner folders are often made by another account than the one that runs the job.
  const out = execFileSync("git", ["-c", "safe.directory=*", "ls-files", "-z", "--", path.relative(root, dir).split(path.sep).join("/")], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return new Set(out.split("\0").filter(Boolean).map((f) => path.join(root, f)));
}

/** Remove everything in dir that is not committed. A link is removed, never followed. Returns how many entries went. */
function empty(dir, keep) {
  let gone = 0;
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (keep.has(p)) continue;
    if ([...keep].some((k) => k.startsWith(p + path.sep))) { gone += empty(p, keep); continue; }
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    gone++;
  }
  return gone;
}

function run({ env = process.env, log = console.log } = {}) {
  const root = path.resolve(env.GITHUB_WORKSPACE || ".");
  let gone = 0;
  for (const name of String(env.INPUT_FOLDERS || "test-results").split(/[\s,]+/).filter(Boolean)) {
    const dir = inside(root, name);
    let st; try { st = fs.lstatSync(dir); } catch { continue; }
    if (!st.isDirectory()) throw new Error(`${name} is not a folder`);
    const n = empty(dir, committed(root, dir));
    if (n) log(`${name}: removed ${n} item(s) that an earlier build left`);
    gone += n;
  }
  if (!gone) log("no results of an earlier build here");
  return gone;
}

module.exports = { run, inside };
if (require.main === module) {
  try { run(); } catch (e) { console.log(`::error title=Old test results::could not remove an earlier build's test results, so this build's tests can't be trusted: ${e.message}`); process.exit(1); }
}
