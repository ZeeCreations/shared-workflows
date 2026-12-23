// Registry redesign (issue #55) acceptance tests: one request, no-change reply, mirror fallback, 9,000-app scale,
// schema refusal, and the registration gate on genre. Real HTTP on 127.0.0.1 (no network).
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const crypto = require("crypto");
const { readCatalog, genreSweep, refuse } = require("../scripts/registry-reader.js");
const { build, fingerprintOf, fpFile } = require("../scripts/public-registry.js");
const { registeredIn } = require("../scripts/await-registration.js");

const GENRES = require("../data/genres.json");

/** A static file host like raw.githubusercontent.com: strong ETag, 304 on If-None-Match. Counts every request. */
function host(getBody, { status = 200 } = {}) {
  const log = [];
  const srv = http.createServer((req, res) => {
    const body = getBody();
    const etag = `"${crypto.createHash("sha1").update(body).digest("hex")}"`;
    log.push({ url: req.url, inm: req.headers["if-none-match"] || null });
    if (status !== 200) { res.writeHead(status); return res.end("down"); }
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
    // Like raw.githubusercontent.com: gzip on the wire when the reader accepts it (fetch always does).
    const gz = /gzip/.test(req.headers["accept-encoding"] || "") ? require("zlib").gzipSync(body) : null;
    log[log.length - 1].wire = gz ? gz.length : Buffer.byteLength(body);
    res.writeHead(200, { "Content-Type": "application/json", ETag: etag, ...(gz ? { "Content-Encoding": "gzip", "Content-Length": gz.length } : { "Content-Length": Buffer.byteLength(body) }) });
    res.end(gz || body);
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${srv.address().port}/public-registry.json`, log, close: () => srv.close() })));
}

/** fetch wrapper that counts the bytes on the wire (headers + body) the way a network log would. */
function meteredFetch() {
  const m = { requests: 0, bodyBytes: 0 };
  const f = async (url, opts) => { m.requests++; const r = await fetch(url, opts); const t = r.status === 304 ? "" : await r.clone().text(); m.bodyBytes += Buffer.byteLength(t); return r; };
  return { f, m };
}

// heavy: the real file's density (Dec 22 2026: 90 apps, 305,679 bytes compact = ~3.4 KB an app; releases carry many
// assets with digests). The scale proof uses this so its size is honest, not a best case.
async function registryOf(n, { badGenre = null, heavy = false } = {}) {
  const genres = GENRES.app;
  const registry = { protocol: "app-library/1.0", apps: Array.from({ length: n }, (_, i) => ({ id: `app-${i}`, manifest_path: `programs/app-${i}/app-manifest.json`, vault_path: `programs/app-${i}/` })) };
  const { doc } = await build({
    registry, genres: GENRES,
    readManifest: (p) => { const i = Number(/app-(\d+)/.exec(p)[1]); return { id: `app-${i}`, name: `App ${i}`, kind: "electron", version: "1.0.0", description: heavy ? `Synthetic app number ${i} for the 9,000-app scale fixture. `.repeat(4) : `Synthetic app number ${i} for the 9,000-app scale fixture.`, ...(heavy ? { install: { method: "installer", files: ["App.exe", "resources/"] }, launch: { command: "App.exe" }, update: { feed: "latest.yml", method: "delta" }, tags: ["electron", "synthetic", "scale"] } : {}), genre: i === badGenre ? "Design tools" : genres[i % genres.length], platforms: ["windows", "macos"], status: "Current", public_repo: `ZeeCreations/App${i}-Releases` }; },
    releases: async (repo) => [{ tag_name: "v1.0.0", published_at: "2026-12-22T00:00:00Z", assets: [...(heavy ? Array.from({ length: 6 }, (_, k) => ({ name: `App-1.0.0-part${k}.zip`, size: 1e6 + k, digest: `sha256:${crypto.createHash("sha256").update(repo + k).digest("hex")}`, browser_download_url: `https://github.com/${repo}/releases/download/v1.0.0/App-1.0.0-part${k}.zip` })) : []),{ name: "App-1.0.0-Setup.exe", size: 90e6, browser_download_url: `https://github.com/${repo}/releases/download/v1.0.0/App-1.0.0-Setup.exe` }, { name: "App-1.0.0-arm64.dmg", size: 95e6, browser_download_url: `https://github.com/${repo}/releases/download/v1.0.0/App-1.0.0-arm64.dmg` }] }],
  });
  return doc;
}

test("baked record: every field a reader needs, fingerprint stable, tiny fingerprint file", async () => {
  const doc = await registryOf(3);
  const a = doc.apps[0];
  for (const k of ["id", "name", "description", "genre", "kind", "version", "platforms", "downloads", "status", "manifest_path", "vault_path"]) assert.ok(a[k] !== undefined, k);
  assert.match(a.downloads.windows, /Setup\.exe$/); assert.match(a.downloads.macos, /arm64\.dmg$/);
  assert.strictEqual(doc.schema, "zee-public-registry/1"); assert.strictEqual(doc.schema_version, "1.1.0");
  assert.strictEqual(doc.fingerprint.sha256, fingerprintOf(doc));
  assert.ok(Buffer.byteLength(JSON.stringify(fpFile(doc))) < 400);
  assert.deepStrictEqual(doc.genre_gaps, []);
});

test("proof 1+2: the whole catalog, genres included, in exactly ONE request; sweep finds zero missing / off-list", async () => {
  const doc = await registryOf(90), body = JSON.stringify(doc);
  const h = await host(() => body);
  try {
    const { f, m } = meteredFetch();
    const r = await readCatalog({ sources: [h.url], fetch: f });
    assert.strictEqual(m.requests, 1); assert.strictEqual(h.log.length, 1); assert.strictEqual(r.requests, 1);
    assert.strictEqual(r.doc.apps.length, 90);
    const s = genreSweep(r.doc);
    assert.strictEqual(s.rows.length, 90); assert.strictEqual(s.missing.length, 0); assert.strictEqual(s.offList.length, 0);
    console.log(`proof 1/2: ${r.doc.apps.length} apps, ${m.requests} request, ${r.bytes} bytes`);
  } finally { h.close(); }
});

test("proof 3: second read with the last ETag → 304, zero body bytes; changed file → full read", async () => {
  let body = JSON.stringify(await registryOf(90));
  const h = await host(() => body);
  try {
    const first = await readCatalog({ sources: [h.url] });
    const { f, m } = meteredFetch();
    const second = await readCatalog({ sources: [h.url], last: first, fetch: f });
    assert.strictEqual(second.status, 304); assert.strictEqual(second.changed, false); assert.strictEqual(m.bodyBytes, 0); assert.strictEqual(m.requests, 1);
    assert.strictEqual(h.log[1].inm, first.etag);
    assert.strictEqual(second.doc, first.doc);
    console.log(`proof 3: first read ${first.bytes} bytes, no-change read ${m.bodyBytes} body bytes (HTTP 304)`);
    body = JSON.stringify(await registryOf(91));
    const third = await readCatalog({ sources: [h.url], last: second });
    assert.strictEqual(third.status, 200); assert.strictEqual(third.changed, true); assert.strictEqual(third.doc.count, 91);
  } finally { h.close(); }
});

test("proof 4: primary blocked → served by the mirror, and it says so", async () => {
  const body = JSON.stringify(await registryOf(5));
  const down = await host(() => body, { status: 503 }), mirror = await host(() => body);
  try {
    const r = await readCatalog({ sources: [down.url, mirror.url] });
    assert.strictEqual(r.source, mirror.url);
    assert.deepStrictEqual(r.tried, [{ source: down.url, error: "HTTP 503" }]);
    // Unreachable host (connection refused) also falls through.
    const r2 = await readCatalog({ sources: ["http://127.0.0.1:1/public-registry.json", mirror.url] });
    assert.strictEqual(r2.source, mirror.url); assert.strictEqual(r2.tried.length, 1);
    console.log(`proof 4: served by mirror after ${r.tried[0].source} failed (${r.tried[0].error})`);
    await assert.rejects(readCatalog({ sources: [down.url] }), /could not be read from any source: .*HTTP 503/);
  } finally { down.close(); mirror.close(); }
});

test("proof 5: 9,000-app registry at real density in one fetch within budget (file under 40 MB, wire under 8 MB, under 5 s)", async () => {
  const t0 = Date.now();
  const doc = await registryOf(9000, { heavy: true });
  const body = JSON.stringify(doc);
  const h = await host(() => body);
  try {
    const { f, m } = meteredFetch();
    const t1 = Date.now();
    const r = await readCatalog({ sources: [h.url], fetch: f });
    const ms = Date.now() - t1;
    assert.strictEqual(m.requests, 1); assert.strictEqual(r.doc.apps.length, 9000);
    assert.ok(r.bytes > 2.5e7, `fixture too light: ${r.bytes} bytes`);
    assert.ok(r.bytes < 40e6, `${r.bytes} bytes`); assert.ok(h.log[0].wire < 8e6, `${h.log[0].wire} wire bytes`); assert.ok(ms < 5000, `${ms} ms`);
    const s = genreSweep(r.doc); assert.strictEqual(s.missing.length + s.offList.length, 0);
    console.log(`proof 5: 9,000 apps, ${m.requests} request, ${(r.bytes / 1e6).toFixed(2)} MB file, ${(h.log[0].wire / 1e6).toFixed(2)} MB on the wire (gzip), read+parse ${ms} ms (build ${t1 - t0} ms)`);
  } finally { h.close(); }
});

test("schema: unknown major refused plainly, next source used; additive fields fine", async () => {
  const good = await registryOf(2);
  assert.match(refuse({ ...good, schema: "zee-public-registry/2" }), /major version 2 is newer/);
  assert.strictEqual(refuse({ ...good, extra_field: 1 }), "");
  const v2 = await host(() => JSON.stringify({ ...good, schema: "zee-public-registry/2" })), v1 = await host(() => JSON.stringify(good));
  try {
    const r = await readCatalog({ sources: [v2.url, v1.url] });
    assert.strictEqual(r.source, v1.url); assert.match(r.tried[0].error, /major version 2/);
  } finally { v2.close(); v1.close(); }
});

test("proof 6: registration gate fails on missing / off-list genre, passes with the complete baked record", async () => {
  const ok = await registryOf(3);
  assert.strictEqual(registeredIn(ok, "app-1", "1.0.0").ok, true);
  const off = await registryOf(3, { badGenre: 1 });
  const r1 = registeredIn(off, "app-1", "1.0.0");
  assert.strictEqual(r1.ok, false); assert.match(r1.words, /genre "Design tools" is not on the closed genre list/);
  assert.deepStrictEqual(off.genre_gaps, [{ id: "app-1", problem: 'genre "Design tools" is not on the closed list' }]);
  const none = JSON.parse(JSON.stringify(ok)); delete none.apps[2].genre;
  assert.match(registeredIn(none, "app-2", "1.0.0").words, /no genre in its baked registry record/);
  const noLinks = JSON.parse(JSON.stringify(ok)); noLinks.apps[0].downloads = {};
  assert.match(registeredIn(noLinks, "app-0", "1.0.0").words, /lacks downloads or web_url/);
});

test("private apps: card fields only (no description, install or repo)", async () => {
  const { doc } = await build({ registry: [{ id: "p", manifest_path: "p.json", vault_path: "programs/p/" }], genres: GENRES, readManifest: () => ({ name: "P", kind: "electron", version: "2.0.0", genre: "Finance", description: "secret plans", private_repo: "Z/P", platforms: ["windows"], status: "Current" }), releases: async () => null });
  const a = doc.apps[0];
  assert.strictEqual(a.public, false); assert.strictEqual(a.name, "P"); assert.strictEqual(a.genre, "Finance"); assert.strictEqual(a.genre_ok, true);
  assert.strictEqual(a.description, undefined); assert.strictEqual(a.private_repo, undefined); assert.strictEqual(a.downloads, undefined);
});
