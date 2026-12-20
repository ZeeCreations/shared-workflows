// Central web deploy to Firebase Hosting (PeopleDex v0.1.0, Zee Dec 20 2026: "Central, in shared-workflows").
//
// The web-version standard: "merge to main starts desktop release + web deploy + registration, no manual step", on the
// shared Firebase StarNet project, one Hosting site per app, no new projects, no token in any app repo. So an app's
// release run stages its built web face as a zip and names it in stage-ready.json `web: { zip, headers }`; the
// publisher deploys it here, with the org secret FIREBASE_SERVICE_ACCOUNT, BEFORE it publishes the release, and fails
// the publish when the live site does not read back byte for byte.
//
// Where it goes comes from the app's Vault manifest, never from the stage: `web.firebase_site` (the Hosting site id,
// made in the project when missing) and `web.firebase_project`, which must be the service account's own project.
// Rollback: Firebase keeps every earlier version (console → Hosting → release history → Roll back).
// Firebase Hosting REST v1beta1: versions.create → populateFiles (gzip SHA-256) → upload → FINALIZED → releases.create.
"use strict";
const crypto = require("crypto");
const zlib = require("zlib");

const API = "https://firebasehosting.googleapis.com/v1beta1";
const SITE_RE = /^[a-z0-9][a-z0-9-]{4,61}[a-z0-9]$/;

/** Read a zip (stored or deflate; PowerShell Compress-Archive writes "\" separators). Pure. → [{ path, data }] */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("web zip: no end-of-central-directory record");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("web zip: bad central directory");
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8").replace(/\\/g, "/");
    p += 46 + nlen + xlen + clen;
    if (name.endsWith("/")) continue;
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`web zip: unsafe path ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error(`web zip: ${name} uses compression method ${method}`);
    if (data.length !== usize) throw new Error(`web zip: ${name} is ${data.length} bytes, the zip says ${usize}`);
    out.push({ path: name, data });
  }
  if (!out.some((f) => f.path === "index.html")) throw new Error("web zip: no index.html at the top");
  return out;
}

/** firebase.json `hosting.headers` → the REST config's headers. Pure. */
function hostingConfig(headers) {
  const out = [];
  for (const h of headers || []) {
    if (!h || typeof h.source !== "string" || !Array.isArray(h.headers)) continue;
    const m = {};
    for (const kv of h.headers) if (kv && typeof kv.key === "string" && typeof kv.value === "string") m[kv.key] = kv.value;
    out.push({ glob: h.source, headers: m });
  }
  return out.length ? { headers: out } : {};
}

/** Where to deploy, from the Vault manifest only. Pure. → { site, project, url } or throws */
function target(manifest, sa) {
  const w = manifest?.web || {};
  const site = String(w.firebase_site || ""), project = String(w.firebase_project || "");
  if (!SITE_RE.test(site)) throw new Error(`manifest web.firebase_site "${site}" is not a Hosting site id`);
  if (!project) throw new Error("manifest web.firebase_project is missing");
  if (sa && sa.project_id !== project) throw new Error(`FIREBASE_SERVICE_ACCOUNT belongs to ${sa.project_id}, the manifest says ${project}`);
  return { site, project, url: `https://${site}.web.app/` };
}

const b64url = (b) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** OAuth access token for a service account (JWT bearer grant). */
async function accessToken(sa, fetchFn, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.hosting https://www.googleapis.com/auth/cloud-platform", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 }));
  const sig = b64url(crypto.sign("RSA-SHA256", Buffer.from(`${head}.${claims}`), sa.private_key));
  const res = await fetchFn("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${head}.${claims}.${sig}` });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Google sign-in for the service account failed (HTTP ${res.status}: ${j.error || ""} ${j.error_description || ""})`);
  return j.access_token;
}

/** Deploy files to a Hosting site and read every file back from the live URL. → { version, files, uploaded, url } */
async function deploy({ sa, site, project, url, files, config, message, fetchFn = fetch, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 12 }) {
  const token = await accessToken(sa, fetchFn);
  const call = async (method, u, body, extra = {}) => {
    const res = await fetchFn(u, { method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && !Buffer.isBuffer(body) ? { "Content-Type": "application/json" } : {}), ...extra }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  // One Hosting site per app in the shared project: make it on the first deploy.
  let s = await call("GET", `${API}/projects/${project}/sites/${site}`);
  if (s.status === 404) {
    s = await call("POST", `${API}/projects/${project}/sites?siteId=${encodeURIComponent(site)}`, {});
    if (s.status !== 200) throw new Error(`could not make Hosting site ${site} in ${project} (HTTP ${s.status}): ${s.text.slice(0, 200)}`);
    log(`made Hosting site ${site} in ${project}`);
  } else if (s.status !== 200) throw new Error(`could not read Hosting site ${site} (HTTP ${s.status}): ${s.text.slice(0, 200)}`);
  const v = await call("POST", `${API}/sites/${site}/versions`, { config });
  if (v.status !== 200 || !v.json?.name) throw new Error(`could not make a Hosting version (HTTP ${v.status}): ${v.text.slice(0, 200)}`);
  const name = v.json.name;
  const gz = new Map(); const map = {};
  for (const f of files) { const z = zlib.gzipSync(f.data, { level: 9 }); const h = crypto.createHash("sha256").update(z).digest("hex"); gz.set(h, z); map[`/${f.path}`] = h; }
  const pop = await call("POST", `${API}/${name}:populateFiles`, { files: map });
  if (pop.status !== 200) throw new Error(`populateFiles failed (HTTP ${pop.status}): ${pop.text.slice(0, 200)}`);
  const need = pop.json.uploadRequiredHashes || [];
  for (const h of need) {
    const up = await call("POST", `${pop.json.uploadUrl}/${h}`, gz.get(h), { "Content-Type": "application/octet-stream" });
    if (up.status !== 200) throw new Error(`upload of ${h.slice(0, 12)}… failed (HTTP ${up.status})`);
  }
  const fin = await call("PATCH", `${API}/${name}?update_mask=status`, { status: "FINALIZED" });
  if (fin.status !== 200) throw new Error(`could not finalize ${name} (HTTP ${fin.status}): ${fin.text.slice(0, 200)}`);
  const rel = await call("POST", `${API}/sites/${site}/releases?versionName=${encodeURIComponent(name)}`, { message });
  if (rel.status !== 200) throw new Error(`could not release ${name} (HTTP ${rel.status}): ${rel.text.slice(0, 200)}`);
  log(`web deploy: ${site} ${name.split("/").pop()} released, ${files.length} files (${need.length} uploaded, the rest already on Hosting)`);
  // Read back: every file, live, no sign-in, byte for byte (the CDN can take a moment).
  const bad = await readBack({ url, files, fetchFn, sleep, tries });
  if (bad.length) throw new Error(`web read-back failed for ${bad.length} file(s) at ${url}: ${bad.slice(0, 5).join("; ")}`);
  log(`web read-back: all ${files.length} files at ${url} match the release zip (SHA-256)`);
  return { version: name, files: files.length, uploaded: need.length, url };
}

/** Live files that do not match (empty = all match). */
async function readBack({ url, files, fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 12 }) {
  let bad = [];
  for (let t = 1; t <= tries; t++) {
    bad = [];
    for (const f of files) {
      let ok = false, st = 0;
      try { const r = await fetchFn(`${url}${f.path}?pdx=${Date.now()}`, { headers: { "Cache-Control": "no-cache" } }); st = r.status; ok = r.ok && Buffer.from(await r.arrayBuffer()).equals(f.data); } catch {}
      if (!ok) bad.push(`${f.path} (HTTP ${st})`);
    }
    if (!bad.length || t === tries) break;
    await sleep(5000 * t);
  }
  return bad;
}

module.exports = { readZip, hostingConfig, target, deploy, readBack, accessToken };
