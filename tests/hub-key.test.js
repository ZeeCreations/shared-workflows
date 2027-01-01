"use strict";
const test = require("node:test"), assert = require("node:assert"), crypto = require("node:crypto"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const { run, hubsOf, TAG, reachOf, tooMany, account, homesOf, print } = require("../scripts/hub-key");
const { signer, verify } = require("../scripts/feed-sign");
const box = require("../scripts/sealed-box");

const seed = crypto.randomBytes(32).toString("base64"), TOKEN = "test-value-of-the-key";
const hub = () => { const k = crypto.generateKeyPairSync("x25519"); return { key: box.rawPublic(k.publicKey), pem: k.privateKey.export({ format: "pem", type: "pkcs8" }) }; };
function fakeGh() {
  const st = { rels: [{ id: 1, draft: false, tag_name: TAG }], assets: [], seq: 10 };
  return { st, all: async (u) => ({ status: 200, items: u.endsWith("/assets") ? st.assets.map(({ buf, ...a }) => a) : st.rels }),
    request: async (m, u) => {
      const id = Number(u.split("/").pop());
      if (m === "POST") { const r = { id: 2, draft: true, tag_name: TAG }; st.rels.push(r); return { status: 201, json: r }; }
      if (m === "DELETE") { st.assets = st.assets.filter((a) => a.id !== id); return { status: 204 }; }
      return { status: 200, buf: st.assets.find((a) => a.id === id).buf };
    },
    upload: async (repo, rel, name, buf) => { assert.strictEqual(rel.id, 2, "only ever on the draft"); st.assets.push({ id: ++st.seq, name, state: "uploaded", buf }); } };
}

test("the key goes out once, sealed for its hub and signed, and the log never shows it", async () => {
  const a = hub(), b = hub(), gh = fakeGh(), said = []; let t = Date.parse("2026-12-28T12:00:00Z");
  const go = (x = {}) => run({ gh, repo: "o/r", token: TOKEN, seed, hubs: [{ name: "A", key: a.key }, { name: "B", key: b.key }], now: () => new Date(t += 1000), log: (s) => said.push(s), ...x });
  assert.strictEqual(await go(), 2); assert.strictEqual(gh.st.assets.length, 2);
  const x = JSON.parse(gh.st.assets[0].buf), note = JSON.parse(x.note), raw = Buffer.from(x.box, "base64");
  assert.ok(verify(Buffer.from(x.note), x.sig, signer(seed).publicKey)); assert.strictEqual(note.to, a.key); assert.strictEqual(note.sha256, crypto.createHash("sha256").update(raw).digest("hex"));
  assert.deepStrictEqual(JSON.parse(box.unseal(raw, a.pem)), { token: TOKEN }); assert.throws(() => box.unseal(raw, b.pem), /not sealed for this server/);
  assert.ok(![said.join(), ...gh.st.assets.map((y) => String(y.buf))].some((s) => s.includes(TOKEN)));
  assert.strictEqual(await go(), 0, "the same key is not sent again"); assert.strictEqual(await go({ again: true }), 2); assert.strictEqual(gh.st.assets.length, 2, "the older boxes are gone");
  const before = gh.st.assets.map((y) => y.name); assert.strictEqual(await go({ token: "a-new-key" }), 2); assert.ok(gh.st.assets.every((y) => y.name > before[0]), "the newest name sorts last");
});

test("a box that somebody else put on the draft does not hold the key back", async () => {
  const a = hub(), gh = fakeGh(); const go = () => run({ gh, repo: "o/r", token: TOKEN, seed, hubs: [{ name: "A", key: a.key }], log: () => {} });
  await go(); const x = JSON.parse(gh.st.assets[0].buf); gh.st.assets[0].buf = Buffer.from(JSON.stringify({ ...x, sig: "AAAA" })); assert.strictEqual(await go(), 1);
});

test("without the secret it ends quietly, and the hub list holds public keys only", () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, "../scripts/hub-key.js")], { env: { PATH: process.env.PATH }, encoding: "utf8" }); assert.match(out, /not set yet/);
  assert.ok(hubsOf(require("../data/hub-keys.json")).length); assert.throws(() => hubsOf([{ name: "x", key: "abc" }]), /not a public key/); assert.throws(() => hubsOf([]), /names no hub/);
});

test("a key that opens a database closed to it is counted, and what Notion does not answer is an error", async () => {
  const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`, backend = id(9), rule = { guarded: [print(backend)], open: [print(id(1))] };
  const ds = (n, page, more = {}) => ({ object: "data_source", parent: { type: "database_id", database_id: id(n) }, database_parent: page ? { type: "page_id", page_id: page } : { type: "workspace", workspace: true }, ...more });
  const asked = []; const notion = (pages, one) => async (url, o) => { asked.push(`${o.method} ${url.slice(22)}`); if (o.method === "GET") return { status: 200, json: async () => one }; const at = JSON.parse(o.body).start_cursor ? 1 : 0; return { status: 200, json: async () => ({ results: pages[at], has_more: at + 1 < pages.length, next_cursor: "c" }) }; };
  const go = async (...x) => tooMany(await reachOf("k", notion(...x)), rule);
  assert.strictEqual(await go([[ds(1, backend), ds(2, null)], [ds(3, id(8))]]), 0, "an open one, one on no page, one elsewhere");
  assert.strictEqual(await go([[ds(1, backend)], [ds(4, backend), ds(4, backend), ds(5, backend.replace(/-/g, ""))]]), 2, "the second page counts too, each database once");
  assert.strictEqual(await go([[ds(6, null, { database_parent: undefined })]], { parent: { type: "page_id", page_id: backend } }), 1); assert.ok(asked.includes(`GET /v1/databases/${id(6)}`));
  const inBlock = [[ds(7, null, { database_parent: { type: "block_id", block_id: "b" } })]]; assert.strictEqual(await go(inBlock, { parent: { type: "page_id", page_id: backend } }), 1, "in a column of the page"); assert.strictEqual(await go(inBlock, { parent: { type: "page_id", page_id: id(8) } }), 0);
  const hidden = notion(inBlock); assert.strictEqual(tooMany(await reachOf("k", async (u, o) => (o.method === "GET" ? { status: 404 } : hidden(u, o))), rule), 1, "on a page the key can't see");
  await assert.rejects(reachOf("k", async () => ({ status: 500 })), /HTTP 500.*not sent/);
  const no = async () => ({ status: 401 }); await assert.rejects(reachOf('"ntn_abc"', no), (e) => /not written like/.test(e.message) && !e.message.includes("abc")); await assert.rejects(reachOf("ntn_abc123", no), (e) => /does not accept.*is written like/.test(e.message) && !e.message.includes("abc123")); await assert.rejects(reachOf("k", async () => ({ status: 200, json: async () => ({}) })), /not understood/); await assert.rejects(go([[{ parent: {} }]]), /not understood/);
  assert.throws(() => tooMany([], { guarded: [], open: [] }), /not complete/); const real = require("../data/hub-key-reach.json"); assert.strictEqual(tooMany([], real), 0); assert.ok([...real.guarded, ...real.open].every((x) => /^[0-9a-f]{64}$/.test(x)));
});

test("the log says which databases are missing, closed or extra, by fingerprint only", () => {
  const rule = { guarded: [print("back")], open: [print("a"), print("b")] }, p = (x) => print(x).slice(0, 12);
  const said = account([{ id: "a", page: "hidden" }, { id: "c", page: "back" }, { id: "d", page: "hidden" }, { id: "e", page: null }], rule);
  assert.deepStrictEqual(said, ["The key reaches 4 database(s): 1 of the 2 approved ones, 2 closed to it, 1 other(s).", `Approved, not reached: ${p("b")}`, `Closed: ${p("c")}, on a guarded page`, `Closed: ${p("d")}, on a page that the key can't see`, `Other: ${p("e")}`]);
  assert.strictEqual(new Set(require("../data/hub-key-reach.json").open).size, 17, "the databases that Zee approved");
  const named = { ...rule, closed: [print("z")] }; assert.strictEqual(tooMany([{ id: "z", page: null }, { id: "a", page: null }], named), 1, "closed by name, on no page"); assert.ok(account([{ id: "z", page: null }], named).includes(`Closed: ${p("z")}, on the closed list`));
});

test('it counts the pages called "Codec", not the rows of a database', async () => {
  const pg = (title, type, more) => ({ parent: { type }, properties: { Name: { type: "title", title: [{ plain_text: title }] } }, ...more });
  const pages = [[pg("Codec", "workspace"), pg("Codec", "data_source_id"), pg("Codec hub", "page_id")], [pg("codec", "page_id", { in_trash: true })]];
  const notion = async (u, o) => { const at = JSON.parse(o.body).start_cursor ? 1 : 0; return { status: 200, json: async () => ({ results: pages[at], has_more: !at, next_cursor: "x" }) }; };
  assert.strictEqual(await homesOf("k", notion), 1); await assert.rejects(homesOf("k", async () => ({ status: 500 })), /HTTP 500/);
});
