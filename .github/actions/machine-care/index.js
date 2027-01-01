"use strict";
// machine-care (see action.yml). No dependencies.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const RULES = require("./rules.js");

const HOUR = 3600e3, DAY = 24 * HOUR, REST = 7 * HOUR; // GitHub stops a job after 6 hours, so 7 quiet hours is no running job
const gb = (n) => Math.round(n / 1e8) / 10;
const freeOf = (dir) => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };

/** The system temp folders of the account the runner works under. A job's own TEMP may point elsewhere. */
function tempRoots(env = process.env, platform = process.platform) {
  const all = [os.tmpdir()];
  if (platform === "win32") { if (env.LOCALAPPDATA) all.push(path.join(env.LOCALAPPDATA, "Temp")); }
  else {
    all.push("/tmp");
    if (platform === "darwin") { try { all.push(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim()); } catch { /* the others */ } }
  }
  // native: Windows gives the same folder a short name too (NETWOR~1), and it must count once.
  const real = all.map((d) => { try { return fs.realpathSync.native(d); } catch { return null; } });
  return [...new Set(real.filter(Boolean))];
}

/** Does this process run? One of another account answers "not allowed", and runs. */
const runs = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; } };

/** Why this folder has to stay, or "" when it may go. */
function keepReason(dir, rule, now) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) return "not a folder"; // lstat: a link is not followed
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return "another account's";
  const names = fs.readdirSync(dir), odd = names.find((n) => !rule.holds.test(n));
  if (odd !== undefined) return `holds something its test does not make: ${JSON.stringify(odd.slice(0, 80))}`;
  let last = Math.max(st.mtimeMs, st.ctimeMs);
  for (const n of names) { const s = fs.lstatSync(path.join(dir, n)); last = Math.max(last, s.mtimeMs, s.ctimeMs); }
  const pid = rule.whileRuns && rule.whileRuns.exec(path.basename(dir)), days = pid && !runs(Number(pid[1])) ? 0 : rule.restDays;
  return now - last < (days * DAY || REST) ? `changed in the last ${days ? `${days} days` : "7 hours"}` : "";
}

/** Known leftovers in one temp folder: [{ dir, rule, keep }]. A name must be the prefix plus mkdtemp's six characters. */
function find(root, now, rules = RULES) {
  const out = [];
  let names = []; try { names = fs.readdirSync(root); } catch { return out; }
  for (const n of names) {
    const rule = rules.find((r) => n.startsWith(r.prefix) && (r.ending || /^[A-Za-z0-9]{6}$/).test(n.slice(r.prefix.length)));
    if (!rule) continue;
    const dir = path.join(root, n);
    try { out.push({ dir, rule, keep: keepReason(dir, rule, now) }); } catch { /* gone meanwhile: another runner on this machine */ }
  }
  return out;
}

// Built files of programs whose turn is over. A checkout empties these at that program's next job anyway; until then they
// only fill the disk (Dec 25 2026: the Mac went from 54 to 34 GB free in a day). A runner does one job at a time, so in its
// own work folder only this job's program can be busy.
const BUILT = new Set(["dist", "dist-next", "release", "out"]);
// Not checked for unsaved work: this folder on DESKTOP-ILE9VD2. Only there: until Dec 31 2026 the name alone counted, so the R9's
// third runner was never cleaned.
const leave = (dir, host = os.hostname()) => /^DESKTOP-ILE9VD2$/i.test(host) && /^C:\\actions-runner-3\\/i.test(`${dir}${path.sep}`);
// Its release jobs keep the Godot cache between jobs on purpose (checkout with clean: false). It goes only when the disk is very full.
const KEEPS_CACHE = new Set(["AI-Vault"]);
const git = (dir, args) => execFileSync("git", ["-c", `safe.directory=${dir.replace(/\\/g, "/")}`, "-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60e3, maxBuffer: 1 << 26 });

/** When a checkout was last used by a job. */
const usedAt = (repo, own = [""]) => Math.max(...[...own, ".git", ".git/index", ".git/HEAD", ".git/FETCH_HEAD"].map((f) => { try { const s = fs.lstatSync(path.join(repo, f)); return Math.max(s.mtimeMs, s.ctimeMs); } catch { return 0; } }));

/** The work folders of the other runners on this PC: they share its disk (four on Alienware-R9), and theirs may not run for days. */
function siblings(workspace) {
  const own = path.dirname(path.dirname(workspace)), root = path.dirname(own); // <root>/actions-runner-2/_work/<repo>
  if (!/^actions-runner/i.test(path.basename(own))) return [];
  let names = []; try { names = fs.readdirSync(root); } catch { return []; }
  return names.filter((n) => /^actions-runner(-[a-z0-9]+)?$/i.test(n) && n.toLowerCase() !== path.basename(own).toLowerCase())
    .filter((n) => fs.existsSync(path.join(root, n, ".runner"))).map((n) => path.join(root, n, "_work")).filter((d) => fs.existsSync(d));
}

/**
 * Built folders that git ignores, in the checkouts of other programs, untouched for a day. No git: none.
 * all: every folder that git ignores (node_modules, target ...), from checkouts that no job used for 7 hours.
 * Another runner may be at work, so of its checkouts only those that no job used for 7 hours count, in both cases.
 * Each has .idle(), to ask once more just before it goes.
 */
function builtFolders(workspace, now, all = false, caches = false) {
  if (!workspace) return [];
  const out = [];
  for (const work of [path.dirname(workspace), ...siblings(workspace)]) {
    const other = work !== path.dirname(workspace); let names = [];
    if (leave(work)) continue;
    try { names = fs.readdirSync(work); } catch { continue; }
    for (const n of names) {
      const repo = path.join(work, n, n); // the runner's own layout: _work/<repo>/<repo>
      if ((!other && n === path.basename(workspace)) || !fs.existsSync(path.join(repo, ".git"))) continue;
      if (KEEPS_CACHE.has(n) && !caches) continue;
      if ((all || other) && now - usedAt(repo) < REST) continue;
      const idle = () => !(all || other) || now - usedAt(repo, []) >= REST; // git's own files only: taking a folder away touches the checkout itself
      let ignored = ""; try { ignored = git(repo, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]); } catch { continue; }
      for (const rel of ignored.split("\0").filter((x) => x.endsWith("/") && (all || BUILT.has(path.posix.basename(x))))) {
        const dir = path.join(repo, rel);
        try {
          if (all) { if (fs.lstatSync(dir).isDirectory() && !fs.existsSync(path.join(dir, ".git"))) out.push({ dir, other, idle }); continue; }
          const seen = [fs.lstatSync(dir), ...fs.readdirSync(dir).map((x) => fs.lstatSync(path.join(dir, x)))];
          if (seen[0].isDirectory() && now - Math.max(...seen.map((s) => Math.max(s.mtimeMs, s.ctimeMs))) > DAY) out.push({ dir, other, idle });
        } catch { /* gone */ }
      }
    }
  }
  return out;
}

/**
 * Removes one of those folders. Another runner's folder first moves, in one step, into this job's own temp folder (which the
 * runner empties), so a job that starts there meanwhile never finds it half gone. If it can't move, it stays.
 */
function drop(f, temp, n) {
  if (!f.idle()) throw new Error("its program has started building");
  let dir = f.dir;
  if (f.other) { if (!temp) throw new Error("no temp folder to move it to"); dir = path.join(temp, `machine-care-${process.pid}-${n}`); fs.renameSync(f.dir.replace(/[\\/]+$/, ""), dir); }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/** Old files the tools make again or nobody needs: Go's build cache after a day (Go itself waits 5), the runner's logs after a week. */
function oldFiles(env, now, home = os.homedir(), platform = process.platform) {
  const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } }, old = (f, age) => { try { const s = fs.lstatSync(f); return s.isFile() && now - s.mtimeMs > age; } catch { return false; } };
  const go = platform === "darwin" ? path.join(home, "Library", "Caches", "go-build") : platform === "win32" ? path.join(env.LOCALAPPDATA || home, "go-build") : path.join(home, ".cache", "go-build");
  const out = ls(go).filter((n) => /^[0-9a-f]{2}$/.test(n)).flatMap((n) => ls(path.join(go, n)).filter((f) => /^[0-9a-f]{64}-[ad]$/.test(f)).map((f) => path.join(go, n, f))).filter((f) => old(f, DAY));
  if (env.RUNNER_WORKSPACE && !leave(env.RUNNER_WORKSPACE)) {
    const diag = path.join(path.dirname(path.dirname(env.RUNNER_WORKSPACE)), "_diag");
    out.push(...ls(diag).filter((n) => /^(Runner|Worker)_.*\.log$/.test(n)).map((n) => path.join(diag, n)).filter((f) => old(f, 7 * DAY)));
  }
  return out;
}

/** A git that starts: the installed one, or windows-tools' portable copy on this PC. "" when there is none. */
function findGit(env = process.env, platform = process.platform) {
  const starts = (g) => { try { execFileSync(g, ["--version"], { stdio: "ignore", timeout: 20e3 }); return true; } catch { return false; } };
  if (starts("git")) return "git";
  if (platform !== "win32") return "";
  const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  for (const root of [env.WINDOWS_TOOLS_ROOT || "C:\\sm-cache\\tools", env.RUNNER_TOOL_CACHE && path.join(env.RUNNER_TOOL_CACHE, "windows-tools"), env.RUNNER_TOOL_CACHE && path.join(env.RUNNER_TOOL_CACHE, "perfect-suite")].filter(Boolean)) {
    for (const n of ls(root)) { const g = path.join(root, n, "cmd", "git.exe"); if (fs.existsSync(g) && starts(g)) return g; }
  }
  return "";
}

/**
 * For report mode: may the checkouts in this runner's work folder be cleaned? Per checkout: its size, the part git ignores
 * (what a clean-up takes), when a job last used it, and whether it holds work that is nowhere else: changed files, files
 * git doesn't know, stashes, commits on no remote branch. Only counts. Reads, changes nothing (git's own lock files too).
 */
function checkouts(env, now, log, until, gitExe = findGit(env)) {
  if (!env.RUNNER_WORKSPACE) return [];
  const work = path.dirname(env.RUNNER_WORKSPACE), out = []; let names = []; try { names = fs.readdirSync(work); } catch { return out; }
  if (!gitExe) log("  no git on this machine: its checkouts can't be judged, and a clean-up skips them");
  for (const n of names.filter((x) => !x.startsWith("_"))) {
    const repo = path.join(work, n, n); if (!fs.existsSync(repo)) continue;
    const c = { name: n, gb: gb(sizeOf(repo, until).sum), idle_h: Math.floor((now - usedAt(repo)) / HOUR) };
    const ask = (...args) => execFileSync(gitExe, ["--no-optional-locks", "-c", `safe.directory=${repo.replace(/\\/g, "/")}`, "-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60e3, maxBuffer: 1 << 26 });
    const count = (s, by) => s.split(by).filter(Boolean).length;
    if (!fs.existsSync(path.join(repo, ".git"))) c.state = "no git folder";
    else if (!gitExe) c.state = "not read";
    else try {
      const st = ask("status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal").split("\0").filter(Boolean);
      c.unknown = st.filter((l) => l.startsWith("??")).length; c.changed = st.length - c.unknown;
      c.stashes = count(ask("stash", "list"), "\n"); c.unpushed = count(ask("log", "--format=%H", "--branches", "HEAD", "--not", "--remotes"), "\n");
      c.ignored_gb = gb(ask("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory").split("\0").filter((x) => x.endsWith("/")).reduce((a, x) => a + sizeOf(path.join(repo, x), until).sum, 0));
      c.state = "read";
    } catch (e) { c.state = `git could not read it (${e.code || e.status || "error"})`; }
    out.push(c); log(`CHECKOUT ${JSON.stringify(c)}`);
  }
  return out;
}

/** Size of a folder, until the time is up. */
function sizeOf(dir, until) {
  let sum = 0; const todo = [dir];
  while (todo.length && Date.now() < until) {
    const d = todo.pop(); let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of list) { const p = path.join(d, e.name); if (e.isDirectory()) todo.push(p); else { try { sum += fs.lstatSync(p).size; } catch { /* gone */ } } }
  }
  return { sum, whole: !todo.length };
}

/** Caches that build tools keep in the runner's account. Named one by one: listing all of ~/Library makes macOS ask the user. */
function cacheDirs(home = os.homedir(), env = process.env, platform = process.platform) {
  const tools = ["electron", "electron-builder", "ms-playwright", "node-gyp", "go-build", "pip", "Homebrew", "Yarn"];
  const base = platform === "darwin" ? path.join(home, "Library", "Caches") : platform === "win32" ? env.LOCALAPPDATA : "";
  return [...[".npm", ".cache", ".cargo", ".rustup", ".gradle", ".electron-gyp", "go"].map((n) => path.join(home, n)),
    ...(base ? [...tools, ...(platform === "win32" ? ["npm-cache"] : [])].map((n) => path.join(base, n)) : [])];
}

/**
 * More places for report mode: the runner's own folder (logs, old versions), the programs folder and, for programs this
 * runner builds, the data they keep in the account. Nobody else's data is looked at.
 */
function morePlaces(env = process.env, home = os.homedir(), platform = process.platform) {
  if (!env.RUNNER_WORKSPACE) return [];
  const work = path.dirname(env.RUNNER_WORKSPACE), runner = path.dirname(work), plain = (n) => n.toLowerCase().replace(/[^a-z0-9]/g, "");
  const names = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  const ours = new Set(names(work).filter((n) => !n.startsWith("_")).map(plain));
  const data = platform === "darwin" ? path.join(home, "Library", "Application Support") : platform === "win32" ? env.APPDATA : "";
  const out = names(runner).filter((n) => n !== path.basename(work)).map((n) => path.join(runner, n));
  if (data) out.push(...names(data).filter((n) => ours.has(plain(n))).map((n) => path.join(data, n)));
  if (platform === "darwin") {
    out.push("/Applications", path.join(home, "Applications"), "/opt/homebrew", path.join(home, "Library", "Developer"));
    // Known big tools. Desktop, Documents and Downloads are left out: they are private, and macOS would ask the user.
    out.push(...[".ollama", ".lmstudio", ".docker", ".colima", ".claude", ".codex", ".cursor", ".bun", ".pnpm-store"].map((n) => path.join(home, n)), path.join(data, "Claude"));
    // Beside the temp folder T: C (caches) and X, where Chromium programs keep a copy of themselves while they run.
    try { const user = path.dirname(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim()); for (const k of ["C", "X"]) out.push(...names(path.join(user, k)).map((n) => path.join(user, k, n))); } catch { /* not there */ }
  }
  return out;
}

/** On a Mac: space no folder shows (swap file, snapshots). */
function macDisk(log) {
  for (const [cmd, args] of [["/bin/df", ["-g"]], ["/usr/bin/tmutil", ["listlocalsnapshots", "/"]]]) {
    try { log(execFileSync(cmd, args, { encoding: "utf8", timeout: 30e3, stdio: ["ignore", "pipe", "ignore"] }).trimEnd()); } catch { log(`(${path.basename(cmd)} gave no answer)`); }
  }
}

/** Robocopy's own count of a folder, copying nothing (/L) and following no links (/XJ). It reads a big disk far faster than Node. */
function roboSize(dir, ms) {
  let out = ""; try { out = execFileSync("robocopy", [dir, path.join(os.tmpdir(), "machine-care-none"), "/L", "/E", "/XJ", "/BYTES", "/NFL", "/NDL", "/NJH", "/NC", "/R:0", "/W:0", "/MT:16"], { encoding: "utf8", timeout: ms, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }); }
  catch (e) { if (e.code === "ETIMEDOUT" || !(e.status > 0)) return null; out = String(e.stdout || ""); } // robocopy ends with 1 to 15 when it found something
  return roboParse(out);
}
/** Its summary: the third row of numbers is bytes: total, copied, skipped, mismatch, failed, extras. A refused folder says "ERROR 5". */
function roboParse(out) {
  const rows = [...out.matchAll(/:((?:\s+\d+){6})\s*$/gm)].map((m) => m[1].trim().split(/\s+/).map(Number));
  return rows.length < 3 ? null : { bytes: rows[2][0], refused: (out.match(/ERROR \d+ \(0x/g) || []).length };
}

/**
 * For report mode on Windows: the size of every folder at the top of the disk, of each account's folder, and one level into
 * the runners' own folders. Sizes only: no file is named, and what the runner's account may not read is counted as refused.
 */
function winDisk(root, log, until, size = roboSize) {
  const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } };
  const top = dirs(root), ours = top.filter((d) => /^(actions-runner|sm-cache|cc-cache|us-cache)/i.test(path.basename(d))), rows = [];
  let loose = 0; try { for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isFile()) { try { loose += fs.lstatSync(path.join(root, e.name)).size; } catch { /* locked */ } } } catch { /* no list */ }
  for (const d of [...ours.flatMap((o) => [o, ...dirs(path.join(o, "_work")).filter((x) => /^_|^runner-cache$/.test(path.basename(x)))]), ...top.filter((x) => !ours.includes(x)), ...dirs(path.join(root, "Users"))]) {
    if (Date.now() > until) { log("  (time ran out: some folders are missing)"); break; }
    const r = size(d, Math.min(90e3, until - Date.now() + 1e3)); rows.push({ d, r });
  }
  log(`On the whole disk (files loose at its top: ${gb(loose)} GB):`);
  for (const { d, r } of rows.sort((a, b) => (b.r ? b.r.bytes : 1e15) - (a.r ? a.r.bytes : 1e15))) if (!r || r.bytes > 1e8 || r.refused) log(`  DISK ${r ? `${gb(r.bytes)} GB` : "not measured in time"}: ${d}${r && r.refused ? ` (${r.refused} folders refused, so it is bigger)` : ""}`);
}

/** For report mode: what fills the temp folders, the runner's work folder and the build caches, biggest first. */
function biggest(roots, log, caches = [], budget = 600e3) {
  const until = Date.now() + budget, sums = new Map(); let whole = true;
  for (const dir of caches) if (fs.existsSync(dir)) { const r = sizeOf(dir, until); whole = whole && r.whole; sums.set(dir, { n: 1, sum: r.sum }); }
  for (const root of roots) {
    let list = []; try { list = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      if (!e.isDirectory()) { // loose files count together
        const key = `${root} (loose files)`, was = sums.get(key) || { n: 0, sum: 0 };
        try { sums.set(key, { n: was.n + 1, sum: was.sum + fs.lstatSync(path.join(root, e.name)).size }); } catch { /* gone */ }
        continue;
      }
      const r = sizeOf(path.join(root, e.name), until); whole = whole && r.whole;
      const key = path.join(root, e.name.replace(/[-.][A-Za-z0-9]{6}$/, "-*")), was = sums.get(key) || { n: 0, sum: 0 };
      sums.set(key, { n: was.n + 1, sum: was.sum + r.sum });
    }
  }
  for (const [k, v] of [...sums].sort((a, b) => b[1].sum - a[1].sum).slice(0, 40)) log(`  ${gb(v.sum)} GB in ${v.n}: ${k}`);
  if (!whole) log("  (time ran out: the real sizes are bigger)");
}

function run({ env = process.env, roots = tempRoots(env), now = Date.now(), free = freeOf, rules = RULES, log = console.log, caches = [...morePlaces(env), ...cacheDirs()], home = os.homedir() } = {}) {
  const clean = (env.INPUT_MODE || "clean") !== "report", low = Number(env["INPUT_LOW-GB"]) || 15;
  const disk = env.RUNNER_WORKSPACE || os.homedir(), before = free(disk);
  const found = roots.flatMap((r) => find(r, now, rules)); let removed = 0, kept = 0;
  for (const f of found) {
    if (f.keep || !clean) { kept++; log(`${f.keep ? "left" : "could go"}: ${f.dir}${f.keep ? ` (${f.keep})` : ""}, made by ${f.rule.by}`); continue; }
    try { fs.rmSync(f.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); removed++; log(`removed: ${f.dir}, made by ${f.rule.by}`); }
    catch (e) { kept++; log(`left: ${f.dir} (${e.code || e.message})`); }
  }
  const sweep = (list, why) => list.forEach((f, i) => {
    if (!clean) { log(`could go: ${f.dir}, ${why}`); return; }
    try { drop(f, env.RUNNER_TEMP, `${removed}-${i}`); removed++; log(`removed: ${f.dir}, ${why}`); } catch (e) { log(`left: ${f.dir} (${e.code || e.message})`); }
  });
  const room = (Number(env["INPUT_ROOM-GB"]) || 100) * 1e9, tight = (Number(env["INPUT_TIGHT-GB"]) || 60) * 1e9;
  if (free(disk) < room) sweep(builtFolders(env.RUNNER_WORKSPACE, now), "built files older than a day");
  if (free(disk) < tight) {
    sweep(builtFolders(env.RUNNER_WORKSPACE, now, true, free(disk) < tight / 2), "git ignores it and its program is not building");
    const files = oldFiles(env, now, home); let gone = 0;
    if (clean) for (const f of files) { try { fs.unlinkSync(f); gone++; } catch { /* in use */ } }
    if (files.length) log(clean ? `removed: ${gone} old files of Go's build cache and the runner's logs` : `could go: ${files.length} old files of Go's build cache and the runner's logs`);
  }
  if (!clean && process.platform === "darwin") macDisk(log);
  if (!clean && process.platform === "win32") winDisk(path.parse(path.resolve(disk)).root, log, Date.now() + 240e3);
  if (!clean) {
    try { const s = fs.statfsSync(disk); log(`the disk holds ${gb(s.blocks * s.bsize)} GB, ${gb(s.bavail * s.bsize)} GB free`); } catch { /* no size */ }
    checkouts(env, now, log, Date.now() + 300e3);
  }
  if (!clean) biggest([...roots, ...(env.RUNNER_WORKSPACE ? [path.dirname(env.RUNNER_WORKSPACE)] : [])], log, caches);
  const after = free(disk);
  const report = { machine: env.RUNNER_NAME || os.hostname(), at: new Date(now).toISOString(), free_gb: gb(after), freed_gb: Math.max(0, gb(after - before)), removed, kept, low: after < low * 1e9 };
  log(`MACHINE-CARE ${JSON.stringify(report)}`); // disk-alert.js reads this line
  if (report.low) log(`::warning title=Low disk space::${report.machine} has ${report.free_gb} GB free after cleaning up`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `free-gb=${report.free_gb}\n`);
  return report;
}

module.exports = { run, checkouts, find, tempRoots, morePlaces, oldFiles, winDisk, roboParse };
if (require.main === module) { try { run(); } catch (e) { console.log(`::warning title=machine-care::${e.message}`); } }
