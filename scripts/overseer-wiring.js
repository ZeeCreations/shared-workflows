// The `overseer` object of an app-manifest.json (Zee, Dec 26 2026, "One Seed"): which programs talk to the overseer, and
// where their address and key go. Software Manager reads it from the public registry and wires only what is declared here:
//   { "v": 1,
//     "clients": [ { "id": "kid17-{machine}", "kind": "kid17", "target": "pc" | "unraid", "agent"?: "<script in the app>",
//                    "config"?: { "format": "json" | "env" | "sealed" | "join", "path": { "windows", "macos", "unraid" },
//                                 "keys"?: { "url", "client", "token" },   json and env: where each value goes (dotted path)
//                                 "key"?: { "windows", "macos" } } } ],    sealed: the public key file the app publishes
//                                 join: nothing else. The program asks the overseer for its key by itself and keeps it.
//     "server": { "target": "unraid", "part": "overseer", "feed": "update-manifest-unraid-overseer.json" } }
//   - {machine} is the computer's name in lower case. The object holds places, never an address, a key or a token.
//   - One wrong field drops the whole object from the public registry, with the reason as a warning. Nothing is guessed.
"use strict";
const KINDS = ["master-board", "board", "kid17", "controlperfect", "solnet", "claude-lane", "worker", "hotkey", "viewer"]; // overseer/daemon/bus.js, without owner
const TARGETS = ["pc", "unraid"], FORMATS = ["json", "env", "sealed", "join"], SYSTEMS = ["windows", "macos", "unraid"];
const PARTS = ["overseer", "master-board", "software-manager"]; // the three services Software Manager runs on Unraid
const ID = /^[a-z0-9]([a-z0-9._-]|\{machine\}){1,40}$/;
const FEED = /^[a-z0-9][a-z0-9.-]*\.json$/; // a signed list on the public release: update-….json, or wah-overseer-seed.json
const FILE = /^(%(APPDATA|LOCALAPPDATA)%\/|~\/|\/mnt\/)[^\\:*?"<>|\0]+$/;
const KEY = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/;
const inside = (p) => !/(^|\/)\.{1,2}(\/|$)/.test(p);

const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const extra = (o, known, at) => Object.keys(o).filter((k) => !known.includes(k)).map((k) => `${at} has an unknown field "${k}"`);

function paths(o, at) {
  if (!isObj(o) || !Object.keys(o).length) return [`${at} names no file`];
  return Object.entries(o).flatMap(([sys, p]) => [
    ...(SYSTEMS.includes(sys) ? [] : [`${at} has an unknown system "${sys}"`]),
    ...(typeof p === "string" && FILE.test(p) && inside(p) ? [] : [`${at}.${sys} is not a file in the app's own data folder`]),
  ]);
}
function config(c, at) {
  if (!isObj(c)) return [`${at} is not an object`];
  if (!FORMATS.includes(c.format)) return [`${at} has an unknown format "${c.format}"`];
  if (c.format === "join") return extra(c, ["format"], at);
  const why = [...extra(c, ["format", "path", c.format === "sealed" ? "key" : "keys"], at), ...paths(c.path, `${at}.path`)];
  if (c.format === "sealed") return [...why, ...paths(c.key, `${at}.key`)];
  if (!isObj(c.keys) || !c.keys.url || !c.keys.token) return [...why, `${at}.keys must say where url and token go`];
  return [...why, ...extra(c.keys, ["url", "client", "token"], `${at}.keys`), ...Object.entries(c.keys).filter(([, v]) => typeof v !== "string" || !KEY.test(v)).map(([k]) => `${at}.keys.${k} is not a field name`)];
}

/** Why this object can't be used, in words; [] when it is fine. Pure. */
function wiringProblems(o) {
  if (!isObj(o)) return ["overseer is not an object"];
  if (o.v !== 1) return [`overseer.v is ${JSON.stringify(o.v)}, not 1`];
  const why = extra(o, ["v", "clients", "server"], "overseer");
  if (o.clients === undefined && o.server === undefined) why.push("overseer names no client and no server part");
  if (o.clients !== undefined && !Array.isArray(o.clients)) why.push("overseer.clients is not a list");
  (Array.isArray(o.clients) ? o.clients : []).forEach((c, i) => {
    const at = `overseer.clients[${i}]`;
    if (!isObj(c)) { why.push(`${at} is not an object`); return; }
    why.push(...extra(c, ["id", "kind", "target", "agent", "config"], at));
    if (!ID.test(String(c.id))) why.push(`${at}.id is not a client id`);
    if (!KINDS.includes(c.kind)) why.push(`${at}.kind "${c.kind}" is not a client kind of the overseer`);
    if (!TARGETS.includes(c.target)) why.push(`${at}.target "${c.target}" is not pc or unraid`);
    if (c.target === "pc" && !String(c.id).includes("{machine}")) why.push(`${at}.id needs {machine}: every computer gets its own key`);
    if (c.agent !== undefined && !(typeof c.agent === "string" && /^[\w./-]+\.(js|mjs|cjs)$/.test(c.agent) && !c.agent.startsWith("/") && inside(c.agent))) why.push(`${at}.agent is not a script inside the app`);
    if (c.config !== undefined) why.push(...config(c.config, `${at}.config`));
    else if (c.target === "pc") why.push(`${at} has no config`);
  });
  if (o.server !== undefined) {
    const s = o.server;
    if (!isObj(s)) why.push("overseer.server is not an object");
    else {
      why.push(...extra(s, ["target", "part", "feed"], "overseer.server"));
      if (s.target !== "unraid") why.push(`overseer.server.target "${s.target}" is not unraid`);
      if (!PARTS.includes(s.part)) why.push(`overseer.server.part "${s.part}" is not one of ${PARTS.join(", ")}`);
      if (!FEED.test(String(s.feed))) why.push("overseer.server.feed is not the name of an update list");
    }
  }
  return why;
}
module.exports = { wiringProblems, KINDS, PARTS };
