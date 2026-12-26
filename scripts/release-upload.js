#!/usr/bin/env node
// release-upload — upload a build's files to a (draft) GitHub release, fast and safe (Software Manager v0.9.1 §2).
//
// Why: `gh release upload a b c …` sends one file after another over one connection. The v0.9.0 release run (Dec 8)
// spent 21-23 minutes per platform there when GitHub's upload speed collapsed, with nothing to stop a crawling file.
// Here: several files go up at once (--parallel, default 4), every attempt has a time limit scaled to its size, and a
// slow or failed attempt is retried with backoff (10, 20, 40, 80 s) instead of crawling.
//
// The Dec 7 race rule stands (Software Manager v0.6.4): f-<sha256> files are named by their bytes and two build jobs
// can upload the same one into the same draft, so an f- file is uploaded ONLY when the draft lacks it, NEVER with
// --clobber, and "already exists" means done (same name, same bytes). Named files (installer, zip, feed) keep --clobber
// so a re-run replaces them. The only asset ever deleted is a half-uploaded one GitHub left in state "starter" by an
// attempt that was cut off: it holds the name and blocks the retry.
//
//   node release-upload.js --tag v0.9.1 --dir out/pkg [--repo owner/name] [--parallel 4] [--attempts 5]
// Needs GH_TOKEN, and gh when the runner has it; without gh, scripts/gh-rest.js makes the same calls. Prints one line per file (size, seconds, MB/s, attempts) and a ::notice summary.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync, execFileSync } = require("node:child_process");

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const TAG = arg("tag"), DIR = arg("dir"), REPO = arg("repo", process.env.GH_REPO || process.env.GITHUB_REPOSITORY || "");
const PARALLEL = Math.max(1, Number(arg("parallel", 4))), ATTEMPTS = Math.max(1, Number(arg("attempts", 5)));
/** gh on PATH or where Homebrew puts it; else the stand-in, run by this same node. → [command, ...first arguments] */
function ghCommand() {
  if (process.env.SM_GH_BIN) return [process.env.SM_GH_BIN]; // tests: a stand-in for gh
  for (const c of (process.env.SM_GH_PLACES || "gh,/opt/homebrew/bin/gh,/usr/local/bin/gh").split(",")) if (spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0) return [c];
  console.log("release-upload: no gh on this runner, using GitHub's API directly");
  return [process.execPath, path.join(__dirname, "gh-rest.js")];
}
const [GH, ...PRE] = ghCommand();
const BACKOFF_MS = (process.env.SM_UPLOAD_BACKOFF_MS || "10000,20000,40000,80000").split(",").map(Number);
const MIN_RATE = Number(process.env.SM_UPLOAD_MIN_RATE || 512 * 1024); // bytes/s: below this an attempt is "crawling"
const BASE_MS = Number(process.env.SM_UPLOAD_BASE_MS || 120000);
if (!TAG || !DIR) { console.error("usage: release-upload.js --tag <tag> --dir <folder> [--repo owner/name] [--parallel n]"); process.exit(2); }
const R = REPO ? ["-R", REPO] : [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => (n / 1048576).toFixed(1);

/** The draft's assets: name → { id, state } */
function assets() {
  const out = execFileSync(GH, [...PRE, "release", "view", TAG, ...R, "--json", "assets", "--jq", ".assets[] | [.name, .state, (.apiUrl // .url // \"\")] | @tsv"], { encoding: "utf8", maxBuffer: 1 << 26 });
  const m = new Map();
  for (const l of out.split(/\r?\n/).filter(Boolean)) { const [name, state, url] = l.split("\t"); m.set(name, { state, id: (url || "").split("/").pop() }); }
  return m;
}
function deleteStarter(name) {
  const a = assets().get(name);
  if (!a || a.state !== "starter" || !a.id) return;
  try { execFileSync(GH, [...PRE, "api", "-X", "DELETE", `repos/${REPO}/releases/assets/${a.id}`], { stdio: "ignore" }); console.log(`  ${name}: removed the half-uploaded copy a cut-off attempt left (state starter)`); } catch { /* the retry says */ }
}
/** One gh upload, killed when it runs past its time limit. → { ok, out, timedOut } */
function uploadOnce(file, clobber, limitMs) {
  return new Promise((resolve) => {
    const p = spawn(GH, [...PRE, "release", "upload", TAG, file, ...R, ...(clobber ? ["--clobber"] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", timedOut = false;
    p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => { timedOut = true; try { p.kill("SIGKILL"); } catch { /* gone */ } }, limitMs);
    p.on("close", (code) => { clearTimeout(t); resolve({ ok: code === 0 && !timedOut, out: out.trim(), timedOut }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ ok: false, out: e.message, timedOut: false }); });
  });
}
async function uploadFile(file) {
  const name = path.basename(file), size = fs.statSync(file).size, shared = name.startsWith("f-");
  const limit = BASE_MS + Math.round((size / MIN_RATE) * 1000);
  const t0 = Date.now();
  for (let i = 1; i <= ATTEMPTS; i++) {
    const r = await uploadOnce(file, !shared, limit);
    if (r.ok) return { name, size, ms: Date.now() - t0, attempts: i };
    // An f- file the other build job put there first: same name, same bytes — done (never --clobber).
    if (shared && /already_exists|already exists/i.test(r.out) && assets().get(name)?.state === "uploaded") return { name, size, ms: Date.now() - t0, attempts: i, skipped: "already in the draft (the other job's copy)" };
    const why = r.timedOut ? `slower than ${mb(MIN_RATE)} MB/s (limit ${Math.round(limit / 1000)} s)` : r.out.split("\n").pop().slice(0, 200);
    if (i === ATTEMPTS) throw new Error(`${name}: not uploaded after ${ATTEMPTS} attempts (${why})`);
    const wait = BACKOFF_MS[Math.min(i - 1, BACKOFF_MS.length - 1)];
    console.log(`  ${name}: attempt ${i} failed (${why}); retrying in ${Math.round(wait / 1000)} s`);
    if (r.timedOut || /already_exists|already exists/i.test(r.out)) deleteStarter(name);
    await sleep(wait);
  }
}

(async () => {
  const t0 = Date.now();
  const files = fs.readdirSync(DIR).map((n) => path.join(DIR, n)).filter((f) => fs.statSync(f).isFile());
  const have = assets();
  // Named files always (--clobber); f- files only when the draft lacks an uploaded copy.
  const todo = files.filter((f) => { const n = path.basename(f); return !n.startsWith("f-") || have.get(n)?.state !== "uploaded"; });
  // Biggest first, so the long ones start at once and the small ones fill the gaps.
  todo.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  console.log(`release-upload: ${todo.length} of ${files.length} files to upload to ${TAG}${REPO ? ` (${REPO})` : ""}, ${PARALLEL} at a time (${files.length - todo.length} f- files already in the draft)`);
  const done = [], failed = [];
  let next = 0;
  const worker = async () => { for (;;) { const i = next++; if (i >= todo.length) return; try { const r = await uploadFile(todo[i]); done.push(r); console.log(`  ${r.name}: ${mb(r.size)} MB in ${(r.ms / 1000).toFixed(1)} s (${mb(r.size / Math.max(r.ms / 1000, 0.001))} MB/s)${r.attempts > 1 ? `, ${r.attempts} attempts` : ""}${r.skipped ? `, ${r.skipped}` : ""}`); } catch (e) { failed.push(e.message); console.log(`::error title=upload failed::${e.message}`); } } };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length || 1) }, worker));
  // Read back: every file must be in the draft, uploaded.
  const now = assets(), missing = files.map((f) => path.basename(f)).filter((n) => now.get(n)?.state !== "uploaded");
  const bytes = done.reduce((s, r) => s + r.size, 0), secs = (Date.now() - t0) / 1000, retried = done.filter((r) => r.attempts > 1).length;
  const line = `${done.length} files, ${mb(bytes)} MB in ${secs.toFixed(0)} s (${mb(bytes / Math.max(secs, 0.001))} MB/s overall, ${PARALLEL} at a time${retried ? `, ${retried} retried` : ""}); draft now has ${now.size} assets`;
  console.log(`release-upload: ${line}`);
  if (failed.length || missing.length) { console.log(`::error title=upload incomplete::${failed.length} failed, ${missing.length} not in the draft (first: ${missing[0] || failed[0]})`); process.exit(1); }
  console.log(`::notice title=release upload::${line}`);
})().catch((e) => { console.log(`::error title=upload failed::${e.message}`); process.exit(1); });
