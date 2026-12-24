#!/usr/bin/env node
// checks-gate — the last word on a run whose steps may be retried on another runner (see step-guard.js --retry job).
// GATE = JSON list: { step, job: needs.<job>.result, first: outputs.result, retry: outputs.result of the retry job,
//   retryJob: needs.<retry job>.result, attempts: [outputs.attempts, outputs.attempts of the retry] }.
// Passes only when each step passed, or was machine-caused and its retry passed. Anything missing fails.
"use strict";
const fs = require("node:fs");
function judge(x) {
  if (x.first === "passed" && x.job === "success") return { ok: true, say: "passed" };
  if (x.first === "machine") {
    if (x.job !== "success") return { ok: false, say: `machine-caused, and its job ended as ${x.job || "missing"}` };
    if (x.retry === "passed" && x.retryJob === "success") return { ok: true, say: "PASSED ON THE RETRY, the first attempt was machine-caused" };
    return { ok: false, say: `machine-caused, and the retry ${x.retry === "failed" ? "failed too" : `did not pass (${x.retry || x.retryJob || "it never ran"})`}` };
  }
  return { ok: false, say: x.first === "failed" ? "failed" : `no result (job: ${x.job || "missing"})` };
}
function gate(list) {
  if (!Array.isArray(list) || !list.length) throw new Error("checks-gate: nothing to check, so it can't pass");
  const rows = []; let ok = true;
  for (const x of list) {
    const j = judge(x); ok = ok && j.ok; rows.push(`| ${x.step} | ${j.ok ? "pass" : "**FAIL**"} | ${j.say} |`);
    for (const a of (x.attempts || []).flatMap((s) => { try { return typeof s === "string" ? JSON.parse(s || "[]") : s || []; } catch { return []; } })) rows.push(`| ↳ attempt ${a.attempt} | ${a.result} | ${a.runner}, ${a.seconds} s${a.why ? `: ${String(a.why).replace(/\|/g, "\\|")}` : ""} |`);
  }
  return { ok, retried: list.some((x) => x.first === "machine"), text: `## Merge gate: ${ok ? "pass" : "FAIL"}\n\n| Step | Result | Detail |\n|---|---|---|\n${rows.join("\n")}\n` };
}
if (require.main === module) {
  let r; try { r = gate(JSON.parse(process.env.GATE || "[]")); } catch (e) { console.error(e.message); process.exit(1); }
  console.log(r.text); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, r.text);
  if (r.retried) console.log(`::warning title=Machine-caused retry::${r.ok ? "A step passed only on its second runner. Both attempts are in the summary." : "A machine-caused step did not pass on its retry."}`);
  process.exit(r.ok ? 0 : 1);
}
module.exports = { gate, judge };
