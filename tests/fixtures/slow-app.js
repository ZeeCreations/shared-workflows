// A sample app that takes its time to be ready, and the test that waits for it.
const { spawn } = require("node:child_process"); const { waitReady } = require("../../scripts/test-machine.js"); const s = Number(process.argv[2] || 40);
const app = spawn(process.execPath, ["-e", `setTimeout(() => console.log("ready"), ${s * 1000}); setInterval(() => {}, 1000)`], { stdio: ["ignore", "pipe", "inherit"] });
let ready = false; app.stdout.on("data", (b) => { ready = ready || /ready/.test(b); });
waitReady("the sample app", () => ready, { alive: () => app.exitCode === null }).then(({ ms }) => { console.log(`PASS the sample app was ready after ${Math.round(ms / 1000)} s`); app.kill(); process.exit(0); }, (e) => { console.error(e.message); app.kill(); process.exit(1); });
