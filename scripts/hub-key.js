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
//
// First it asks Notion what the key can reach. A key that opens a database it must not (data/hub-key-reach.json) is not
// sent, and neither is one that Notion does not answer for: private data stays off the hub (Zee, Dec 28 2026).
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

/** Every database this key can reach: { id, page } with the page it stands on. */
async function reachOf(token, fetchImpl = fetch) {
  const ask = async (method, url, body, may = 200) => {
    const r = await fetchImpl(`https://api.notion.com${url}`, { method, headers: { authorization: `Bearer ${token}`, "notion-version": "2026-03-11", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000), redirect: "error" });
    if (r.status === 401) throw new Error(`Notion does not accept CODEC_NOTION_TOKEN, so it is not sent. ${/^(ntn_|secret_)[A-Za-z0-9]+$/.test(token) ? "It is written like a Notion key, so it is an old one, a deleted one or not copied to the end." : "It is not written like a Notion key (ntn_...), so something else was pasted, or something around it."} Muse copies the connection's secret from Notion again and sets it here.`);
    if (r.status !== 200 && r.status !== may) throw new Error(`Notion did not say what the key can reach (HTTP ${r.status}), so it is not sent`);
    return r.status === 200 ? r.json() : null;
  };
  const out = new Map(); let cursor;
  for (let n = 0; ; n++) {
    if (n >= 200) throw new Error("the key can reach more than the check can read, so it is not sent");
    const p = await ask("POST", "/v1/search", { filter: { property: "object", value: "data_source" }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    if (!Array.isArray(p.results)) throw new Error("Notion's answer about the key was not understood, so it is not sent");
    for (const d of p.results) {
      const id = d.parent && d.parent.database_id; if (!id) throw new Error("Notion's answer about the key was not understood, so it is not sent");
      if (out.has(id)) continue;
      let on = d.database_parent || (await ask("GET", `/v1/databases/${id}`)).parent;
      for (let up = 0; on && on.type === "block_id" && up < 20; up++) { const b = await ask("GET", `/v1/blocks/${on.block_id}`, null, 404); on = b ? b.parent : { type: "hidden" }; } // in a column or a toggle of a page
      if (!on || !on.type || on.type === "block_id") throw new Error("Notion's answer about the key was not understood, so it is not sent");
      out.set(id, on.type === "hidden" ? "hidden" : on.page_id || null);
    }
    if (!p.has_more) break; cursor = p.next_cursor;
  }
  return [...out].map(([id, page]) => ({ id, page }));
}
/** How many pages called "Codec" the key sees, outside databases: the hub makes new databases there and needs exactly one. */
async function homesOf(token, fetchImpl = fetch) {
  let n = 0, cursor;
  for (let i = 0; i < 20; i++) {
    const r = await fetchImpl("https://api.notion.com/v1/search", { method: "POST", headers: { authorization: `Bearer ${token}`, "notion-version": "2026-03-11", "content-type": "application/json" }, body: JSON.stringify({ query: "Codec", filter: { property: "object", value: "page" }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }), signal: AbortSignal.timeout(30000), redirect: "error" });
    if (r.status !== 200) throw new Error(`Notion did not say whether the key sees the page "Codec" (HTTP ${r.status})`);
    const p = await r.json();
    for (const x of p.results || []) { const t = Object.values(x.properties || {}).find((y) => y.type === "title"); if (!x.in_trash && !/data_source|database/.test((x.parent || {}).type || "") && t && (t.title || []).map((y) => y.plain_text).join("").trim().toLowerCase() === "codec") n++; }
    if (!p.has_more) break; cursor = p.next_cursor;
  }
  return n;
}
const print = (id) => sha256(Buffer.from(String(id).replace(/-/g, "").toLowerCase()));
/** Those it must not reach. Pure. */
const closedOf = (reach, rule) => {
  if (!rule || !Array.isArray(rule.guarded) || !rule.guarded.length || !Array.isArray(rule.open)) throw new Error("data/hub-key-reach.json is not complete");
  // On a page that the key can't see: nobody can tell which page, so it counts as closed.
  return reach.filter((d) => (rule.closed || []).includes(print(d.id)) || d.page && (d.page === "hidden" || rule.guarded.includes(print(d.page))) && !rule.open.includes(print(d.id)));
};
const tooMany = (reach, rule) => closedOf(reach, rule).length;
/** What the key reaches, next to what Zee approved, in words for a public log: numbers and the start of fingerprints. Pure. */
function account(reach, rule) {
  const short = (p) => p.slice(0, 12), seen = reach.map((d) => print(d.id)), closed = closedOf(reach, rule), missing = rule.open.filter((p) => !seen.includes(p));
  const others = reach.filter((d) => !closed.includes(d) && !rule.open.includes(print(d.id)));
  return [`The key reaches ${reach.length} database(s): ${rule.open.length - missing.length} of the ${rule.open.length} approved ones, ${closed.length} closed to it, ${others.length} other(s).`,
    ...(missing.length ? [`Approved, not reached: ${missing.map(short).join(", ")}`] : []),
    ...closed.map((d) => `Closed: ${short(print(d.id))}, on ${(rule.closed || []).includes(print(d.id)) ? "the closed list" : d.page === "hidden" ? "a page that the key can't see" : "a guarded page"}`),
    ...others.map((d) => `Other: ${short(print(d.id))}`)];
}

async function main() {
  const { CODEC_NOTION_TOKEN = "", UPDATE_SIGNING_KEY: seed, GH_TOKEN, REPO: repo, AGAIN } = process.env, token = CODEC_NOTION_TOKEN.trim();
  if (!token) { console.log("::notice::CODEC_NOTION_TOKEN is not set yet, so there is nothing to seal. Muse sets it here, once, by the approved route."); return; }
  if (/\s/.test(token)) throw new Error("CODEC_NOTION_TOKEN has a space or a line break in it, so it is not one key");
  if (!seed || !GH_TOKEN || !repo) throw new Error("UPDATE_SIGNING_KEY, GH_TOKEN and REPO must be set");
  const reach = await reachOf(token), rule = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "hub-key-reach.json"), "utf8")), closed = tooMany(reach, rule);
  for (const line of account(reach, rule)) console.log(line);
  const homes = await homesOf(token).catch((e) => e.message); // only said: it does not stop the key
  console.log(typeof homes === "string" ? homes : homes === 1 ? 'The key sees the page "Codec".' : `The key sees ${homes || "no"} page(s) called "Codec", and the hub needs exactly one to make databases in.`);
  if (closed) throw new Error(`the key can reach ${closed} database(s) that are closed to it, so it is not sent. Muse takes them off the Notion connection (the list is in Muse's note); then this goes by itself.`);
  await run({ gh: client(GH_TOKEN), repo, token, seed, again: AGAIN === "true", hubs: hubsOf(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "hub-keys.json"), "utf8"))) });
}
module.exports = { reachOf, homesOf, tooMany, account, print, run, pack, hubsOf, markOf, TAG };
if (require.main === module) main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
