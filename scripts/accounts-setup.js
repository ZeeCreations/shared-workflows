#!/usr/bin/env node
// accounts-setup — switch on online accounts for the apps in data/accounts.json, centrally (SchoolOfLife v0.4.0, Zee
// Dec 28 2026: local profile first, optional email-link sign-in for backup and sync, sign-up open to anyone).
//
// Zee's rules (Dec 25 2026): no per-repo secret, no hosting choice and no key from Zee; secrets only through the central
// route. So this runs here, with the org secret FIREBASE_SERVICE_ACCOUNT the publisher already deploys web apps with, in
// the shared Firebase project. An app carries no key: it reads the public web config its Hosting site serves at
// /__/firebase/init.json. Every step is checked and READ BACK; any step that can't be done stops the run (fail closed)
// and names the step, so nothing is half switched on without saying so.
//
// Steps, each idempotent (a second run changes nothing):
//   1. web config  — the app's Hosting site is linked to a Firebase web app, so init.json serves apiKey + projectId
//                    (a web app is made, named after the app, if the project has none for it)
//   2. sign-in     — Firebase Authentication: email sign-in on, password not required (= email link), the app's
//                    domains authorized for the link to land on
//   3. storage     — Cloud Firestore (default) database exists
//   4. rules       — data/firestore.rules released for Cloud Firestore. It is the project's ONLY rules file, so this step
//                    refuses to replace rules it did not write (another app's), and says so
// Read-back: init.json live on each site, the auth config, the database, the live ruleset's source = data/firestore.rules.
// Env: FIREBASE_SERVICE_ACCOUNT (JSON), DRY_RUN ("true": read and print only), ONLY (one app id).
// The log is public: it prints names and yes/no, never a key or token.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { accessToken } = require("./web-deploy");

const DATA = path.join(__dirname, "..", "data");
const RULES_MARK = "// managed by shared-workflows accounts-setup";
const API = {
  fbm: "https://firebase.googleapis.com/v1beta1",
  hosting: "https://firebasehosting.googleapis.com/v1beta1",
  auth: "https://identitytoolkit.googleapis.com/admin/v2",
  fs: "https://firestore.googleapis.com/v1",
  rules: "https://firebaserules.googleapis.com/v1",
};

/** data/accounts.json, checked. Pure. */
function appsOf(doc, only = "") {
  const apps = (doc && doc.apps) || [];
  if (!Array.isArray(apps) || !apps.length) throw new Error("data/accounts.json lists no app");
  for (const a of apps) {
    if (!/^[a-z0-9-]+$/.test(a.app || "")) throw new Error(`data/accounts.json: bad app id ${a.app}`);
    if (!/^[a-z0-9-]{6,63}$/.test(a.site || "")) throw new Error(`data/accounts.json: ${a.app} names no Hosting site`);
    if (a.signIn !== "email-link") throw new Error(`data/accounts.json: ${a.app} sign-in "${a.signIn}" is not "email-link"`);
  }
  return only ? apps.filter((a) => a.app === only) : apps;
}

/** The domains an app's sign-in link may land on. Pure. */
const domainsOf = (a) => [`${a.site}.web.app`, `${a.site}.firebaseapp.com`];

/** What the auth config must become, or null when it already is. Pure. */
function authPatch(cfg, apps) {
  const email = (cfg && cfg.signIn && cfg.signIn.email) || {};
  const have = new Set((cfg && cfg.authorizedDomains) || []);
  const want = [...have];
  for (const a of apps) for (const d of domainsOf(a)) if (!have.has(d)) want.push(d);
  const needEmail = email.enabled !== true || email.passwordRequired !== false;
  const needDomains = want.length !== have.size;
  if (!needEmail && !needDomains) return null;
  const mask = [], body = {};
  if (needEmail) { mask.push("signIn.email.enabled", "signIn.email.passwordRequired"); body.signIn = { email: { enabled: true, passwordRequired: false } }; }
  if (needDomains) { mask.push("authorizedDomains"); body.authorizedDomains = want; }
  return { mask: mask.join(","), body, added: want.filter((d) => !have.has(d)) };
}

/** Whether a live ruleset may be replaced by ours: none yet, Firebase's untouched default, or one we wrote. Pure. */
function rulesReplaceable(source) {
  if (!source) return { ok: true, why: "no rules released yet" };
  if (source.includes(RULES_MARK)) return { ok: true, why: "rules written by this step" };
  const flat = source.replace(/\/\/.*$/gm, "").replace(/\s+/g, " ").trim();
  if (/^rules_version = '2'; service cloud\.firestore \{ match \/databases\/\{database\}\/documents \{ match \/\{document=\*\*\} \{ allow read, write: if (false|request\.time < timestamp\.date\(\d+, \d+, \d+\));? \} \} \}$/.test(flat)) return { ok: true, why: "Firebase's default rules (nothing else uses Firestore)" };
  return { ok: false, why: "the project already has Firestore rules this step did not write (another app uses Firestore); merge them into data/firestore.rules first" };
}

async function client(sa, fetchFn = fetch) {
  const token = await accessToken(sa, fetchFn);
  return async function call(method, url, body) {
    const res = await fetchFn(url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 200) }; }
    return { status: res.status, ok: res.ok, json };
  };
}
const why = (r) => `HTTP ${r.status} ${(r.json && r.json.error && (r.json.error.status || r.json.error.message)) || ""}`.trim();
const need = (r, step) => { if (!r.ok) throw new Error(`${step}: ${why(r)}${r.status === 403 ? " (the service account behind FIREBASE_SERVICE_ACCOUNT lacks this permission in the project)" : ""}`); return r.json; };

async function waitOp(call, base, op, step) {
  for (let i = 0; i < 60 && op && !op.done; i++) { await new Promise((r) => setTimeout(r, 3000)); op = need(await call("GET", `${base}/${op.name}`), step); }
  if (op && op.error) throw new Error(`${step}: ${op.error.message || JSON.stringify(op.error)}`);
  return op;
}

async function run({ env = process.env, fetchFn = fetch, log = console.log } = {}) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw new Error("no FIREBASE_SERVICE_ACCOUNT (org secret; this repo is public so it reaches here)");
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT), P = sa.project_id, dry = env.DRY_RUN === "true";
  const apps = appsOf(JSON.parse(fs.readFileSync(path.join(DATA, "accounts.json"), "utf8")), (env.ONLY || "").trim());
  const rules = fs.readFileSync(path.join(DATA, "firestore.rules"), "utf8");
  if (!rules.includes(RULES_MARK)) throw new Error(`data/firestore.rules must carry "${RULES_MARK}"`);
  const call = await client(sa, fetchFn);
  const rows = [];
  const row = (step, state) => { rows.push([step, state]); log(`${dry && /would/.test(state) ? "PLAN" : "OK  "} ${step}: ${state}`); };
  log(`Project ${P}; apps: ${apps.map((a) => a.app).join(", ")}${dry ? " (dry run)" : ""}`);
  const blocked = [];
  // A dry run reads every step even when one is refused, so a single run names every missing permission.
  const step = async (name, fn) => { try { await fn(); } catch (e) { if (!dry) throw e; blocked.push(e.message); log(`FAIL ${name}: ${e.message}`); } };

  // 1. web config per site
  await step("web config", async () => {
  const webApps = need(await call("GET", `${API.fbm}/projects/${P}/webApps?pageSize=100`), "list web apps").apps || [];
  for (const a of apps) {
    const site = need(await call("GET", `${API.hosting}/projects/${P}/sites/${a.site}`), `Hosting site ${a.site}`);
    if (site.appId) { row(`web config ${a.site}`, `linked to web app ${site.appId}`); continue; }
    let app = webApps.find((w) => w.displayName === a.name);
    if (dry) { row(`web config ${a.site}`, app ? `would link web app ${app.appId}` : `would make web app "${a.name}" and link it`); continue; }
    if (!app) {
      const op = need(await call("POST", `${API.fbm}/projects/${P}/webApps`, { displayName: a.name }), `make web app for ${a.app}`);
      app = (await waitOp(call, API.fbm, op, `make web app for ${a.app}`)).response;
    }
    need(await call("PATCH", `${API.hosting}/projects/${P}/sites/${a.site}?updateMask=appId`, { appId: app.appId }), `link ${a.site} to its web app`);
    row(`web config ${a.site}`, `linked to web app ${app.appId}`);
  }
  });

  // 2. sign-in: email link + domains
  await step("sign-in", async () => {
  const cfgR = await call("GET", `${API.auth}/projects/${P}/config`);
  if (cfgR.status === 404 || (cfgR.json && cfgR.json.error && /CONFIGURATION_NOT_FOUND/.test(cfgR.json.error.message || ""))) throw new Error("sign-in: Firebase Authentication was never started in this project (one-time: Firebase console > Authentication > Get started, done centrally by Muse)");
  const cfg = need(cfgR, "read the sign-in setup");
  const patch = authPatch(cfg, apps);
  if (!patch) row("sign-in", "email link on; domains authorized");
  else if (dry) row("sign-in", `would set ${patch.mask}${patch.added.length ? ` (+${patch.added.join(", ")})` : ""}`);
  else { need(await call("PATCH", `${API.auth}/projects/${P}/config?updateMask=${encodeURIComponent(patch.mask)}`, patch.body), "switch on email-link sign-in"); row("sign-in", `set ${patch.mask}`); }
  });

  // 3. storage: the (default) Firestore database
  await step("storage", async () => {
  const dbR = await call("GET", `${API.fs}/projects/${P}/databases/(default)`);
  if (dbR.ok) row("storage", `Firestore (default) in ${dbR.json.locationId}`);
  else if (dbR.status !== 404) need(dbR, "read the Firestore database");
  else if (dry) row("storage", "would make Firestore (default) in nam5");
  else {
    const op = need(await call("POST", `${API.fs}/projects/${P}/databases?databaseId=(default)`, { type: "FIRESTORE_NATIVE", locationId: "nam5" }), "make the Firestore database");
    await waitOp(call, API.fs, op, "make the Firestore database");
    row("storage", "made Firestore (default) in nam5");
  }
  });

  // 4. rules
  await step("rules", async () => {
  const relR = await call("GET", `${API.rules}/projects/${P}/releases/cloud.firestore`);
  let live = "";
  if (relR.ok) live = ((need(await call("GET", `${API.rules}/${relR.json.rulesetName}`), "read the live rules").source || {}).files || []).map((f) => f.content).join("\n");
  else if (relR.status !== 404) need(relR, "read the rules release");
  if (live.trim() === rules.trim()) row("rules", "live rules = data/firestore.rules");
  else {
    const can = rulesReplaceable(live);
    if (!can.ok) throw new Error(`rules: ${can.why}`);
    if (dry) row("rules", `would release data/firestore.rules (${can.why})`);
    else {
      const rs = need(await call("POST", `${API.rules}/projects/${P}/rulesets`, { source: { files: [{ name: "firestore.rules", content: rules }] } }), "upload the rules");
      const rel = { release: { name: `projects/${P}/releases/cloud.firestore`, rulesetName: rs.name } };
      if (relR.ok) need(await call("PATCH", `${API.rules}/projects/${P}/releases/cloud.firestore`, rel), "release the rules");
      else need(await call("POST", `${API.rules}/projects/${P}/releases`, rel.release), "release the rules");
      row("rules", `released ${rs.name.split("/").pop()} (${can.why})`);
    }
  }
  });
  if (blocked.length) throw new Error(`dry run: ${blocked.length} step(s) can't go ahead: ${blocked.join(" | ")}`);

  // read-back (skipped in a dry run: nothing changed)
  if (!dry) {
    for (const a of apps) {
      const r = await fetchFn(`https://${a.site}.web.app/__/firebase/init.json`);
      const j = r.ok ? await r.json().catch(() => ({})) : {};
      if (!(j.apiKey && j.projectId === P)) throw new Error(`read-back: https://${a.site}.web.app/__/firebase/init.json does not serve this project's web config (HTTP ${r.status})`);
      row(`read-back ${a.site}`, "init.json serves the web config");
    }
    const c2 = need(await call("GET", `${API.auth}/projects/${P}/config`), "read back the sign-in setup");
    if (authPatch(c2, apps)) throw new Error("read-back: email-link sign-in or a domain is not set");
    row("read-back sign-in", "email link on; domains authorized");
    need(await call("GET", `${API.fs}/projects/${P}/databases/(default)`), "read back the Firestore database");
    const rel2 = need(await call("GET", `${API.rules}/projects/${P}/releases/cloud.firestore`), "read back the rules release");
    const src = ((need(await call("GET", `${API.rules}/${rel2.rulesetName}`), "read back the rules").source || {}).files || []).map((f) => f.content).join("\n");
    if (src.trim() !== rules.trim()) throw new Error("read-back: the live rules differ from data/firestore.rules");
    row("read-back rules", "live rules = data/firestore.rules");
  }
  return rows;
}

if (require.main === module) {
  run().then((rows) => {
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Online accounts\n\n| Step | State |\n| --- | --- |\n${rows.map(([s, t]) => `| ${s} | ${t} |`).join("\n")}\n`);
  }).catch((e) => { console.log(`::error title=Online accounts::${e.message}`); process.exit(1); });
}
module.exports = { appsOf, domainsOf, authPatch, rulesReplaceable, run, RULES_MARK };
