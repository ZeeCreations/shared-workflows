#!/usr/bin/env node
// The one way to read the App Library catalog (registry redesign, issue #55, Zee lock Dec 22 2026, "100x rule").
//
//   - ONE plain-file fetch of public-registry.json. No per-app manifest reads, no GitHub API, no sign-in.
//   - Conditional: the reader sends the ETag it got last time (If-None-Match). An unchanged catalog answers
//     "304 Not Modified" with no body. A host without ETags still gets caught by the content fingerprint
//     (fingerprint.sha256): same fingerprint means "no change".
//   - Mirrors, in order: when a source fails (network, HTTP error, timeout, broken file, unknown schema), the next is
//     tried. The result names the source that served it and every source that failed, with the reason.
//   - Schema: a file whose MAJOR version is not 1 is refused plainly (never misread). New fields are additive.
//
// Node 18+ and Electron (global fetch). Pure apart from the injected fetch; nothing is written.
// CLI: node scripts/registry-reader.js [--etag <etag>] [--source <url> ...]  → one JSON line about the read.

const SOURCES = [
  "https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/public-registry.json",
  "https://cdn.jsdelivr.net/gh/ZeeCreations/shared-workflows@registry/public-registry.json",
];
const SUPPORTED_MAJOR = 1;

/** "zee-public-registry/1" → 1, anything else → null. Pure. */
function schemaMajor(doc) {
  const m = /^zee-public-registry\/(\d+)(?:\.\d+)*$/.exec(String(doc?.schema || ""));
  return m ? Number(m[1]) : null;
}
/** Why this document cannot be used, or "". Pure. */
function refuse(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.apps)) return "not a registry file (no apps list)";
  const major = schemaMajor(doc);
  if (major === null) return `unknown schema "${String(doc.schema || "none").slice(0, 60)}"`;
  if (major !== SUPPORTED_MAJOR) return `schema major version ${major} is newer than this reader understands (${SUPPORTED_MAJOR}); update the reader`;
  if (!doc.apps.length) return "the registry lists no apps";
  return "";
}

/**
 * Read the catalog. → { changed, doc, fingerprint, etag, source, status, bytes, requests, tried: [{ source, error }] }
 * last: what the previous read returned ({ doc, fingerprint, etag, source }), or null on the first read.
 * Throws only when every source failed (the error lists each source and why).
 */
async function readCatalog({ sources = SOURCES, last = null, fetch: f = globalThis.fetch, timeoutMs = 20000, headers = {} } = {}) {
  const tried = [];
  let requests = 0;
  for (const source of sources) {
    const h = { Accept: "application/json", "User-Agent": "zee-registry-reader", ...headers };
    // The ETag belongs to the host that issued it: only sent back to the same source.
    if (last?.etag && last?.source === source && last?.doc) h["If-None-Match"] = last.etag;
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    try {
      requests++;
      const res = await f(source, { headers: h, signal: ctl?.signal });
      if (res.status === 304 && last?.doc) {
        return { changed: false, doc: last.doc, fingerprint: last.fingerprint || last.doc.fingerprint?.sha256 || null, etag: last.etag, source, status: 304, bytes: 0, requests, tried };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      let doc;
      try { doc = JSON.parse(text); } catch { throw new Error("the file is not valid JSON"); }
      const why = refuse(doc);
      if (why) throw new Error(why);
      const fingerprint = doc.fingerprint?.sha256 || null;
      const etag = res.headers?.get?.("etag") || null;
      const changed = !(last?.doc && fingerprint && last.fingerprint === fingerprint);
      return { changed, doc, fingerprint, etag, source, status: res.status, bytes: Buffer.byteLength(text), requests, tried };
    } catch (err) {
      tried.push({ source, error: err.name === "AbortError" ? `no answer within ${timeoutMs / 1000} s` : err.message });
    } finally { if (timer) clearTimeout(timer); }
  }
  const e = new Error(`the catalog could not be read from any source: ${tried.map((t) => `${t.source} (${t.error})`).join("; ")}`);
  e.tried = tried;
  throw e;
}

/** Every app's genre from one read: { rows: [{ id, name, genre, ok, problem }], missing, offList }. Pure. */
function genreSweep(doc) {
  const all = [...(doc.genres?.game || []), ...(doc.genres?.app || [])];
  const rows = doc.apps.map((a) => {
    const g = a.genre ?? a.manifest?.genre ?? null;
    const ok = !!g && all.includes(g);
    return { id: a.id, name: a.name || a.manifest?.name || a.id, genre: g, ok, problem: ok ? "" : g ? "off-list" : "missing" };
  });
  return { rows, missing: rows.filter((r) => r.problem === "missing"), offList: rows.filter((r) => r.problem === "off-list") };
}

module.exports = { readCatalog, genreSweep, schemaMajor, refuse, SOURCES, SUPPORTED_MAJOR };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const sources = [], last = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--source") sources.push(argv[++i]);
    else if (argv[i] === "--etag") last.etag = argv[++i];
  }
  readCatalog({ sources: sources.length ? sources : SOURCES }).then((r) => {
    console.log(JSON.stringify({ source: r.source, status: r.status, bytes: r.bytes, requests: r.requests, apps: r.doc.count, schema: r.doc.schema, schema_version: r.doc.schema_version || "1.0.0", fingerprint: r.fingerprint, etag: r.etag, generated_at: r.doc.generated_at, tried: r.tried }));
  }).catch((err) => { console.error(err.message); process.exit(1); });
}
