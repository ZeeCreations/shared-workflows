// Android apps are signed here, like the update lists (feed-sign.js), so an app repo holds no secret.
//
// stage-ready.json `sign_apk: ["<App>-<version>-android.apk"]`: the app stages the file unsigned under its public name, and
// the publisher puts the signed one in its place. Android installs an update only with the same key AND the same certificate
// as the installed app, for good. So:
//   - the key is made from the org secret UPDATE_SIGNING_KEY and the app's id (HKDF-SHA256, then a P-256 key). There is no second secret
//     to keep or lose, and each app has its own key;
//   - the certificate holds no secret. It is made once ("Provision update signing key" prints it) and kept in data/apk-certs/<app>.pem.
"use strict";
const crypto = require("crypto"); const fs = require("fs"); const os = require("os"); const path = require("path"); const { execFileSync } = require("child_process");

const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"); // how many keys P-256 has
const CERTS = path.join(__dirname, "../data/apk-certs");

/** The app's key as PEM (PKCS#8). The same seed and id always give the same key. */
function apkKey(seedB64, id) {
  const seed = Buffer.from(String(seedB64 || "").trim(), "base64");
  if (seed.length !== 32) throw new Error("UPDATE_SIGNING_KEY is not base64 of a 32-byte seed");
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(id)) throw new Error(`"${id}" is not an app id`);
  // 48 bytes, so that taking the rest of a division doesn't favor some keys.
  const wide = Buffer.from(crypto.hkdfSync("sha256", seed, Buffer.from("zeecreations/apk-signing/v1"), Buffer.from(id), 48));
  const d = Buffer.from(((BigInt(`0x${wide.toString("hex")}`) % (N - 1n)) + 1n).toString(16).padStart(64, "0"), "hex");
  const e = crypto.createECDH("prime256v1"); e.setPrivateKey(d); const pub = e.getPublicKey(), b = (x) => x.toString("base64url");
  return crypto.createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: b(d), x: b(pub.subarray(1, 33)), y: b(pub.subarray(33, 65)) } }).export({ format: "pem", type: "pkcs8" });
}
/** The certificate belongs to the key. A wrong one would lock every installed app out of updates. */
function certFits(certPem, keyPem) { return new crypto.X509Certificate(certPem).checkPrivateKey(crypto.createPrivateKey(keyPem)); }

/** apksigner of the newest build tools on this computer. */
function apksigner(home = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "") {
  const all = path.join(home, "build-tools"), num = (v) => v.split(".").map(Number), dirs = home && fs.existsSync(all) ? fs.readdirSync(all).filter((v) => /^\d+\.\d+\.\d+$/.test(v) && fs.existsSync(path.join(all, v, "lib/apksigner.jar"))) : [];
  if (!dirs.length) throw new Error("Android's build tools are not on this machine (ANDROID_HOME)");
  return path.join(all, dirs.sort((a, b) => num(b)[0] - num(a)[0] || num(b)[1] - num(a)[1] || num(b)[2] - num(a)[2])[0], "lib/apksigner.jar");
}
/** What a zip file holds: every name with its size and checksum. */
function holds(buf) {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("this is not an .apk file");
  const out = []; for (let n = buf.readUInt16LE(e + 10), at = buf.readUInt32LE(e + 16); n--;) { const len = buf.readUInt16LE(at + 28); out.push([buf.toString("utf8", at + 46, at + 46 + len), buf.readUInt32LE(at + 16), buf.readUInt32LE(at + 24)].join()); at += 46 + len + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32); }
  return out.filter((x) => !/^META-INF\/([^/]+\.(SF|EC|RSA|DSA)|MANIFEST\.MF),/.test(x)).sort().join("\n"); // without what signing itself adds
}
/** → the signed file's bytes. Each signature has other bytes, so a run that is repeated takes `before`, the one that is public
 *  already, when it holds the same files and this app's certificate. */
function signApk(buf, { id, seed, certs = CERTS, jar = apksigner(), before = null }) {
  const file = path.join(certs, `${id}.pem`);
  if (!fs.existsSync(file)) throw new Error(`there is no certificate data/apk-certs/${id}.pem. "Provision update signing key" prints one`);
  const key = apkKey(seed, id), cert = fs.readFileSync(file, "utf8"); if (!certFits(cert, key)) throw new Error(`data/apk-certs/${id}.pem is not the certificate of this app's key`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apk-")), at = (n) => path.join(dir, n), java = (...a) => execFileSync("java", ["-jar", jar, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    fs.writeFileSync(at("in.apk"), buf); fs.writeFileSync(at("key.pk8"), crypto.createPrivateKey(key).export({ format: "der", type: "pkcs8" }), { mode: 0o600 }); fs.writeFileSync(at("cert.pem"), cert);
    if (/^Verifies$/m.test((() => { try { return java("verify", "--verbose", at("in.apk")); } catch { return ""; } })())) throw new Error("the staged file is signed already; only the publisher signs");
    const want = crypto.createHash("sha256").update(new crypto.X509Certificate(cert).raw).digest("hex"), ours = (f) => java("verify", "--print-certs", f).includes(want);
    if (before && holds(before) === holds(buf)) { fs.writeFileSync(at("before.apk"), before); if (ours(at("before.apk"))) return before; }
    java("sign", "--key", at("key.pk8"), "--cert", at("cert.pem"), "--v4-signing-enabled", "false", "--out", at("out.apk"), at("in.apk"));
    if (!ours(at("out.apk"))) throw new Error("the signed file does not carry this app's certificate");
    return fs.readFileSync(at("out.apk"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
/** For "Provision update signing key": the certificate of an app that has none yet. It is public. */
function newCert(seed, id, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apk-")), f = path.join(dir, "k.pem");
  try { fs.writeFileSync(f, apkKey(seed, id), { mode: 0o600 }); return execFileSync("openssl", ["req", "-x509", "-new", "-sha256", "-key", f, "-days", "18250", "-subj", `/O=ZeeCreations/CN=${name}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
module.exports = { apkKey, certFits, apksigner, signApk, newCert };
if (require.main === module) {
  const apps = JSON.parse(fs.readFileSync(path.join(CERTS, "apps.json"), "utf8"));
  for (const [id, name] of Object.entries(apps)) { const f = path.join(CERTS, `${id}.pem`); if (!fs.existsSync(f)) console.log(`No certificate for ${id} yet. This one fits its key; it holds no secret. Put it in data/apk-certs/${id}.pem:\n${newCert(process.env.UPDATE_SIGNING_KEY, id, name)}`); else { if (!certFits(fs.readFileSync(f, "utf8"), apkKey(process.env.UPDATE_SIGNING_KEY, id))) throw new Error(`${id}: the certificate doesn't fit the key`); console.log(`${id}: its certificate fits its key`); } }
}
