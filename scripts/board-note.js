#!/usr/bin/env node
"use strict";
// A program's Master Board card, told by hand: what a release waits for, or its read-back evidence with links.
// The Registrar pushes a card when a release is registered and the Setup check when its setup fails. Neither can say
// "0.5.0 waits for the only Mac", and without this the card kept its older text (BurstShot, Dec 25 2026).
// It writes no board/<app>.json record: only a registration is one, so the Registrar still pushes its own card.
// Env: APP, NAME, LANE (blocked | cooking | done), STATUS, WAITING_ON, NEXT_ACTION, EVIDENCE ("label=https://..." per line
//      or split by " | "), MASTER_BOARD_TOKEN, MASTER_BOARD_URL (default merge-bot/config.json board.target).
// This repo is public: everything given here is public too. No titles of private changes, no names, no secrets.
const fs = require("fs");
const path = require("path");
const { registrationEvent, boardGate } = require("./registrar-gates");
const { boardPush, boardRead, readLine } = require("./merge-bot");
const LANES = ["blocked", "cooking", "done"];

/** "label=url" pairs, by line or " | ". → [{ label, url }]; throws on anything but https. Pure. */
function evidenceOf(text) {
  return String(text || "").split(/\r?\n| \| /).map((s) => s.trim()).filter(Boolean).map((s) => {
    const at = s.indexOf("=https://");
    if (at < 1) throw new Error(`evidence "${s}" is not label=https://...`);
    return { label: s.slice(0, at).trim().slice(0, 80), url: new URL(s.slice(at + 1)).toString() };
  });
}

/** The card. "done" needs a link that shows it, "blocked" needs who or what it waits for. Text that is too long is refused,
 *  not cut: a cut sentence can say the opposite. Pure. */
function noteEvent({ app, name, lane, status, waitingOn = "", nextAction = "", evidence = "", runId = "local", now }) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(app || "")) throw new Error(`bad app id "${app}"`);
  if (!LANES.includes(lane)) throw new Error(`lane "${lane}" is not one of ${LANES.join(", ")}`);
  if (!status) throw new Error("status is empty");
  for (const [what, v] of [["status", status], ["waiting_on", waitingOn], ["next_action", nextAction]]) if (v.length > 200) throw new Error(`${what} is ${v.length} characters (max 200)`);
  const links = evidenceOf(evidence);
  if (lane === "done" && !links.length) throw new Error("done needs at least one evidence link");
  if (lane === "blocked" && !waitingOn) throw new Error("blocked needs waiting_on: the exact blocker");
  const ev = registrationEvent({ id: app, name, version: "note", tag: "", repo: "", runId, now, statusLine: status, evidence: links });
  return { ...ev, data: { ...ev.data, lane, waiting_on: waitingOn, next_action: nextAction } };
}

async function main(e = process.env) {
  const t = (k) => String(e[k] || "").trim();
  const ev = noteEvent({ app: t("APP"), name: t("NAME") || t("APP"), lane: t("LANE"), status: t("STATUS"), waitingOn: t("WAITING_ON"), nextAction: t("NEXT_ACTION"), evidence: t("EVIDENCE"), runId: t("GITHUB_RUN_ID") || "local" });
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "merge-bot", "config.json"), "utf8"));
  const b = await boardGate(ev, { url: t("MASTER_BOARD_URL") || cfg.board?.target, token: e.MASTER_BOARD_TOKEN, push: boardPush });
  console.log(JSON.stringify({ card: ev.target.project_id, ...ev.data, evidence: ev.evidence }, null, 1));
  console.log(`${b.ok ? "PASS" : "FAIL"} ${b.why}`);
  if (!b.ok) throw new Error(b.why);
  console.log(readLine(await boardRead(ev.target.project_id, { url: t("MASTER_BOARD_URL") || cfg.board?.target, token: e.MASTER_BOARD_TOKEN })));
}

if (require.main === module) main().catch((err) => { console.log(`::error::${err.message}`); process.exit(1); });
module.exports = { noteEvent, evidenceOf };
