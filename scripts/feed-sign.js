// Central update-feed signing (PeopleDex v0.1.0, Zee Dec 20 2026: "Central, in shared-workflows").
//
// Why: the brief says no per-repo secrets, and org secrets never reach private app repos on GitHub Free. So the app's
// release run stages its delta feed UNSIGNED and names it in stage-ready.json `sign: [<feed file>]`; the central
// publisher (this repo, which does get org secrets) signs it with the org secret UPDATE_SIGNING_KEY and publishes
// `<feed file>.sig` next to it, BEFORE the feed (an updater never sees a feed without its signature).
//
// What gets signed is checked first, so a key that signs anything handed to it cannot be abused through a stage:
//   - the feed parses and names this app (`app` = the registry id) and this version (`v<version>` = the public tag),
//   - its `base` is exactly this app's public download folder for this tag,
//   - every file it lists is a blob staged in this same release (`f-<sha256>`, same SHA-256), with a safe relative path.
// Signature: Ed25519 over the feed's exact bytes, base64, no newline (what the PeopleDex updater verifies against the
// public key compiled into it). The public key is printed in the publisher log every run (it is public).
// Key: UPDATE_SIGNING_KEY = base64 of a 32-byte Ed25519 seed. Make it once with `openssl rand -base64 32`.
"use strict";
const crypto = require("crypto");

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Signer from the base64 seed. → { publicKey (base64 of the 32-byte key), sign(buf) → base64 } */
function signer(seedB64) {
  const seed = Buffer.from(String(seedB64 || "").trim(), "base64");
  if (seed.length !== 32) throw new Error("UPDATE_SIGNING_KEY is not base64 of a 32-byte seed (make one with: openssl rand -base64 32)");
  const key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey(key).export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64");
  return { publicKey, sign: (buf) => crypto.sign(null, buf, key).toString("base64") };
}

/** Verify a signature made by signer() with a base64 public key. Pure. */
function verify(buf, sigB64, publicKeyB64) {
  const pub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKeyB64, "base64")]), format: "der", type: "spki" });
  return crypto.verify(null, buf, pub, Buffer.from(sigB64, "base64"));
}

const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\\:\0]+$/;

/** Check a staged feed before it is signed. Throws with the reason. Pure. → the parsed feed */
function checkFeed(buf, { id, tag, publicRepo, files }) {
  let feed;
  try { feed = JSON.parse(buf.toString("utf8")); } catch { throw new Error("feed is not JSON"); }
  if (!feed || feed.app !== id) throw new Error(`feed names app ${feed?.app}, not ${id}`);
  // Several apps in one public repo (SolTone Convert + SolTone Ringtones, Dec 22 2026) tag <app id>-v<version>. The prefix
  // must be this app's own id, so one app's stage can never get a feed signed under another app's tag.
  if (`v${feed.version}` !== tag && `${id}-v${feed.version}` !== tag) throw new Error(`feed version ${feed.version} is not this release (${tag})`);
  const base = `https://github.com/${publicRepo}/releases/download/${tag}/`;
  if (feed.base !== base) throw new Error(`feed base ${feed.base} is not ${base}`);
  if (!Array.isArray(feed.files) || !feed.files.length) throw new Error("feed lists no files");
  const staged = new Map(files.map((f) => [f.name, f]));
  for (const f of feed.files) {
    if (!f || typeof f.path !== "string" || !SAFE_PATH.test(f.path)) throw new Error(`unsafe path in feed: ${f?.path}`);
    if (f.link !== undefined) continue; // a symlink entry (macOS frameworks); the updater checks its target stays inside
    if (!/^[0-9a-f]{64}$/.test(String(f.sha256))) throw new Error(`${f.path}: no SHA-256`);
    const blob = staged.get(`f-${f.sha256}`);
    if (!blob || blob.sha256 !== f.sha256) throw new Error(`${f.path}: blob f-${f.sha256.slice(0, 12)}… is not staged in this release`);
    if (f.size !== undefined && f.size !== blob.size) throw new Error(`${f.path}: size ${f.size} does not match its blob (${blob.size})`);
  }
  return feed;
}

module.exports = { signer, verify, checkFeed };
