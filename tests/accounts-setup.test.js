"use strict";
// accounts-setup: switch on email-link sign-in, Firestore and its rules for the apps in data/accounts.json, against a
// stand-in for the Google APIs (no network). Fail closed, idempotent, read back, never prints a key.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { appsOf, authPatch, rulesReplaceable, run, RULES_MARK } = require("../scripts/accounts-setup");

const RULES = fs.readFileSync(path.join(__dirname, "..", "data", "firestore.rules"), "utf8");
const P = "demo-shared";
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ project_id: P, client_email: `ci@${P}.iam.gserviceaccount.com`, private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
const DEFAULT_RULES = "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /{document=**} {\n      allow read, write: if false;\n    }\n  }\n}\n";

function google({ authStarted = true, rules = DEFAULT_RULES, linked = false } = {}) {
  const st = { siteAppId: linked ? "1:web:existing" : "", webApps: [], auth: { signIn: { email: { enabled: false } }, authorizedDomains: ["localhost", `${P}.firebaseapp.com`] }, db: null, rulesets: {}, release: null, writes: [] };
  if (rules) { st.rulesets[`projects/${P}/rulesets/r0`] = rules; st.release = `projects/${P}/rulesets/r0`; }
  const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
  async function fetchFn(url, init = {}) {
    const m = init.method || "GET", body = init.body ? JSON.parse(init.body.startsWith("{") ? init.body : "{}") : null;
    if (m !== "GET") st.writes.push(`${m} ${url.replace(/\?.*/, "")}`);
    if (url === "https://oauth2.googleapis.com/token") return json(200, { access_token: "t" });
    if (url.endsWith("/__/firebase/init.json")) return st.siteAppId ? json(200, { apiKey: "public-web-key", projectId: P }) : json(404, {});
    if (url.includes(`/projects/${P}/webApps`) && m === "GET") return json(200, { apps: st.webApps });
    if (url.includes(`/projects/${P}/webApps`) && m === "POST") { const a = { appId: "1:web:new", displayName: body.displayName }; st.webApps.push(a); return json(200, { name: "operations/w1", done: true, response: a }); }
    if (url.includes("/sites/school-of-life-zeecreations")) { if (m === "PATCH") st.siteAppId = body.appId; return json(200, { name: "sites/x", appId: st.siteAppId || undefined }); }
    if (url.includes("/admin/v2/") && url.includes("/config")) {
      if (!authStarted) return json(404, { error: { message: "CONFIGURATION_NOT_FOUND" } });
      if (m === "PATCH") { if (body.signIn) st.auth.signIn = body.signIn; if (body.authorizedDomains) st.auth.authorizedDomains = body.authorizedDomains; }
      return json(200, st.auth);
    }
    if (url.includes("/databases/(default)") && m === "GET") return st.db ? json(200, st.db) : json(404, { error: { status: "NOT_FOUND" } });
    if (url.includes("/databases?databaseId=")) { st.db = { name: "(default)", locationId: body.locationId }; return json(200, { name: "operations/d1", done: true }); }
    if (url.endsWith("/releases/cloud.firestore") && m === "GET") return st.release ? json(200, { rulesetName: st.release }) : json(404, {});
    if (url.includes("/rulesets/") && m === "GET") { const k = url.split("/v1/")[1]; return json(200, { source: { files: [{ content: st.rulesets[k] }] } }); }
    if (url.endsWith("/rulesets") && m === "POST") { const k = `projects/${P}/rulesets/r${Object.keys(st.rulesets).length}`; st.rulesets[k] = body.source.files[0].content; return json(200, { name: k }); }
    if (url.includes("/releases")) { st.release = (body.release || body).rulesetName; return json(200, {}); }
    return json(404, { error: { message: `no fake for ${m} ${url}` } });
  }
  return { st, fetchFn };
}
const quiet = () => {};

test("the accounts list and the rules file are well formed", () => {
  const apps = appsOf(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "accounts.json"), "utf8")));
  assert.deepStrictEqual(apps.map((a) => [a.app, a.site, a.signIn]), [["school-of-life", "school-of-life-zeecreations", "email-link"]]);
  assert.ok(RULES.includes(RULES_MARK));
  assert.match(RULES, /match \/sol-backup\/\{uid\}\/objects\/\{id\}/);
  assert.match(RULES, /request\.auth\.uid == uid/);
  assert.doesNotMatch(RULES, /allow read, write: if true/);
  assert.throws(() => appsOf({ apps: [{ app: "x", site: "x-site-1", signIn: "password" }] }), /email-link/);
});

test("authPatch: email link on, the app's domains added, nothing when already set", () => {
  const apps = [{ site: "school-of-life-zeecreations" }];
  const p = authPatch({ signIn: { email: { enabled: true, passwordRequired: true } }, authorizedDomains: ["localhost"] }, apps);
  assert.strictEqual(p.body.signIn.email.passwordRequired, false);
  assert.deepStrictEqual(p.added, ["school-of-life-zeecreations.web.app", "school-of-life-zeecreations.firebaseapp.com"]);
  assert.ok(p.body.authorizedDomains.includes("localhost"), "existing domains are kept");
  assert.strictEqual(authPatch({ signIn: { email: { enabled: true, passwordRequired: false } }, authorizedDomains: ["school-of-life-zeecreations.web.app", "school-of-life-zeecreations.firebaseapp.com"] }, apps), null);
});

test("rules: only none, Firebase's default or our own may be replaced", () => {
  assert.ok(rulesReplaceable("").ok);
  assert.ok(rulesReplaceable(DEFAULT_RULES).ok);
  assert.ok(rulesReplaceable(DEFAULT_RULES.replace("if false", "if request.time < timestamp.date(2027, 1, 20)")).ok);
  assert.ok(rulesReplaceable(RULES).ok);
  assert.strictEqual(rulesReplaceable("rules_version = '2'; service cloud.firestore { match /databases/{d}/documents { match /gardens/{g} { allow read: if true; } } }").ok, false);
});

test("a fresh project: every step done and read back; a second run changes nothing", async () => {
  const g = google();
  const rows = await run({ env: { FIREBASE_SERVICE_ACCOUNT: SA }, fetchFn: g.fetchFn, log: quiet });
  assert.strictEqual(g.st.siteAppId, "1:web:new", "the site is linked to a new web app named after the app");
  assert.deepStrictEqual(g.st.webApps.map((w) => w.displayName), ["SchoolOfLife"]);
  assert.deepStrictEqual(g.st.auth.signIn.email, { enabled: true, passwordRequired: false });
  assert.ok(g.st.auth.authorizedDomains.includes("school-of-life-zeecreations.web.app"));
  assert.strictEqual(g.st.db.locationId, "nam5");
  assert.strictEqual(g.st.rulesets[g.st.release], RULES);
  assert.ok(rows.some(([s]) => s === "read-back rules"));
  const before = g.st.writes.length;
  await run({ env: { FIREBASE_SERVICE_ACCOUNT: SA }, fetchFn: g.fetchFn, log: quiet });
  assert.deepStrictEqual(g.st.writes.slice(before).filter((w) => !w.includes("oauth2")), [], "idempotent");
});

test("a dry run writes nothing", async () => {
  const g = google();
  const out = [];
  await run({ env: { FIREBASE_SERVICE_ACCOUNT: SA, DRY_RUN: "true" }, fetchFn: g.fetchFn, log: (l) => out.push(l) });
  assert.deepStrictEqual(g.st.writes.filter((w) => !w.includes("oauth2")), []);
  assert.ok(out.some((l) => /^PLAN rules: would release/.test(l)));
  assert.ok(!out.join("\n").includes("PRIVATE KEY") && !out.join("\n").includes("public-web-key"), "no key in the log");
});

test("fails closed: another app's rules are never replaced, and sign-in that was never started is named", async () => {
  const g = google({ rules: "rules_version = '2';\nservice cloud.firestore { match /databases/{d}/documents { match /gardens/{g} { allow read: if true; } } }" });
  await assert.rejects(run({ env: { FIREBASE_SERVICE_ACCOUNT: SA }, fetchFn: g.fetchFn, log: quiet }), /rules: the project already has Firestore rules this step did not write/);
  assert.ok(!g.st.writes.some((w) => w.includes("/rulesets") || w.includes("/releases")), "no rules written");
  const h = google({ authStarted: false });
  await assert.rejects(run({ env: { FIREBASE_SERVICE_ACCOUNT: SA }, fetchFn: h.fetchFn, log: quiet }), /never started/);
});

test("a dry run names every step it can't do, not just the first", async () => {
  const g = google({ authStarted: false, rules: "rules_version = '2';\nservice cloud.firestore { match /databases/{d}/documents { match /gardens/{g} { allow read: if true; } } }" });
  const out = [];
  await assert.rejects(run({ env: { FIREBASE_SERVICE_ACCOUNT: SA, DRY_RUN: "true" }, fetchFn: g.fetchFn, log: (l) => out.push(l) }), /2 step\(s\) can't go ahead/);
  assert.ok(out.some((l) => /^FAIL sign-in/.test(l)) && out.some((l) => /^FAIL rules/.test(l)) && out.some((l) => /storage/.test(l)), out.join("\n"));
  assert.deepStrictEqual(g.st.writes.filter((w) => !w.includes("oauth2")), []);
});
