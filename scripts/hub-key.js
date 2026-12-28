#!/usr/bin/env node
// hub-key — the Notion key of our own hub, on its way without anybody seeing it (Zee, Dec 28 2026).
//
// Muse sets the Actions secret CODEC_NOTION_TOKEN here, once. This seals it for every hub in data/hub-keys.json (their
// public keys), signs a short note about each box with UPDATE_SIGNING_KEY, and puts both on a draft release of the private
// repo. One of our own computers carries them to the hub (Web-AI-Hub, scripts/seed/send-key.js), which checks the signature
// and opens the box. This log is public: it says names and times, never the key or anything made from it.
//
// A key that is already on the draft is left alone. `mark` in the note tells: a keyed fingerprint of the token, useless
// without the signing key. AGAIN=true seals the same key once more, for a hub where Notion was disconnected by hand.
// Env: CODEC_NOTION_TOKEN, UPDATE_SIGNING_KEY, GH_TOKEN (contents: write on REPO), REPO, AGAIN.
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { client, sha256 } = require("./gh-api");
const { signer, verify } = require("./feed-sign");
const { seal } = require("./sealed-box");

const TAG = "wah-overseer-hub-keys", NAME_RE = /^notion-[\w.-]+\.json$/;

/** The hubs, checked. Pure. */
function hubsOf(list) {
  if (!Array.isArray(list) || !list.length) throw new Error("data/hub-keys.json names no hub");
  for (const h of list) if (!h || !h.name || Buffer.from(String(h.key), "base64").length !== 32 || Buffer.from(h.key, "base64").toString("base64") !== h.key) throw new Error(`data/hub-keys.json: the key of ${h && h.name} is not a public key`);
  return list;
}
const markOf = (seed, token, to) => crypto.createHmac("sha256", crypto.createHmac("sha256", Buffer.from(seed, "base64")).update("hub-key-mark-v1").digest()).update(`${to}\n${token}`).digest("hex");

/** One sealed and signed key: { note, sig, box }. */
function pack({ token, seed, to, issued }) {
  const box = seal(Buffer.from(JSON.stringify({ token })), [to]);
  const note = JSON.stringify({ app: "wah-overseer", kind: "hub-key", service: "notion", issued, to, sha256: sha256(box), mark: markOf(seed, token, to) });
  return { note, sig: signer(seed).sign(Buffer.from(note)), box: box.toString("base64") };
}

/** → how many hubs got a new box. */
async function run({ gh, repo, token, seed, hubs, again = false, now = () => new Date(), log = console.log }) {
  const { publicKey } = signer(seed);
  const rels = await gh.all(`/repos/${repo}/releases`); if (rels.status !== 200) throw new Error(`the releases could not be read: HTTP ${rels.status}`);
  let rel = rels.items.find((r) => r.draft && r.tag_name === TAG);
  if (!rel) {
    const r = await gh.request("POST", `/repos/${repo}/releases`, { body: { tag_name: TAG, name: "Keys on their way to our own hub", draft: true, body: "Sealed: only the hub can open them. Made by hub-key.yml in shared-workflows. Not a release; never publish it." } });
    if (r.status !== 201) throw new Error(`the draft could not be made: HTTP ${r.status}`); rel = r.json;
  }
  const list = await gh.all(`/repos/${repo}/releases/${rel.id}/assets`); if (list.status !== 200) throw new Error(`the draft could not be read: HTTP ${list.status}`);
  const there = [];
  for (const a of list.items.filter((x) => NAME_RE.test(x.name) && x.state === "uploaded")) {
    const r = await gh.request("GET", `/repos/${repo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true });
    if (r.status !== 200) throw new Error(`${a.name} could not be read: HTTP ${r.status}`);
    try { const x = JSON.parse(r.buf.toString("utf8")); if (verify(Buffer.from(x.note), x.sig, publicKey)) there.push({ a, note: JSON.parse(x.note) }); } catch { /* not ours: left alone, and the hub refuses it */ }
  }
  let made = 0;
  for (const [i, h] of hubs.entries()) {
    const mine = there.filter((x) => x.note.to === h.key).sort((x, y) => (x.note.issued < y.note.issued ? 1 : -1));
    if (!again && mine[0] && mine[0].note.mark === markOf(seed, token, h.key)) { log(`${h.name}: this key is already on its way, since ${mine[0].note.issued}.`); continue; }
    const issued = now().toISOString();
    await gh.upload(repo, rel, `notion-${issued.replace(/[-:.]/g, "")}-${i}.json`, Buffer.from(JSON.stringify(pack({ token, seed, to: h.key, issued }))), "application/json");
    for (const x of mine) await gh.request("DELETE", `/repos/${repo}/releases/assets/${x.a.id}`); // the older box, once the new one is there
    log(`${h.name}: the key is sealed for it and on its way, ${issued}.`); made++;
  }
  return made;
}

async function main() {
  const { CODEC_NOTION_TOKEN = "", UPDATE_SIGNING_KEY: seed, GH_TOKEN, REPO: repo, AGAIN } = process.env, token = CODEC_NOTION_TOKEN.trim();
  if (!token) { console.log("::notice::CODEC_NOTION_TOKEN is not set yet, so there is nothing to seal. Muse sets it here, once, by the approved route."); return; }
  if (/\s/.test(token)) throw new Error("CODEC_NOTION_TOKEN has a space or a line break in it, so it is not one key");
  if (!seed || !GH_TOKEN || !repo) throw new Error("UPDATE_SIGNING_KEY, GH_TOKEN and REPO must be set");
  await run({ gh: client(GH_TOKEN), repo, token, seed, again: AGAIN === "true", hubs: hubsOf(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "hub-keys.json"), "utf8"))) });
}
module.exports = { run, pack, hubsOf, markOf, TAG };
if (require.main === module) main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
