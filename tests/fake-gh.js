#!/usr/bin/env node
// A stand-in for gh (release view / upload / api DELETE) over a JSON "draft" file, for tests/release-upload.test.js.
const fs = require("node:fs"), path = require("node:path");
const S = process.env.FAKE_GH_STATE, L = `${S}.lock`;
// One process at a time reads and writes the state (the real gh calls run in parallel).
const lock = () => { for (;;) { try { fs.mkdirSync(L); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } } };
const unlock = () => { try { fs.rmdirSync(L); } catch { /* gone */ } };
lock(); let st = JSON.parse(fs.readFileSync(S, "utf8"));
const save = () => { fs.writeFileSync(S, JSON.stringify(st)); };
process.on("exit", unlock);
const a = process.argv.slice(2);
st.calls.push(a.filter((x) => !x.includes(path.sep)).join(" ") + (a[1] === "upload" ? ` ${path.basename(a[3])}` : "")); save();
if (a[0] === "release" && a[1] === "view") { for (const [n, x] of Object.entries(st.assets)) console.log(`${n}\t${x.state}\thttps://api/x/assets/${x.id}`); process.exit(0); }
if (a[0] === "release" && a[1] === "upload") {
  const n = path.basename(a[3]), clob = a.includes("--clobber");
  const plan = st.plan[n] || [];
  const step = plan.shift() || "ok"; save();
  if (step === "hang") { st.assets[n] = { state: "starter", id: ++st.seq }; save(); unlock(); setTimeout(() => {}, 60000); return; }
  if (step === "fail") { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
  if (st.assets[n]?.state === "uploaded" && !clob) { console.error(`HTTP 422: Validation Failed (already_exists)`); process.exit(1); }
  if (st.assets[n]?.state === "starter" && !clob) { console.error(`HTTP 422: Validation Failed (already_exists)`); process.exit(1); }
  st.uploads.push({ n, clob }); st.assets[n] = { state: "uploaded", id: ++st.seq }; save(); process.exit(0);
}
if (a[0] === "api" && a[1] === "-X" && a[2] === "DELETE") { const id = Number(a[3].split("/").pop()); for (const [n, x] of Object.entries(st.assets)) if (x.id === id) { st.deleted.push(n); delete st.assets[n]; } save(); process.exit(0); }
process.exit(3);
