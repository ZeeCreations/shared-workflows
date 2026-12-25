#!/usr/bin/env node
// Start the Registrar for one release (Zee, Dec 25 2026: a start-only key for AI-Vault). await-registration.yml runs
// this before it waits, when the caller passes `registrar_start_key`: a fine-grained token limited to this repository
// with Actions read/write, so it can start workflows here and nothing else. It starts public-registry.yml ONCE, scoped
// to the app: the Publisher publishes the app's staged draft, the Registrar registers it, and the run acknowledges the
// release at acks/<app>/<tag>.json. Without a key it does nothing: the release waits for the daily run or a hand start.
// A key GitHub refuses fails the release run at once with the reason, instead of 40 minutes later with a timeout.
// Env: START_KEY, APP_SLUG (required), VERSION (default: the caller's package.json), TAG (default v<version>).
"use strict";
const { callerVersion } = require("./await-registration.js");
const REPO = "ZeeCreations/shared-workflows", WORKFLOW = "public-registry.yml";

/** What a refused start means, in words a person can act on. Pure. */
function startProblem(status, message = "") {
  const said = message ? ` (GitHub said: ${message})` : "";
  if (status === 401) return `the key REGISTRAR_START_KEY is expired, revoked or pasted wrong${said}`;
  if (status === 403 || status === 404) return `the key REGISTRAR_START_KEY may not start workflows in ${REPO}: it needs that repository and the permission Actions: Read and write${said}`;
  return `GitHub answered ${status}${said}`;
}

/** One start, asked again only when GitHub itself did not take it (5xx, 429 or no connection). → { ok, words } */
async function start({ key, app, tag, fetchImpl = fetch, waits = [5, 20], sleep = (s) => new Promise((ok) => setTimeout(ok, s * 1000)) }) {
  for (let n = 0; ; n++) {
    let words, again;
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
        method: "POST",
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "start-registrar" },
        body: JSON.stringify({ ref: "main", inputs: { only: app, tag } }),
      });
      if (res.ok) return { ok: true, words: `Registrar started for ${app} ${tag}. Acknowledgement: https://github.com/${REPO}/tree/registry/acks/${app}` };
      let message = "";
      try { message = String(JSON.parse(await res.text()).message || ""); } catch { /* no JSON body */ }
      words = startProblem(res.status, message); again = res.status >= 500 || res.status === 429;
    } catch (err) { words = `GitHub could not be reached (${err.message})`; again = true; }
    if (!again || n >= waits.length) return { ok: false, words };
    console.log(`${words}: asking again in ${waits[n]} s`);
    await sleep(waits[n]);
  }
}

async function main(env = process.env) {
  const key = (env.START_KEY || "").trim(), app = (env.APP_SLUG || "").trim();
  if (!app) throw new Error("APP_SLUG is required");
  if (!key) { console.log("No registrar_start_key from the caller: not starting the Registrar from here."); return; }
  const tag = (env.TAG || "").trim() || `v${(env.VERSION || "").trim() || callerVersion()}`;
  const r = await start({ key, app, tag });
  if (!r.ok) { console.log(`::error::The Registrar was not started for ${app} ${tag}: ${r.words}`); process.exit(1); }
  console.log(r.words);
}
module.exports = { startProblem, start, main };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
