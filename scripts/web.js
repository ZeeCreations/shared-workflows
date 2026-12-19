// Web version rails (Web Version Standard, Zee Dec 18 2026; issue #24). Shared, mostly pure helpers for the deployer
// (web-deploy.js, run by the registrar), the registration gate (gate.js), the release wait (await-registration.js),
// the public registry and the drift audit.
//
// Contract with an app's release: next to its installers the release carries
//   <App>-<version>-web.zip   the web face's files at the zip's root
//   web-manifest.json         { format: "ps-web/1", app, name, version, kind: full|companion|playground,
//                               firebase: { project, site }, url, expect: { title }, zip: { name, size, sha256 },
//                               hosting: { headers, trailingSlash, cleanUrls }, files: [{ path, size, sha256 }] }
// The deployer puts the zip on the app's own Hosting site in the shared StarNet Firebase project (never a new project),
// reads the live site back (HTTP 200, the real app title, version.json = this version), and only then writes the
// manifest field  web: { kind, url, status: "live", verified: YYYY-MM-DD, version }  and adds "web" to platforms.
"use strict";

const STARNET_PROJECT = "gen-lang-client-0776257298";
const WEB_KINDS = ["full", "companion", "playground"];
const WEB_MANIFEST = "web-manifest.json";
const SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SHA_RE = /^[0-9a-f]{64}$/;
// Pages Firebase (or a parked domain) serves when nothing real is deployed: never counted as live.
const PLACEHOLDER_RE = /Site Not Found|Welcome to Firebase Hosting|Firebase Hosting Setup Complete|This site can.t be reached/i;

/** Does this release carry a web build? Pure. */
const releaseHasWeb = (assets) => (assets || []).some((a) => a && a.name === WEB_MANIFEST);

/** Check a release's web-manifest.json against the app and version it was published for. Pure. → { ok, why } */
function checkWebManifest(wm, { id, version, project = STARNET_PROJECT }) {
  const no = (why) => ({ ok: false, why });
  if (!wm || typeof wm !== "object") return no(`${WEB_MANIFEST} is not a JSON object`);
  if (wm.format !== "ps-web/1") return no(`${WEB_MANIFEST} format ${wm.format} is not ps-web/1`);
  if (wm.app !== id) return no(`${WEB_MANIFEST} is for ${wm.app}, not ${id}`);
  if (wm.version !== version) return no(`${WEB_MANIFEST} says version ${wm.version}, the release is ${version}`);
  if (!WEB_KINDS.includes(wm.kind)) return no(`kind ${wm.kind} is not one of ${WEB_KINDS.join("/")}`);
  const site = String(wm.firebase?.site || "");
  if (wm.firebase?.project !== project) return no(`Firebase project ${wm.firebase?.project} is not the shared StarNet project ${project} (never a new project)`);
  if (!SITE_RE.test(site)) return no(`Hosting site "${site}" is not a valid site name`);
  if (wm.url !== `https://${site}.web.app` && wm.url !== `https://${site}.firebaseapp.com`) return no(`url ${wm.url} is not the site's address https://${site}.web.app`);
  if (!wm.expect?.title) return no("expect.title (the real app name in the page title) is missing");
  const z = wm.zip || {};
  if (!z.name || !/\.zip$/.test(z.name) || !Number.isInteger(z.size) || z.size <= 0 || !SHA_RE.test(String(z.sha256))) return no("zip { name, size, sha256 } is missing or malformed");
  if (!Array.isArray(wm.files) || !wm.files.some((f) => f.path === "index.html")) return no("files list has no index.html");
  for (const f of wm.files) if (!f.path || String(f.path).includes("..") || String(f.path).startsWith("/") || !SHA_RE.test(String(f.sha256))) return no(`bad file entry ${JSON.stringify(f).slice(0, 80)}`);
  return { ok: true, site, url: wm.url };
}

/** The firebase.json the deployer writes for one site. Only the app's own header rules carry over. Pure. */
function firebaseConfig(wm) {
  const h = wm.hosting || {};
  const hosting = { site: wm.firebase.site, public: "public", ignore: ["**/.*"] };
  if (Array.isArray(h.headers)) hosting.headers = h.headers.filter((x) => x && typeof x.source === "string" && Array.isArray(x.headers))
    .map((x) => ({ source: x.source, headers: x.headers.filter((k) => k && /^[A-Za-z-]{1,60}$/.test(k.key) && typeof k.value === "string" && k.value.length < 300) }));
  if (typeof h.trailingSlash === "boolean") hosting.trailingSlash = h.trailingSlash;
  if (typeof h.cleanUrls === "boolean") hosting.cleanUrls = h.cleanUrls;
  return { hosting };
}

/** Is the site live with this app at this version? get(url) → { status, text }. → { ok, words, title, liveVersion } */
async function checkLive(get, url, { title, version }) {
  const base = String(url).replace(/\/+$/, "");
  let page;
  try { page = await get(`${base}/?v=${Date.now()}`); } catch (e) { return { ok: false, words: `${base} not reachable (${e.message})` }; }
  if (page.status !== 200) return { ok: false, words: `${base} answered HTTP ${page.status}` };
  const t = (/<title>([^<]*)<\/title>/i.exec(page.text || "") || [])[1]?.trim() || "";
  if (PLACEHOLDER_RE.test(page.text || "")) return { ok: false, words: `${base} shows a hosting placeholder, not the app`, title: t };
  if (!t.includes(title)) return { ok: false, words: `${base} title is "${t}", expected the app name "${title}"`, title: t };
  if (!version) return { ok: true, words: `${base} live: "${t}"`, title: t };
  let v;
  try { v = await get(`${base}/version.json?v=${Date.now()}`); } catch (e) { return { ok: false, words: `${base}/version.json not reachable (${e.message})`, title: t }; }
  let live = "";
  try { live = String(JSON.parse(v.text).version || ""); } catch { /* not JSON */ }
  if (v.status !== 200 || live !== version) return { ok: false, words: `${base}/version.json says ${live || `HTTP ${v.status}`}, expected ${version}`, title: t, liveVersion: live };
  return { ok: true, words: `${base} live: "${t}", version ${live}`, title: t, liveVersion: live };
}

/** The manifest field once the live read-back passed. Pure. */
const webField = (wm, today) => ({ kind: wm.kind, url: wm.url, status: "live", verified: today, version: wm.version });

/** Put the web field into a manifest object (and "web" into platforms). Pure; returns a new object. */
function withWeb(manifest, field) {
  const m = { ...manifest, web: field };
  const p = Array.isArray(m.platforms) ? m.platforms.filter((x) => x !== "web") : [];
  m.platforms = [...p, "web"];
  return m;
}

/** Has the app named an exception to the web rule (Zee, in chat, recorded in the manifest)? Pure. */
function webException(m) {
  const e = m?.exception;
  if (!e) return "";
  if (typeof e === "string") return /\bweb\b/i.test(e) ? e : "";
  if (typeof e === "object") return e.web ? String(e.web === true ? "web exception" : e.web) : "";
  return "";
}

/** Must this release prove a live web version? Pure.
 *  Enforced for: every release when allApps (repo variable WEB_GATE_ALL=true, the hard rule once the rails are proven),
 *  any release that carries a web build, and any app whose manifest already lists one. Never for a named exception or
 *  a retired app. → { required, why } */
function webRequired(m, { releaseWeb = false, allApps = false } = {}) {
  if (String(m?.status || "").toLowerCase() === "retired") return { required: false, why: "retired" };
  const ex = webException(m);
  if (ex) return { required: false, why: `exception: ${ex}` };
  if (releaseWeb) return { required: true, why: "the release carries a web build" };
  if (m?.web) return { required: true, why: "the manifest lists a web version" };
  if (allApps) return { required: true, why: "every release ships a web version (WEB_GATE_ALL)" };
  return { required: false, why: "no web build in this release (enforced for all apps once WEB_GATE_ALL=true)" };
}

/** The manifest web field's own checks (gate.js). Pure. → [{ ok, label, detail }] */
function webFieldChecks(m, version) {
  const w = m?.web;
  if (!w || typeof w !== "object") return [{ ok: false, label: "manifest web field", detail: "missing (web: { kind, url, status, verified })" }];
  return [
    { ok: WEB_KINDS.includes(w.kind), label: "manifest web.kind", detail: String(w.kind) },
    { ok: /^https:\/\/[^\s/]+/.test(String(w.url || "")), label: "manifest web.url", detail: String(w.url) },
    { ok: w.status === "live", label: "manifest web.status", detail: String(w.status) },
    { ok: /^\d{4}-\d{2}-\d{2}$/.test(String(w.verified || "")), label: "manifest web.verified", detail: String(w.verified) },
    { ok: !w.version || w.version === version, label: "manifest web.version", detail: `web=${w.version} expected=${version}` },
    { ok: Array.isArray(m.platforms) && m.platforms.includes("web"), label: "manifest platforms has web", detail: JSON.stringify(m.platforms) },
  ];
}

/** Plain fetch for the live checks: follows redirects, text body, 20 s cap. */
async function httpGet(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(url, { redirect: "follow", signal: ctl.signal, headers: { "Cache-Control": "no-cache", "User-Agent": "zee-web-gate" } });
    return { status: res.status, text: await res.text() };
  } finally { clearTimeout(t); }
}

module.exports = { STARNET_PROJECT, WEB_KINDS, WEB_MANIFEST, releaseHasWeb, checkWebManifest, firebaseConfig, checkLive, webField, withWeb, webException, webRequired, webFieldChecks, httpGet };
