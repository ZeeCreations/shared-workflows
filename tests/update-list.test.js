"use strict";
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { read, missing } = require("../scripts/update-list");

const kp = crypto.generateKeyPairSync("ed25519"), der = kp.publicKey.export({ type: "spki", format: "der" });
const raw = der.subarray(12).toString("base64"), sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sign = (b) => crypto.sign(null, b, kp.privateKey).toString("base64");
const repo = "ZeeCreations/Sample-Releases", base = `https://github.com/${repo}/releases/download/v1.2.0/`;
const A = Buffer.from("part one"), B = Buffer.from("part two!"), want = { key: raw, app: "sample", version: "1.2.0", repo, platform: "windows", arch: "x64" };
const entry = (p, b, more = {}) => ({ path: p, sha256: sha(b), size: b.length, ...more });
const list = (more = {}) => ({ app: "sample", version: "1.2.0", platform: "win-x64", base, files: [entry("Sample.exe", A), entry("Sample.exe", B), entry("a/b.txt", A)], keep: ["Uninstall Sample.exe"], ...more });
const go = (l, w = {}) => { const b = Buffer.from(JSON.stringify(l)); return read(b, { ...want, sig: sign(b), ...w }); };

test("parts with the same path are one file, and the four spellings of a system are read", () => {
  const l = go(list());
  assert.deepStrictEqual(l.files.map((f) => [f.path, f.size, f.parts.length]), [["Sample.exe", 17, 2], ["a/b.txt", 8, 1]]);
  assert.deepStrictEqual([l.version, l.platform, l.arch, l.keep], ["1.2.0", "windows", "x64", ["Uninstall Sample.exe"]]);
  for (const s of [{ platform: "win" }, { platform: "win32", arch: "x64" }, { platform: undefined, part: "windows" }]) assert.equal(go(list(s)).platform, "windows");
  assert.throws(() => go(list({ platform: "mac-arm64" })), /is for macos/);
});

test("a list inside its own signature (Avatar OS) reads the same", () => {
  const payload = JSON.stringify({ schema: 1, version: "1.2.0", platform: "win32", arch: "x64", files: [entry("KiD.17.exe", A, { url: `${base}f-${sha(A)}` })] });
  const e = Buffer.from(JSON.stringify({ schema: 2, alg: "ed25519", key_id: "x", payload, sig: sign(Buffer.from(payload)) }));
  assert.equal(read(e, { ...want, key: der.toString("base64") }).files[0].path, "KiD.17.exe");
  const bad = Buffer.from(e.toString().replace("1.2.0", "1.3.0"));
  assert.throws(() => read(bad, { ...want, key: der.toString("base64") }), /not signed/);
});

test("no signature, another key, another program, another folder: refused", () => {
  const b = Buffer.from(JSON.stringify(list()));
  assert.throws(() => read(b, want), /not signed/);
  assert.throws(() => read(b, { ...want, sig: sign(Buffer.from("x")) }), /not signed/);
  assert.throws(() => read(b, { ...want, sig: sign(b), key: undefined }), /not signed/);
  assert.throws(() => go(list({ app: "other" })), /is for other/);
  assert.throws(() => go(list({ app: undefined })), /is for undefined/);
  assert.throws(() => go(list(), { version: "1.3.0" }), /version 1\.2\.0, not 1\.3\.0/); // an old list, signed well
  assert.throws(() => go(list(), { version: undefined }), /needs the version/);
  assert.throws(() => go(list({ base: "https://example.com/v1.2.0/" })), /another download folder/);
  assert.throws(() => go(list({ files: [entry("a", A, { url: `https://github.com/evil/Sample-Releases/releases/download/v1/f-${sha(A)}` })] })), /outside its own/);
  assert.throws(() => go(list({ files: [entry("a", A, { url: `${base}f-${sha(B)}` })] })), /outside its own/);
});

test("paths and links stay inside the program, and no file is there twice", () => {
  for (const p of ["../x", "a/../x", "/x", "C:/x", "a\\x", "a//x", "./x", "x/", ""]) assert.throws(() => go(list({ files: [entry(p, A)] })), /unsafe path/, p);
  assert.throws(() => go(list({ files: [entry("a", A), entry("b", A), entry("A", B)] })), /twice/);
  assert.throws(() => go(list({ platform: "mac-arm64", files: [{ path: "a/b", link: "../../x" }] }), { platform: "macos", arch: null }), /leaves the program/);
});

test("a Mac list without links is for updates only", () => {
  const mac = { platform: "macos", arch: "arm64" };
  assert.equal(go(list({ platform: "mac-arm64" }), mac).fresh, false);
  assert.equal(go(list({ platform: "mac-arm64", files: [entry("Contents/a", A), { path: "Contents/b", link: "a" }] }), mac).fresh, true);
  assert.equal(go(list()).fresh, true);
});

test("missing: only the changed parts, each one once; empty files cost nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ul-"));
  try {
    const l = go(list({ files: [entry("Sample.exe", A), entry("Sample.exe", B), entry("n.txt", B), entry("z", Buffer.alloc(0))] }));
    assert.equal(missing(l, dir).bytes, A.length + B.length);
    fs.writeFileSync(path.join(dir, "Sample.exe"), Buffer.concat([A, Buffer.from("something")]));
    assert.deepStrictEqual(missing(l, dir).parts.map((p) => p.sha256), [sha(B)]);
    fs.writeFileSync(path.join(dir, "Sample.exe"), Buffer.concat([A, B]));
    assert.equal(missing(l, dir).bytes, 0); // n.txt is a copy of a part that is here
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
