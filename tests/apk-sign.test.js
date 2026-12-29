"use strict";
const { test } = require("node:test"); const assert = require("node:assert/strict"); const fs = require("fs"); const os = require("os"); const path = require("path"); const crypto = require("crypto");
const { apkKey, certFits, newCert, signApk, apksigner } = require("../scripts/apk-sign"); const { readyFor } = require("../scripts/hand-over.js"); const { signFeeds } = require("../scripts/publisher.js");
const seed = Buffer.alloc(32, 5).toString("base64"), other = Buffer.alloc(32, 6).toString("base64"), sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("the same seed and app always give the same key, and nothing else does", () => {
  const k = apkKey(seed, "sample-app"); assert.equal(apkKey(seed, "sample-app"), k); assert.notEqual(apkKey(seed, "sample-two"), k); assert.notEqual(apkKey(other, "sample-app"), k);
  assert.equal(crypto.createHash("sha256").update(crypto.createPublicKey(k).export({ format: "der", type: "spki" })).digest("hex"), "5deecbe0fbea9a932fa442a82bd889996b426b07e2bf30808c41d5663729b629", "installed apps depend on this never changing");
  assert.throws(() => apkKey("short", "sample-app"), /32-byte/); assert.throws(() => apkKey(seed, "../x"), /not an app id/);
});
test("a certificate fits only its own app's key", () => {
  const c = newCert(seed, "sample-app", "Sample App"); assert.ok(certFits(c, apkKey(seed, "sample-app"))); assert.ok(!certFits(c, apkKey(seed, "sample-two"))); assert.match(new crypto.X509Certificate(c).subject, /CN=Sample App/);
});
test("the certificates here are named in apps.json", () => {
  const dir = path.join(__dirname, "../data/apk-certs"), apps = JSON.parse(fs.readFileSync(path.join(dir, "apps.json"), "utf8")); for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".pem"))) assert.ok(apps[f.slice(0, -4)], f);
});
const files = (apk) => [{ name: "Sample-1.0.0-win-x64.exe", size: 1, sha256: "a".repeat(64) }, { name: "Sample-1.0.0-android.apk", size: apk.length, sha256: sha(apk) }];
test("the signed file takes the place of the staged one", async () => {
  const apk = Buffer.from("unsigned"), ready = { files: files(apk), sign_apk: ["Sample-1.0.0-android.apk"] }, { plan, made } = await signFeeds({ id: "sample-app", tag: "v1.0.0", ready, stagedBuf: async () => apk, log() {}, apk: (b, before) => before ??  Buffer.concat([b, Buffer.from(" signed")]) });
  const f = plan.files[1]; assert.equal(made.get(f.name).toString(), "unsigned signed"); assert.deepEqual([f.size, f.sha256], [15, sha(Buffer.from("unsigned signed"))]); assert.equal(plan.files.length, 2); assert.equal(ready.files[1].sha256, sha(apk), "the stage itself stays as it was");
  await assert.rejects(signFeeds({ id: "sample-app", tag: "v1.0.0", ready: { ...ready, sign_apk: ["x.apk"] }, stagedBuf: async () => apk, log() {} }), /not a staged/);
});
test("hand-over passes it on, and only for a file that is there", () => {
  const assets = files(Buffer.from("x")).map((f) => ({ name: f.name, size: f.size, state: "uploaded", digest: `sha256:${f.sha256}` })), o = { platform: "windows", version: "1.0.0", tag: "v1.0.0-windows", publicTag: "v1.0.0", assets, feeds: new Map() };
  assert.deepEqual(readyFor({ ...o, signApk: ["Sample-1.0.0-android.apk"] }).sign_apk, ["Sample-1.0.0-android.apk"]); assert.equal(readyFor(o).sign_apk, undefined); assert.throws(() => readyFor({ ...o, signApk: ["No.apk"] }), /not among/);
});
const real = process.env.TEST_APK; let jar; try { jar = apksigner(); } catch { /* not on this machine */ }
test("a real app is signed, Android's own tool accepts it", { skip: !(real && jar) && "needs TEST_APK and ANDROID_HOME" }, () => {
  const certs = fs.mkdtempSync(path.join(os.tmpdir(), "certs-")); fs.writeFileSync(path.join(certs, "sample-app.pem"), newCert(seed, "sample-app", "Sample App")); const o = { id: "sample-app", seed, certs, jar }, one = signApk(fs.readFileSync(real), o);
  assert.ok(one.equals(signApk(fs.readFileSync(real), { ...o, before: one })), "a second try keeps what is public"); assert.throws(() => signApk(one, o), /signed already/); assert.throws(() => signApk(fs.readFileSync(real), { ...o, seed: other }), /not the certificate/); assert.throws(() => signApk(fs.readFileSync(real), { ...o, id: "sample-two" }), /no certificate/);
});
