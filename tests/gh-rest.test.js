// node --test tests/ : a runner without gh (BackupPerfect run 51854862054). release-upload.js runs whole, against a
// small local GitHub: a draft release, assets, uploads, deletes.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http");
const { spawn } = require("node:child_process");
const SCRIPT = path.join(__dirname, "..", "scripts", "release-upload.js");

async function github({ assets = [], failFirst = "", tag = "v1.0.0" } = {}) {
  const st = { assets: assets.map((a, i) => ({ id: i + 1, ...a })), log: [], auth: new Set(), seq: 50, failed: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"), chunks = [];
    st.auth.add(req.headers.authorization);
    req.on("data", (d) => chunks.push(d)).on("end", () => {
      const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(code === 204 ? "" : JSON.stringify(body)); };
      if (req.method === "DELETE") { const id = Number(u.pathname.split("/").pop()); st.log.push(`delete ${st.assets.find((a) => a.id === id)?.name}`); st.assets = st.assets.filter((a) => a.id !== id); return send(204); }
      if (req.method === "POST") {
        const name = u.searchParams.get("name"), body = Buffer.concat(chunks);
        if (name === failFirst && !st.failed) { st.failed = true; return send(502, { message: "Bad Gateway" }); }
        if (st.assets.some((a) => a.name === name)) return send(422, { message: "Validation Failed", errors: [{ code: "already_exists" }] });
        st.log.push(`upload ${name}`); st.assets.push({ id: st.seq++, name, state: "uploaded", body: body.toString() }); return send(201, {});
      }
      if (/\/assets$/.test(u.pathname)) return send(200, st.assets.map(({ id, name, state }) => ({ id, name, state, url: `http://x/repos/Org/App/releases/assets/${id}` })));
      // The draft is on the second page.
      if (/\/releases$/.test(u.pathname)) return send(200, u.searchParams.get("page") === "1" ? Array.from({ length: 100 }, (_, i) => ({ id: i, tag_name: `old-${i}` })) : [{ id: 900, tag_name: tag, draft: true }]);
      send(404, { message: "Not Found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { st, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
function run(gh, files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rest-")), empty = path.join(d, "bin"), dir = path.join(d, "pkg");
  fs.mkdirSync(empty); fs.mkdirSync(dir);
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), body);
  const env = { ...process.env, PATH: empty, Path: empty, GH_TOKEN: "secret-token", GH_REST_API: gh.url, GH_REST_UPLOADS: gh.url, SM_UPLOAD_BACKOFF_MS: "20", SM_GH_PLACES: path.join(empty, "gh") };
  delete env.SM_GH_BIN; delete env.HTTP_PROXY; delete env.HTTPS_PROXY;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, "--tag", "v1.0.0", "--dir", dir, "--repo", "Org/App"], { env });
    let out = ""; p.stdout.on("data", (x) => { out += x; }); p.stderr.on("data", (x) => { out += x; });
    p.on("close", (code) => { gh.close(); fs.rmSync(d, { recursive: true, force: true }); resolve({ code, out }); });
  });
}

test("no gh on the runner: the files still go up, a named one is replaced, a shared one is left", async () => {
  const gh = await github({ assets: [{ name: "App.dmg", state: "uploaded" }, { name: "f-aaa", state: "uploaded" }], failFirst: "f-bbb" });
  const r = await run(gh, { "App.dmg": "new build", "f-aaa": "same", "f-bbb": "bytes", "empty.txt": "" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /no gh on this runner/);
  assert.match(r.out, /f-bbb: attempt 1 failed \(HTTP 502: Bad Gateway\); retrying/);
  assert.equal(gh.st.assets.find((a) => a.name === "App.dmg").body, "new build");
  assert.equal(gh.st.assets.find((a) => a.name === "f-bbb").body, "bytes");
  assert.deepEqual(gh.st.log.filter((l) => l.startsWith("delete")), ["delete App.dmg"]);
  assert.ok(!gh.st.log.includes("upload f-aaa"));
  assert.deepEqual([...gh.st.auth], ["Bearer secret-token"]);
  assert.ok(!r.out.includes("secret-token"));
});
test("no gh, and the draft is not there: it says so and fails", async () => {
  const gh = await github({ tag: "v0.9.0" }), r = await run(gh, { a: "1" });
  assert.equal(r.code, 1); assert.match(r.out, /release not found: v1\.0\.0 in Org\/App/); assert.deepEqual(gh.st.log, []);
});
