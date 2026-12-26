#!/usr/bin/env node
// One Master Board card for a program's work, pushed centrally (Zee hard rule, Dec 24 2026: the board token lives only
// here, never in chat). Used by Claude or Muse to put a merge order, what merged, a blocker or a release read-back on
// the program's card. Env: PROJECT_ID, NAME, LANE (cooking|blocked|done|...), STATUS_LINE, NEXT_ACTION, WAITING_ON,
// EVIDENCE (space-separated https URLs), MASTER_BOARD_TOKEN, MASTER_BOARD_URL (default merge-bot/config.json board.target).
const path = require("path");
const { boardPush, boardRead, readLine } = require("./merge-bot");

/** The card. The board merges a push over the old card, so a card that no longer waits on Zee drops its old question here. Pure. */
function statusEvent({ projectId, name, lane = "cooking", statusLine, nextAction = "", waitingOn = "", evidence = [], runId = "local", now = () => new Date().toISOString() }) {
  const id = String(projectId || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error(`project_id "${projectId}" is not a board project id`);
  if (!String(statusLine || "").trim()) throw new Error("status_line is empty");
  const urls = evidence.filter((u) => /^https:\/\/\S+$/.test(u)).slice(0, 8);
  return {
    schema_version: "1.0",
    event_id: `status-${runId}-${id}`,
    occurred_at: now(),
    facet: "work",
    target: { project_id: id },
    project: { name: name || id },
    data: { lane, status_line: String(statusLine).slice(0, 200), waiting_on: String(waitingOn).slice(0, 80), next_action: String(nextAction).slice(0, 200), ...(lane === "waiting_zee" ? {} : { decision: null }) },
    evidence: urls.map((url) => ({ url, label: url.replace(/^https:\/\/github\.com\//, "").slice(0, 60) })),
  };
}

async function main() {
  const e = process.env; const cfg = require(path.join(__dirname, "..", "merge-bot", "config.json"));
  const url = e.MASTER_BOARD_URL || cfg.board?.target; if (!url) throw new Error("no Master Board target");
  if (!e.MASTER_BOARD_TOKEN) throw new Error("MASTER_BOARD_TOKEN is not available to shared-workflows");
  const ev = statusEvent({ projectId: e.PROJECT_ID, name: e.NAME, lane: e.LANE || "cooking", statusLine: e.STATUS_LINE, nextAction: e.NEXT_ACTION, waitingOn: e.WAITING_ON, evidence: String(e.EVIDENCE || "").split(/\s+/).filter(Boolean), runId: e.GITHUB_RUN_ID || "local" });
  const r = await boardPush(ev, { url, token: e.MASTER_BOARD_TOKEN });
  if (!r?.ok) throw new Error(`Master Board push not verified (${r?.why || "no answer"})`);
  console.log(`Master Board push landed (HTTP ${r.status}${r.outcome ? `, ${r.outcome}` : ""}): ${r.card || ev.target.project_id} [${ev.data.lane}] ${ev.data.status_line}`);
  console.log(readLine(await boardRead(ev.target.project_id, { url, token: e.MASTER_BOARD_TOKEN })));
}

if (require.main === module) main().catch((x) => { console.error(`board-status.js FAILED: ${x.message}`); process.exit(1); });
module.exports = { statusEvent };
