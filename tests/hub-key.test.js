"use strict";
const test = require("node:test"), assert = require("node:assert"), crypto = require("node:crypto"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const { run, hubsOf, TAG } = require("../scripts/hub-key");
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
