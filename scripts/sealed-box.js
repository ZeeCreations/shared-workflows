'use strict';
// The same file as sdk/sealed-box.js in ZeeCreations/Web-AI-Hub (format WAHSEED1): a box that only the named keys can open.
// X25519 and HKDF give each reader its own copy of one AES-256-GCM key. Change it there first.
const crypto = require('crypto');

const SPKI = { ed25519: '302a300506032b6570032100', x25519: '302a300506032b656e032100' }; const MAGIC = Buffer.from('WAHSEED1');
const publicKey = (kind, b64) => { const raw = Buffer.from(String(b64), 'base64'); if (raw.length !== 32) throw new Error('that is not a public key'); return crypto.createPublicKey({ key: Buffer.concat([Buffer.from(SPKI[kind], 'hex'), raw]), format: 'der', type: 'spki' }); };
const rawPublic = (key) => (key.type === 'public' ? key : crypto.createPublicKey(key)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const wrapKey = (shared, eph, to) => Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([eph, to]), 'wah-seed-v1', 32));

function encrypt(key, buf) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
function decrypt(key, buf) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12), { authTagLength: 16 }); d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

/** Seal a bundle for servers, given their public keys (base64). */
function seal(tgz, servers) {
  if (!servers.length) throw new Error('no server to seal the bundle for');
  const content = crypto.randomBytes(32); const eph = crypto.generateKeyPairSync('x25519'); const ephRaw = Buffer.from(rawPublic(eph.publicKey), 'base64');
  const head = Buffer.from(JSON.stringify({ eph: ephRaw.toString('base64'), to: servers.map((s) => {
    const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicKey('x25519', s) });
    return { server: s, key: encrypt(wrapKey(shared, ephRaw, Buffer.from(s, 'base64')), content).toString('base64') };
  }) }));
  const len = Buffer.alloc(4); len.writeUInt32BE(head.length);
  return Buffer.concat([MAGIC, len, head, encrypt(content, tgz)]);
}
const isSealed = (buf) => buf.subarray(0, MAGIC.length).equals(MAGIC);
function unseal(buf, privatePem) {
  const at = MAGIC.length + 4; const n = buf.readUInt32BE(MAGIC.length); const head = JSON.parse(buf.subarray(at, at + n).toString('utf8'));
  const me = rawPublic(crypto.createPrivateKey(privatePem)); const mine = head.to.find((x) => x.server === me);
  if (!mine) throw new Error(`this bundle was not sealed for this server. Its public key is ${me}`);
  const shared = crypto.diffieHellman({ privateKey: crypto.createPrivateKey(privatePem), publicKey: publicKey('x25519', head.eph) });
  const content = decrypt(wrapKey(shared, Buffer.from(head.eph, 'base64'), Buffer.from(me, 'base64')), Buffer.from(mine.key, 'base64'));
  return decrypt(content, buf.subarray(at + n));
}

/** What a person compares: 16 characters made from a public key. */
function keyCode(b64) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const h = crypto.createHash('sha256').update('wah-seed-key-v1').update(Buffer.from(b64, 'base64')).digest(); let n = BigInt(`0x${h.subarray(0, 10).toString('hex')}`); let out = '';
  for (let i = 0; i < 16; i++) { out = abc[Number(n & 31n)] + out; n >>= 5n; }
  return out.match(/.{4}/g).join('-');
}

module.exports = { publicKey, rawPublic, seal, unseal, isSealed, keyCode };
