#!/usr/bin/env node
// Push-based Registrar (Zee locked Dec 21 2026, 5:49 AM MST): a release pushes a notification, the Registrar runs
// ONCE for that release, registers it and acknowledges it; a failure alerts once with the exact reason; no polling or
// retry loop; one slow daily run stays as the safety net for missed pushes (the Master Board pattern).
//
// This file holds the pieces of that contract that are pure (tested in tests/registrar-event.test.js) and a small CLI
// the workflow calls:
//   node scripts/registrar-event.js event   → reads the trigger, prints app=/tag=/scoped= to GITHUB_OUTPUT
//   node scripts/registrar-event.js ack     → writes the acknowledgement for the pushed release (OUT_DIR/acks/...)
//   node scripts/registrar-event.js alert   → writes alert.json { failed, fingerprint, body } from the two reports
//
// Acknowledgement: OUT_DIR/acks/<app>/<tag>.json on the public `registry` branch, tied to the app, the version/tag and
// the run: { app, tag, version, result, run, at, source }. result is "registered" (this run registered it and read it
// back), "already-registered" (it was registered before; nothing was written twice) or "failed" (with step + reason).
// A push for a release whose ack already says registered/already-registered is answered from the ack: no second
// registration, no second alert.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const APP_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const DONE = new Set(["registered", "already-registered"]);

/** The release a run is for, from the trigger. → { app, tag, source } (app/tag "" for a full run). Throws on a bad push. Pure. */
function parseEvent({ eventName, payload = {}, inputs = {} }) {
  let app = "", tag = "", source = eventName || "";
  if (eventName === "repository_dispatch") {
    const p = payload.client_payload || {};
    app = String(p.app || "").trim(); tag = String(p.tag || "").trim();
    if (p.source) source = `repository_dispatch from ${String(p.source).slice(0, 120)}`;
    if (!app || !tag) throw new Error(`release-published push without app and tag (got app="${app}" tag="${tag}")`);
  } else if (eventName === "workflow_dispatch") {
    app = String(inputs.only || "").trim(); tag = String(inputs.tag || "").trim();
    if (tag && !app) throw new Error("a tag was given without an app id (only)");
  }
  if (app && !APP_RE.test(app)) throw new Error(`bad app id "${app}"`);
  if (tag && !TAG_RE.test(tag)) throw new Error(`bad tag "${tag}"`);
  return { app, tag, source };
}

/** Path of the acknowledgement for one release, inside the registry branch. Pure. */
function ackPath(app, tag) {
  if (!APP_RE.test(app) || !TAG_RE.test(tag)) throw new Error(`bad ack key ${app}/${tag}`);
  return path.posix.join("acks", app, `${tag}.json`);
}

/** Is this release already acknowledged as registered? → { done, why }. Pure. */
function ackDecision(ack, app, tag) {
  if (!ack) return { done: false, why: "no acknowledgement yet" };
  if (ack.app !== app || ack.tag !== tag) return { done: false, why: "acknowledgement is for another release" };
  if (DONE.has(ack.result)) return { done: true, why: `already acknowledged as ${ack.result} by ${ack.run} (${ack.at})` };
  return { done: false, why: `last attempt ${ack.result} in ${ack.run}: trying again on this push` };
}

/** The acknowledgement this run writes for the pushed release. Pure. */
function buildAck({ app, tag, run, at, source, registrar = null, publisher = null, failures = [] }) {
  const mine = (list) => (list || []).filter((x) => x.id === app && (!x.tag || x.tag === tag));
  const reg = mine(registrar?.registered)[0];
  const fail = failures.filter((f) => !f.app || f.app === app);
  let result, version = reg?.version || "";
  if (fail.length) result = "failed";
  else if (reg) result = "registered";
  else if (registrar) result = "already-registered";
  else result = "failed";
  const ack = { app, tag, version, result, run, at, source };
  if (result === "failed") ack.failures = fail.length ? fail : [{ step: "Registrar", app, reason: "the registrar did not run (no report)" }];
  if (publisher) ack.published = mine(publisher.published).map((p) => p.tag || p.version || "").filter(Boolean);
  return ack;
}

/** A Firebase / GitHub message carries random suggestions and ids that change every run; the fingerprint must not. Pure. */
function normalizeReason(s) {
  return String(s || "")
    .replace(/try something like `[^`]*`/gi, "try something like <suggestion>")
    .replace(/https:\/\/github\.com\/[^\s)]+\/actions\/runs\/\d+/g, "<run>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{5,}\b/gi, "<id>")
    .replace(/\s+/g, " ")
    .trim();
}

/** Every failure of a run, named by step + app + tag + reason. Never empty when the run failed. Pure. */
function collectFailures({ publisher, registrar, steps = {}, failed = false }) {
  const out = [];
  for (const f of publisher?.failed || []) out.push({ step: `Publisher${f.step ? `: ${f.step}` : ""}`, app: f.id || "", tag: f.tag || "", reason: String(f.error || f.step || "failed") });
  for (const f of registrar?.failed || []) out.push({ step: `Registrar${f.step ? `: ${f.step}` : ""}`, app: f.id || "", tag: f.tag || (f.version ? `v${f.version}` : ""), reason: String(f.error || f.step || "failed") });
  // A step that failed without writing a report line (a crash, a push, the read-back gate) is named by the step.
  const named = new Set(out.map((f) => f.step.split(":")[0]));
  for (const [name, outcome] of Object.entries(steps)) if (outcome === "failure" && !named.has(name)) out.push({ step: name, app: "", tag: "", reason: `step "${name}" failed: see its log` });
  // Nothing named at all (a step this file does not know): still never an empty list.
  if (!out.length && failed) out.push({ step: "Registrar run", app: "", tag: "", reason: "a step outside the publisher and registrar failed: see the run's log" });
  return out;
}

/** Same failures (ignoring random suggestions and run ids) → same fingerprint. Pure. */
function fingerprint(failures) {
  const keys = failures.map((f) => `${f.step}|${f.app}|${f.tag}|${normalizeReason(f.reason)}`).sort();
  return crypto.createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16);
}

/** The alert text: one line per failure with the exact step and reason. Pure. */
function alertBody({ failures, fp, run, scope }) {
  const lines = failures.map((f) => `- **${f.step}**${f.app ? ` — \`${f.app}\`${f.tag ? ` ${f.tag}` : ""}` : ""}: ${String(f.reason).replace(/\s+/g, " ").slice(0, 600)}`);
  return [
    `The Registrar failed (${scope}): ${run}`,
    "",
    ...lines,
    "",
    "This failure is posted once. The same failure (same step, app, release and reason) is not posted again; it shows in the daily safety-net run until fixed. Fix the cause, then push the release again (or run **Registrar + public registry** with that app). The issue closes itself on the next clean daily run.",
    "",
    `<!-- registrar-fp:${fp} -->`,
  ].join("\n");
}

/** The fingerprint an earlier alert carries, or "". Pure. */
function fingerprintOf(text) {
  const m = /<!-- registrar-fp:([0-9a-f]{16}) -->/.exec(String(text || ""));
  return m ? m[1] : "";
}

/** The version the app's Vault manifest is registered at ("" when unknown), for an "already-registered" ack. */
function manifestVersion(vault, app) {
  const reg = readJson(path.join(vault, "programs/software-registry.json"));
  const e = (reg?.apps || []).find((x) => x.id === app);
  const m = e ? readJson(path.join(vault, String(e.manifest_path || ""))) : null;
  return m?.version ? String(m.version) : "";
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } }
function output(k, v) { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); console.log(`${k}=${v}`); }

function main() {
  const cmd = process.argv[2];
  if (cmd === "event") {
    const payload = readJson(process.env.GITHUB_EVENT_PATH || "") || {};
    const ev = parseEvent({ eventName: process.env.GITHUB_EVENT_NAME, payload, inputs: payload.inputs || {} });
    output("app", ev.app); output("tag", ev.tag); output("scoped", ev.app ? "true" : "false");
    let done = false;
    if (ev.app && ev.tag) {
      const d = ackDecision(readJson(path.join(process.env.OUT_DIR || "out", ackPath(ev.app, ev.tag))), ev.app, ev.tag);
      console.log(`${ev.app} ${ev.tag}: ${d.why}`);
      done = d.done;
    }
    output("done", done ? "true" : "false");
    console.log(`Trigger: ${ev.source}${ev.app ? ` → only ${ev.app}${ev.tag ? ` ${ev.tag}` : ""}` : " → full run"}`);
    return;
  }
  if (cmd === "ack") {
    const app = process.env.EVENT_APP, tag = process.env.EVENT_TAG;
    if (!app || !tag) { console.log("Not a pushed release: no acknowledgement."); return; }
    const steps = JSON.parse(process.env.STEPS_JSON || "{}");
    const failures = collectFailures({ publisher: readJson("publisher-report.json"), registrar: readJson("registrar-report.json"), steps });
    const ack = buildAck({ app, tag, run: process.env.RUN_URL, at: new Date().toISOString(), source: process.env.EVENT_SOURCE || "", registrar: readJson("registrar-report.json"), publisher: readJson("publisher-report.json"), failures });
    if (!ack.version) ack.version = manifestVersion(process.env.VAULT_DIR || "vault", app);
    const f = path.join(process.env.OUT_DIR || "out", ackPath(app, tag));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(ack, null, 1) + "\n");
    console.log(`Acknowledgement ${ackPath(app, tag)}: ${ack.result}${ack.version ? ` (v${ack.version})` : ""}`);
    return;
  }
  if (cmd === "alert") {
    const steps = JSON.parse(process.env.STEPS_JSON || "{}");
    const failures = collectFailures({ publisher: readJson("publisher-report.json"), registrar: readJson("registrar-report.json"), steps, failed: true });
    const fp = fingerprint(failures);
    const scope = process.env.EVENT_APP ? `push for ${process.env.EVENT_APP} ${process.env.EVENT_TAG || ""}`.trim() : `${process.env.GITHUB_EVENT_NAME || "run"} (all apps)`;
    fs.writeFileSync("alert.json", JSON.stringify({ failures, fingerprint: fp, body: alertBody({ failures, fp, run: process.env.RUN_URL, scope }) }, null, 1));
    for (const f of failures) console.log(`::error::${f.step}${f.app ? ` ${f.app}` : ""}${f.tag ? ` ${f.tag}` : ""}: ${f.reason}`);
    console.log(`Failure fingerprint ${fp} (${failures.length} failure(s)).`);
    return;
  }
  throw new Error(`usage: registrar-event.js event|ack|alert`);
}

module.exports = { manifestVersion, parseEvent, ackPath, ackDecision, buildAck, normalizeReason, collectFailures, fingerprint, alertBody, fingerprintOf };
if (require.main === module) { try { main(); } catch (e) { console.log(`::error::${e.message}`); process.exit(1); } }
