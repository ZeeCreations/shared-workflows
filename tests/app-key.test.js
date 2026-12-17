// node --test tests/app-key.test.js — scripts/app-key.sh repairs the usual paste damage to RELEASE_APP_PRIVATE_KEY.
// Uses a throwaway key made here; needs bash + openssl (both on ubuntu-latest).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-key-"));
const script = path.join(__dirname, "..", "scripts", "app-key.sh");
const pkcs8 = path.join(dir, "k8.pem");
execFileSync("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", pkcs8]);
const pem8 = fs.readFileSync(pkcs8, "utf8");
const pem1 = execFileSync("openssl", ["rsa", "-in", pkcs8, "-traditional"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
assert.match(pem1, /BEGIN RSA PRIVATE KEY/);
const bodyOf = (pem) => pem.split("\n").filter((l) => l && !l.startsWith("-----")).join("\n");
const modulus = (pem) => { const f = path.join(dir, "m.pem"); fs.writeFileSync(f, pem); return execFileSync("openssl", ["pkey", "-in", f, "-noout", "-text"]).toString().split("publicExponent")[0]; };
const want = modulus(pem1);

function run(raw) {
  const out = path.join(dir, `out-${Math.random()}`);
  const r = spawnSync("bash", [script], { env: { ...process.env, RAW_KEY: raw, GITHUB_OUTPUT: out }, encoding: "utf8" });
  const o = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
  const m = o.match(/pem<<APPKEY_EOF\n([\s\S]*?)APPKEY_EOF/);
  return { code: r.status, ok: /ok=true/.test(o), pem: m && m[1], log: r.stdout + r.stderr };
}

const good = {
  "PKCS#1 .pem as is": pem1,
  "PKCS#8 .pem as is": pem8,
  "Windows line ends": pem1.replace(/\n/g, "\r\n"),
  "one line with literal \\n": pem1.trim().replace(/\n/g, "\\n"),
  "in quotes with spaces": `  "${pem1.trim()}"  `,
  ".pem base64-encoded again": Buffer.from(pem1).toString("base64"),
  "PKCS#1 body only, no BEGIN/END lines (Dec 17)": bodyOf(pem1),
  "PKCS#8 body only, no BEGIN/END lines": bodyOf(pem8),
  "body only, Windows line ends": bodyOf(pem1).replace(/\n/g, "\r\n") + "\r\n",
  "body only, all on one line": bodyOf(pem1).replace(/\n/g, ""),
};
for (const [name, raw] of Object.entries(good)) {
  test(`repairs: ${name}`, () => {
    const r = run(raw);
    assert.equal(r.code, 0, r.log); assert.ok(r.ok);
    assert.match(r.pem, /^-----BEGIN (RSA )?PRIVATE KEY-----\n/);
    assert.equal(modulus(r.pem), want);
  });
}
test("headerless body says so in a warning, never prints the key", () => {
  const r = run(bodyOf(pem1));
  assert.match(r.log, /missing its -----BEGIN\/END RSA PRIVATE KEY----- lines; added them/);
  const line = bodyOf(pem1).split("\n")[3];
  assert.ok(!r.log.includes(line) || r.log.includes(`::add-mask::${line}`));
  assert.ok(!r.log.replace(/::add-mask::.*\n/g, "").includes(line));
});
for (const [name, raw] of Object.entries({ "a client secret": "0123456789abcdef0123456789abcdef01234567", "a cut-off body": bodyOf(pem1).slice(0, 900), "empty": "" })) {
  test(`refuses: ${name}`, () => {
    const r = run(raw);
    assert.notEqual(r.code, 0); assert.ok(!r.ok);
  });
}
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
