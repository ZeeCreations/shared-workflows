#!/usr/bin/env node
// Setup check for a new (or existing) program: the same two gates the Registrar has, run at setup, before any build
// (Zee hard rule, Dec 24 2026 7:23 PM). Exit 1 = setup is not done. What fails here is fixed by whoever runs setup
// (Muse or Claude); it is never handed to Zee.
//   1. Runner scope of the program's exact repo, Windows and macOS each (registrar-gates.js runnerScope).
//   2. Master Board push: the program's card, pushed with the token this repo holds. Program repos need no board secret.
//      A program whose push landed before (board/<app>.json on the registry branch) is not pushed over.
// Env: APP (id), NAME, REPO (owner/name it is built in), PLATFORMS ("windows,macos"), RUNNERS_TOKEN, VAULT_APP_TOKEN,
//      VAULT_TOKEN, MASTER_BOARD_TOKEN, MASTER_BOARD_URL (default merge-bot/config.json board.target).
"use strict";
const path = require("path");
const { runnerScope, platformsOf, buildRepoOf, registrationEvent, boardGate } = require("./registrar-gates");
const { boardPush } = require("./merge-bot");
const RECORD = "https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/board/";

/** The card of a program that was just set up. Pure. */
function setupEvent({ id, name, runId, now }) {
  const ev = registrationEvent({ id, name, version: "setup", tag: "", repo: "", runId, now });
  return { ...ev, data: { ...ev.data, lane: "cooking", status_line: "set up: runners and board push verified, first release not out yet" } };
}

async function check({ app, name, repo, platforms, env, url, fetchFn = fetch, push = boardPush, log = console.log }) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(app || "")) return { ok: false, rows: [["input", false, `bad app id "${app}"`]] };
  if (!buildRepoOf({ private_repo: repo })) return { ok: false, rows: [["input", false, `bad repo "${repo}"`]] };
  const want = platformsOf(String(platforms || "windows,macos").split(",").map((s) => s.trim()));
  if (!want.length) return { ok: false, rows: [["input", false, `no platform in "${platforms}" (windows, macos)`]] };
  const rows = [], s = await runnerScope({ private_repo: repo }, { platforms: want, fetchFn, env });
  if (s.platforms) for (const p of want) rows.push([`runner scope, ${p}`, s.platforms[p].ok, s.platforms[p].why]);
  else rows.push(["runner scope", false, s.why]);
  let rec = null;
  try { const r = await fetchFn(`${RECORD}${app}.json`); if (r.ok) rec = await r.json(); } catch { /* no record: push */ }
  if (rec?.ok) rows.push(["Master Board push", true, `landed before: v${rec.version} at ${rec.at}`]);
  else if (!s.ok) rows.push(["Master Board push", false, "not pushed: the runner scope comes first"]);
  else { const b = await boardGate(setupEvent({ id: app, name, runId: env.GITHUB_RUN_ID || "local" }), { url, token: env.MASTER_BOARD_TOKEN, push }); rows.push(["Master Board push", b.ok, b.why]); }
  for (const [what, ok, why] of rows) log(`${ok ? "PASS" : "FAIL"} ${what}: ${why}`);
  return { ok: rows.every((r) => r[1]), rows };
}

async function main() {
  const e = process.env, cfg = require(path.join(__dirname, "..", "merge-bot", "config.json"));
  const r = await check({ app: (e.APP || "").trim(), name: (e.NAME || "").trim() || e.APP, repo: (e.REPO || "").trim(), platforms: e.PLATFORMS, env: e, url: e.MASTER_BOARD_URL || cfg.board?.target });
  if (e.GITHUB_STEP_SUMMARY) require("fs").appendFileSync(e.GITHUB_STEP_SUMMARY, `### Setup check: ${e.APP} (${e.REPO})\n\n| Check | Result | Evidence |\n| --- | --- | --- |\n${r.rows.map(([a, ok, c]) => `| ${a} | ${ok ? "pass" : "FAIL"} | ${String(c).replace(/\|/g, "/")} |`).join("\n")}\n`);
  if (!r.ok) { console.log("::error::Setup is not done: see the FAIL lines. Muse or Claude fixes these; they are never a Needs You item for Zee."); process.exit(1); }
}

module.exports = { setupEvent, check };
if (require.main === module) main().catch((err) => { console.log(`::error::${err.message}`); process.exit(1); });
