#!/usr/bin/env node
// step-guard — runs one test step so that it can never hold a machine in silence (Zee Dec 24 2026).
//
//   node step-guard.js --name "Unit tests" --minutes 10 --silent 4 --normal 5 [--retry here|job|none] -- npm test
//
//   - A heartbeat every minute: how long it runs, how long it has been silent, its last line, on which runner.
//   - --minutes: the hard limit. --silent: the longest time without a line of output. Either one ends the whole
//     process tree and fails with the step, the runner and the last line in the message.
//   - --normal: how long it usually takes. Far past it (twice, and at least --extra minutes more, 3 by default), it is flagged while it runs.
//   - A failure is "machine" (a time-out, a MACHINE-CAUSED line from the test, or a known signature in
//     data/machine-signatures.json) or "product" (everything else). Only "machine" is ever tried again, and only once:
//       here  the same command again on this machine, after --cleanup
//       job   this step ends quietly with result=machine, and the caller's retry job runs it on the next free runner.
//             The checks-gate action must then be the last word: it fails unless that retry passed.
//   - Every attempt goes to the log, the run's summary and guard-results/<step>.json.
// A product failure is never retried. Exit: 0 passed (or handed to the retry job), 1 failed.
"use strict";
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

const SIGNATURES = path.join(__dirname, "..", "data", "machine-signatures.json");
const KEEP = 400; // last lines looked at for a signature
const clean = (s) => String(s).replace(/\u001b\[[0-9;]*m/g, "").replace(/[\r\n]+/g, " ").trim();
const span = (ms) => { const s = Math.round(ms / 1000); return s < 90 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
/** Safe inside a workflow command (::error::). */
const esc = (s) => clean(s).replace(/%/g, "%25").replace(/::/g, ": :");
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "step";

function parse(argv) {
  const o = { name: "", minutes: 0, silent: 0, normal: 0, retry: "none", cleanup: "", attempt: 1, out: "guard-results", beat: 60, extra: 3, cmd: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { o.cmd = argv.slice(i + 1); break; }
    const k = a.replace(/^--/, "");
    if (!a.startsWith("--") || !(k in o) || k === "cmd") throw new Error(`step-guard: unknown option ${a}`);
    const v = argv[++i]; if (v === undefined) throw new Error(`step-guard: ${a} needs a value`);
    if (typeof o[k] === "number") { o[k] = Number(v); if (!Number.isFinite(o[k]) || o[k] < 0) throw new Error(`step-guard: ${a} ${v} is not a number`); } else o[k] = v;
  }
  if (!o.name || !o.cmd.length) throw new Error('step-guard: use --name "Step" --minutes N -- command');
  if (!o.minutes) throw new Error("step-guard: --minutes is required; a step without a limit is what this is for");
  if (!["none", "here", "job"].includes(o.retry)) throw new Error(`step-guard: --retry ${o.retry} (none, here or job)`);
  return o;
}

/** "machine" with the reason, or "product". lines = the end of the output; end = how it ended. */
function classify({ end, lines, signatures }) {
  if (end === "timeout" || end === "silent") return { kind: "machine", why: end === "timeout" ? "ran into its time limit" : "went silent" };
  const said = lines.map(clean).reverse().find((l) => /MACHINE-CAUSED:/.test(l));
  if (said) return { kind: "machine", why: said.replace(/^.*MACHINE-CAUSED:\s*/, "") };
  for (const s of signatures) { const re = new RegExp(s.pattern, "i"); if (lines.some((l) => re.test(l))) return { kind: "machine", why: s.reason }; }
  return { kind: "product", why: "the test itself failed" };
}

function endTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
}

/** The step never sees the guard's own token or inputs. */
const childEnv = () => { const e = { ...process.env }; delete e.GUARD_TOKEN; delete e.GUARD_IN; return e; };

/** One attempt. → { end: exit|timeout|silent, code, ms, last, lines, flagged } */
function attempt(o, { log, runner, onLate = () => {} }) {
  return new Promise((resolve) => {
    const t0 = Date.now(); let heard = t0; let last = ""; let end = "exit"; let flagged = false; const lines = [];
    const win = process.platform === "win32"; const one = o.cmd.length === 1; // one word = a whole command line for the shell
    const child = spawn(o.cmd[0], one ? [] : o.cmd.slice(1), { shell: one, detached: !win, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
    for (const [s, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      let rest = "";
      s.on("data", (b) => { heard = Date.now(); to.write(b); const p = (rest + b).split("\n"); rest = p.pop(); for (const l of p) { if (clean(l)) last = clean(l).slice(0, 200); lines.push(l); } if (lines.length > KEEP) lines.splice(0, lines.length - KEEP); });
      s.on("end", () => { if (rest) { lines.push(rest); if (clean(rest)) last = clean(rest).slice(0, 200); } });
    }
    const stop = (why) => { if (end !== "exit") return; end = why; log(`[guard] ${o.name}: ${why === "timeout" ? `over its limit of ${o.minutes} min` : `no output for ${o.silent} min`} on ${runner}; ending it. Last line: ${last || "none"}`); endTree(child); setTimeout(() => done(null), 10000).unref(); };
    const beat = setInterval(() => {
      const ms = Date.now() - t0; log(`[guard] ${o.name}: running ${span(ms)}, last output ${span(Date.now() - heard)} ago, on ${runner}. Last line: ${last || "none"}`);
    }, o.beat * 1000);
    const watch = setInterval(() => {
      const ms = Date.now() - t0;
      if (!flagged && o.normal && ms > Math.max(o.normal * 2, o.normal + o.extra) * 60000) { flagged = true; log(`::warning title=${esc(o.name)} is running long::${esc(`${span(ms)} so far, usually ${o.normal} min, on ${runner}. Last line: ${last || "none"}`)}`); onLate({ ms, last }); }
      if (ms > o.minutes * 60000) stop("timeout"); else if (o.silent && Date.now() - heard > o.silent * 60000) stop("silent");
    }, 250);
    let over = false;
    function done(code) { if (over) return; over = true; clearInterval(beat); clearInterval(watch); resolve({ end, code, ms: Date.now() - t0, last, lines, flagged }); }
    child.on("error", (e) => { lines.push(e.message); last = e.message; done(127); });
    child.on("close", (code) => done(code));
  });
}

const append = (file, text) => { if (file) fs.appendFileSync(file, text); };

/** Tell the pull request while the step is still running. Needs GUARD_TOKEN with "issues: write" or "pull-requests: write"; without it the log has it. */
async function tellLate(o, runner, late, env, log) {
  const pr = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF || ""); if (!env.GUARD_TOKEN || !pr) return;
  const body = `**"${o.name}" is running long.** ${span(late.ms)} so far, usually ${o.normal} min, on \`${runner}\`. It is ended at ${o.minutes} min.\n\nLast line: \`${late.last.replace(/`/g, "'") || "none"}\`\n\n${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  try { const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/issues/${pr[1]}/comments`, { method: "POST", headers: { Authorization: `Bearer ${env.GUARD_TOKEN}`, Accept: "application/vnd.github+json" }, body: JSON.stringify({ body }), signal: AbortSignal.timeout(20000) }); if (!r.ok) log(`[guard] the note on the pull request was refused (HTTP ${r.status}); it is in this log`); } catch (e) { log(`[guard] the note on the pull request failed: ${e.message}`); }
}

async function main(argv, { env = process.env, log = console.log, signatures = JSON.parse(fs.readFileSync(SIGNATURES, "utf8")).signatures } = {}) {
  const o = parse(argv); const runner = env.RUNNER_NAME || os.hostname(); const attempts = []; let result;
  for (let n = 0; ; n++) {
    const number = o.attempt + n; log(`[guard] ${o.name}: attempt ${number} on ${runner}, limit ${o.minutes} min${o.silent ? `, at most ${o.silent} min of silence` : ""}`);
    const r = await attempt(o, { log, runner, onLate: (x) => { tellLate(o, runner, x, env, log); } });
    const ok = r.end === "exit" && r.code === 0; const c = ok ? { kind: "passed", why: "" } : classify({ end: r.end, lines: r.lines, signatures });
    attempts.push({ attempt: number, runner, result: c.kind, why: c.why, seconds: Math.round(r.ms / 1000), exit: r.code, last: r.last, late: r.flagged });
    if (ok) { result = "passed"; break; }
    const msg = `${o.name} on ${runner}, attempt ${number}: ${c.why}, after ${span(r.ms)}. Last line: ${r.last || "none"}`;
    if (c.kind === "product") { log(`::error title=${esc(o.name)} failed::${esc(msg)}`); result = "failed"; break; }
    if (o.retry === "here" && n === 0) {
      log(`::warning title=Machine-caused, trying once more::${esc(msg)}`);
      if (o.cleanup) { const x = spawnSync(o.cleanup, { shell: true, stdio: "inherit", timeout: 120000 }); if (x.status !== 0) log(`[guard] the clean-up ended with ${x.status}`); }
      continue;
    }
    if (o.retry === "job") { log(`::warning title=Machine-caused, handed to the retry job::${esc(msg)}`); result = "machine"; break; }
    log(`::error title=${esc(o.name)} failed (machine-caused)::${esc(msg)}`); result = "failed"; break;
  }
  const retried = attempts.length > 1 || o.attempt > 1;
  fs.mkdirSync(o.out, { recursive: true });
  fs.writeFileSync(path.join(o.out, `${slug(o.name)}-${o.attempt}.json`), JSON.stringify({ step: o.name, result, attempts }, null, 1));
  const cell = (s) => String(s).replace(/\|/g, "\\|");
  append(env.GITHUB_STEP_SUMMARY, `\n**${o.name}:** ${{ passed: retried ? "passed on the retry" : "passed", machine: "machine-caused, handed to the retry job", failed: "failed" }[result]}\n\n| Attempt | Runner | Result | Time | Why |\n|---|---|---|---|---|\n${attempts.map((a) => `| ${a.attempt} | ${a.runner} | ${a.result} | ${span(a.seconds * 1000)} | ${cell(a.why || (a.late ? "slower than usual" : ""))} |`).join("\n")}\n`);
  append(env.GITHUB_OUTPUT, `result=${result}\nretried=${retried}\nattempts=${JSON.stringify(attempts.map(({ last, ...a }) => a))}\n`);
  if (result === "machine") append(env.GITHUB_ENV, "GUARD_HANDED=true\n"); // later steps of the job ask for it: if: env.GUARD_HANDED != 'true'
  return { result, attempts, code: result === "failed" ? 1 : 0 };
}

if (require.main === module) main(process.argv.slice(2)).then((r) => process.exit(r.code), (e) => { console.error(e.message); process.exit(2); });
module.exports = { parse, classify, attempt, main, span };
