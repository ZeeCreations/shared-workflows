"use strict";
// full-tree (see action.yml). No dependencies.
const fs = require("node:fs"), path = require("node:path");
const { execFileSync } = require("node:child_process");

/** → "none" (no partial checkout), "own" (this job made it, or its age is unknown) or "restored". Throws when the files can't be restored. */
function run({ env = process.env, log = console.log } = {}) {
  const root = path.resolve(env.GITHUB_WORKSPACE || ".");
  if (!fs.existsSync(path.join(root, ".git"))) return "none";
  // safe.directory: runner folders are often made by another account than the one that runs the job.
  const git = (...a) => execFileSync("git", ["-c", "safe.directory=*", ...a], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  const partial = () => git("ls-files", "-v").split("\n").filter((l) => /^[Ss] /.test(l)).length;
  let on = ""; try { on = git("config", "--type=bool", "core.sparseCheckout").trim(); } catch { /* not set */ }
  if (on !== "true") return "none";
  // The runner writes the event file when the job starts; checkout writes the pattern file when a job asks for a partial one.
  let made, start;
  try { made = fs.statSync(path.resolve(root, git("rev-parse", "--git-path", "info/sparse-checkout").trim())).mtimeMs; start = fs.statSync(env.GITHUB_EVENT_PATH).mtimeMs; } catch { /* unknown */ }
  if (!(made < start)) { log("partial checkout: left as it is (this job's own, or its age is unknown)"); return "own"; }
  const missing = partial();
  git("sparse-checkout", "disable");
  git("config", "--local", "core.sparseCheckout", "false"); // "disable" may write only .git/config.worktree
  const left = partial();
  if (left) throw new Error(`${left} committed file(s) are still missing`);
  log(`::notice title=Full checkout restored::an earlier job left a partial checkout in this workspace; ${missing} committed file(s) are back`);
  return "restored";
}

module.exports = { run };
if (require.main === module) {
  try { run(); } catch (e) { console.log(`::error title=Partial checkout::an earlier job left a partial checkout here and it could not be restored: ${e.message}`); process.exit(1); }
}
