// Prints one line and hangs, with a child process that would outlive it. With "once" it stands for the fresh machine: it passes.
if (process.argv[2] === "once") { console.log("the same step on a fresh machine"); process.exit(0); }
const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
console.log(`opening the third window, helper ${c.pid}`); setInterval(() => {}, 1000);
