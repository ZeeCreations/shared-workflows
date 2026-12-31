// The one library is a release gate (Zee, Dec 31 2026, ZeeCreations/CharacterPerfect#6, step H): a program that keeps its
// things in the one library says so in its manifest, and a new version that doesn't is not registered.
//   "one_library": { "format": "shared-library/1", "access": "read-write" | "read", "since": "<the first version that does>" }
//   "one_library": { "access": "none", "why": "it keeps nothing another program could use" }
// Must say it now: CharacterPerfect, Kami Garden and every one of its editors. The other programs join as each one learns the
// library: name them in MUST then. Until that, saying nothing is a note, not a fail, or every one of them would stop releasing.
const FORMAT = "shared-library/1";
const MUST = [/^characterperfect$/, /^kami-garden(-.+)?$/];

const parts = (v) => String(v || "").split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
/** a >= b, by numbers. Pure. */
function atLeast(a, b) { const x = parts(a), y = parts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const p = x[i] || 0, q = y[i] || 0; if (p !== q) return p > q; } return true; }
const must = (id) => MUST.some((r) => r.test(String(id)));

/** Does this version keep to the one library? → { ok, said, why }. Pure. `said` is false when the manifest says nothing. */
function libraryGate(m = {}, version = "") {
  const l = m.one_library, bad = (why, said = true) => ({ ok: false, said, why });
  if (!l || typeof l !== "object" || Array.isArray(l)) return must(m.id) ? bad(`its manifest doesn't say how it works with the one library (one_library)`, false) : { ok: true, said: false, why: "doesn't say yet how it works with the one library" };
  if (l.access === "none") return must(m.id) ? bad("it has to work with the one library, and its manifest says it doesn't") : String(l.why || "").trim() ? { ok: true, said: true, why: `keeps nothing in the one library: ${l.why}` } : bad('one_library says "none" without a reason (why)');
  if (l.format !== FORMAT) return bad(`one_library.format is "${l.format || ""}", the one library is ${FORMAT}`);
  if (!["read-write", "read"].includes(l.access)) return bad(`one_library.access is "${l.access || ""}": read-write, read or none`);
  if (!/^\d+\.\d+/.test(String(l.since || ""))) return bad("one_library.since doesn't name the first version that works with it");
  if (version && !atLeast(version, l.since)) return bad(`version ${version} is from before it works with the one library (since ${l.since})`);
  return { ok: true, said: true, why: `${l.access} since ${l.since}` };
}
module.exports = { libraryGate, atLeast, must, FORMAT };
