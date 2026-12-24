// test-machine — for tests that open apps or look at the screen (Zee Dec 24 2026). No packages, plain Node.
//   const { waitReady, screenWatch } = require("./test-machine");
//   await waitReady("the sample app", () => client.answers(), { alive: () => child.exitCode === null });
//   const screen = await screenWatch(() => sizeOfTheScreen()); … await screen.check();
// What the machine did wrong is thrown as MachineError. Let it end the test: its message starts with
// "MACHINE-CAUSED:", which step-guard.js reads and answers with one retry. A crash of the app is an ordinary Error.
"use strict";
class MachineError extends Error { constructor(why) { super(`MACHINE-CAUSED: ${why}`); this.name = "MachineError"; this.machine = true; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until ready() answers with something true. The ceiling is generous; a fast machine never waits for it.
 *  alive(): false as soon as the app has ended, which is the app's fault and fails at once. → { ms, value } */
async function waitReady(name, ready, { ceilingMs = 180000, everyMs = 100, usualMs = 30000, alive = () => true, log = console.log } = {}) {
  const t0 = Date.now(); let last = ""; let said = false;
  for (;;) {
    if (!(await alive())) throw new Error(`${name} ended before it was ready${last ? ` (${last})` : ""}`);
    const left = ceilingMs - (Date.now() - t0); if (left <= 0) throw new MachineError(`${name} was running but not ready after ${Math.round(ceilingMs / 1000)} s${last ? ` (${last})` : ""}`);
    let t; // an answer that never comes must not outlast the ceiling
    try { const value = await Promise.race([ready(), new Promise((_r, no) => { t = setTimeout(() => no(new Error("no answer")), Math.min(left, 10000)); })]); if (value) { const ms = Date.now() - t0; if (ms > usualMs) log(`[machine] ${name} took ${Math.round(ms / 1000)} s to be ready; usually under ${Math.round(usualMs / 1000)} s`); return { ms, value }; } } catch (e) { last = e.message; } finally { clearTimeout(t); }
    if (!said && Date.now() - t0 > usualMs) { said = true; log(`[machine] still waiting for ${name}; it is running`); }
    await sleep(Math.min(everyMs, Math.max(1, left)));
  }
}

/** Remembers the screens at the start. size() → anything JSON can hold, such as [{ width, height, scale }]. */
async function screenWatch(size, { log = console.log } = {}) {
  const say = (x) => JSON.stringify(x); const start = say(await size()); log(`[machine] screens at the start: ${start}`);
  return { start, async check() { const now = say(await size()); if (now !== start) throw new MachineError(`the screens changed during the test, from ${start} to ${now}`); },
    /** Runs a check. When it fails and the screens changed meanwhile, the machine is named instead of the program. */
    async during(fn) { try { const r = await fn(); await this.check(); return r; } catch (e) { if (!e.machine) await this.check(); throw e; } } };
}
module.exports = { MachineError, waitReady, screenWatch };
