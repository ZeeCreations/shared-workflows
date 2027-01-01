#!/usr/bin/env node
// Await registration (central registrar, Zee Dec 13 2026). An app's release run calls this instead of register.yml +
// check-registration.yml: it holds no Vault or Notion token. It waits until the PUBLIC registry (no sign-in) shows this
// app at this version with this release, which happens only after the central registrar registered it AND read it back
// (manifest, registry, Projects row, Apps row). Fails the release run when that does not happen in time.
// Env: APP_SLUG (required), VERSION (default: ./package.json version, else git HEAD:package.json;
//      with VERSION_FROM_COMMIT the committed package.json from GitHub, no checkout), TIMEOUT_MIN (default 40), EVERY_S (default 60),
//      PUBLIC_REGISTRY (default the shared-workflows registry branch file), GITHUB_TOKEN (the caller's own read token).
// A release can get its second platform later (Windows first, then the Mac). The version alone then says "registered"
// while the Mac link is still the old one, so every installer in the public release now must be linked too.
const fs = require("fs"), os = require("os");
const { unlinked, installersOf, compareVersions } = require("./registrar.js");
const URL_DEFAULT = "https://raw.githubusercontent.com/ZeeCreations/shared-workflows/registry/public-registry.json";

/** Is this app registered at this version in the public registry? Pure. → { ok, words } */
/** What the baked record (schema 1.1+) lacks, or "" when it is complete. Pure. */
function recordGap(doc, a) {
  if (!doc?.genres) return ""; // a schema 1.0 file has no baked records yet
  const all = [...(doc.genres.game || []), ...(doc.genres.app || [])];
  if (!a.genre) return "no genre in its baked registry record (set genre in its app-manifest.json)";
  if (!all.includes(a.genre)) return `genre "${a.genre}" is not on the closed genre list`;
  const miss = ["name", "kind", "version"].filter((k) => !a[k]);
  if (a.public && !(a.downloads && Object.keys(a.downloads).length) && !a.web_url) miss.push("downloads or web_url");
  return miss.length ? `its baked registry record lacks ${miss.join(", ")}` : "";
}

function registeredIn(doc, id, version) {
  const a = (doc?.apps || []).find((x) => x.id === id);
  if (!a) return { ok: false, words: `${id} is not in the public registry yet` };
  if (!a.public) return { ok: false, words: `${id} is listed but its builds are not public (no public_repo in its manifest)` };
  // Registry redesign (issue #55): the baked record must be complete, with a genre on the closed list, or the
  // registration is not done (missing or off-list genre fails like a missing manifest).
  const gap = recordGap(doc, a);
  if (gap) return { ok: false, words: `${id}: ${gap}` };
  const mv = String(a.manifest?.version || ""), tag = String(a.release?.tag_name || "");
  const reg = a.manifest?.registered;
  const sp = String(a.manifest?.release?.tag_prefix || "");
  if (sp && sp !== "v") {
    // Source-versioned (Kami Garden): manifest.version runs ahead of its builds; the registration record counts.
    if (String(reg?.version || "") !== version) return { ok: false, words: `registered ${reg?.version || "nothing"}, waiting for ${version}` };
    if (tag !== `${sp}${version}` || reg.tag !== tag) return { ok: false, words: `registered ${version} but the newest public release is ${tag || "none"}` };
    return { ok: true, words: `${id} ${tag}: registered and read back (public registry generated ${doc.generated_at})` };
  }
  if (mv !== version) return { ok: false, words: `manifest says ${mv || "nothing"}, waiting for ${version}` };
  // Vault-versioned apps tag v<version>, or <name>-v<version> (song-sense-v1.0.1: registrar.js tagVersionPrefixed).
  const okTag = tag === `v${version}` || (tag.endsWith(`-v${version}`) && /^[A-Za-z0-9][A-Za-z0-9_.]*(?:-[A-Za-z0-9_.]+)*-v$/.test(tag.slice(0, -version.length)));
  if (!okTag) return { ok: false, words: `manifest is ${version} but the newest public release is ${tag || "none"}` };
  return { ok: true, words: `${id} ${tag}: registered and read back (public registry generated ${doc.generated_at})` };
}

/** A run that adds one platform to a version (platform input: "windows" or "macos") is not done because the other one is
 *  registered: its own installer must be in the release the registry names. Pure. → the reason to wait, or "" */
function platformGap(doc, id, version, platform) {
  if (!platform) return "";
  const a = (doc?.apps || []).find((x) => x.id === id);
  return installersOf(a?.release?.assets, version, { zips: true }).some((i) => i.platform === platform) ? "" : `${id} ${version} is registered, but its ${platform === "macos" ? "Mac" : "Windows"} build has not joined the release yet`;
}
/** A newer version of this app that is registered and public, or "". The publisher never adds files to an older one, so
 *  a late platform build of it has nothing to wait for. Pure. */
function newerOut(doc, id, version) {
  const a = (doc?.apps || []).find((x) => x.id === id), tag = String(a?.release?.tag_name || ""), sp = String(a?.manifest?.release?.tag_prefix || "");
  const v = tag.replace(/^.*?v(?=\d)/, ""); if (!v || (sp && !tag.startsWith(sp))) return "";
  return compareVersions(v, version) > 0 && registeredIn(doc, id, v).ok ? v : "";
}

/** The platform a run releases, read from its workflow file (build-mac.yml, build-windows.yml), or "". Pure. */
function platformOfWorkflow(ref) {
  const f = String(ref || "").split("@")[0].split("/").pop() || "";
  const mac = /(^|[^a-z])(mac|macos|darwin)([^a-z]|$)/i.test(f), win = /(^|[^a-z])(win|windows)([^a-z]|$)/i.test(f);
  return mac === win ? "" : mac ? "macos" : "windows";
}
/** The tag this version has when `newer` is the registered one: same name in front, other number. Pure. */
function tagOf(doc, id, version, newer) {
  const tag = String((doc?.apps || []).find((x) => x.id === id)?.release?.tag_name || "");
  return newer && tag.endsWith(newer) ? tag.slice(0, -newer.length) + version : "";
}
/** Windows can register the next version while this version's Mac build still waits (KiD.17 0.8.10, Dec 27 2026): the
 *  registry then never names this version again. The run is done when this version's own release holds the installer of
 *  the platform it releases, and the registry's download for that platform is that file or one of a newer version.
 *  platform "": every platform the registry links must pass. release: this version's own. Pure. → the reason to wait, or "" */
function olderGap(doc, id, version, newer, release, platform) {
  const a = (doc?.apps || []).find((x) => x.id === id), tag = tagOf(doc, id, version, newer), front = tag.slice(0, -version.length);
  if (!tag || release?.tag_name !== tag || release.draft) return `${id} ${newer} is registered, but the release of ${version} could not be read`;
  const need = platform ? [platform] : ["windows", "macos"].filter((p) => a.downloads?.[p]);
  if (!need.length) return `${id} ${newer} is registered, but the registry links no installer`;
  const own = installersOf(release.assets, version, { zips: true }).filter((i) => i.asset_name.includes("{version}"));
  for (const p of need) {
    const file = own.find((i) => i.platform === p)?.asset_name.split("{version}").join(version), link = String(a.downloads?.[p] || "");
    if (!file) return `${id} ${newer} is registered, but the release of ${version} has no ${p} installer yet`;
    const [linkTag = "", linkFile = ""] = (link.split(`https://github.com/${a.release.repo}/releases/download/`)[1] || "").split("/").map(decodeURIComponent);
    const v = linkTag.startsWith(front) ? linkTag.slice(front.length) : "";
    const c = /^\d+\.\d+\.\d+/.test(v) ? compareVersions(v, version) : -1;
    if (c < 0 || (c === 0 && linkFile !== file)) return `${id} ${newer} is registered, but its ${p} download is still ${linkTag || "not there"}, waiting for ${version}`;
  }
  return "";
}

/** Installers the public release holds now that the registry does not link yet. release: GitHub's own answer. Pure. → names */
function notLinked(doc, id, version, release) {
  const a = (doc?.apps || []).find((x) => x.id === id), m = a?.manifest || {};
  return unlinked(m, release, version, installersOf(release.assets, version, { zips: true, library: m.kind === "library" }));
}
/** GitHub's newest word on the release the registry names, or null when it can't be read (then the version decides). */
async function liveRelease(doc, id, token, fetchFn = fetch) {
  const r = (doc?.apps || []).find((x) => x.id === id)?.release; if (!r?.repo) return null;
  try {
    const res = await fetchFn(`https://api.github.com/repos/${r.repo}/releases/tags/${encodeURIComponent(r.tag_name)}`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "zee-await", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    if (res.ok) return await res.json();
    console.log(`::warning title=Await registration::the files of ${r.repo} ${r.tag_name} could not be read (HTTP ${res.status}); only the version is checked`);
  } catch (err) { console.log(`::warning title=Await registration::the files of ${r.repo} could not be read (${err.message}); only the version is checked`); }
  return null;
}

/** The caller's package.json version. A self-hosted runner can leave the caller's workspace as a sparse checkout
 * without package.json (PatchPerfect run 50748534888, Weather/Level/World releases: "ENOENT ... package.json"), so
 * fall back to the committed file, which git can always read. */
function callerVersion(read = (f) => fs.readFileSync(f, "utf8"), gitShow = (spec) => require("child_process").execFileSync("git", ["show", spec], { encoding: "utf8" })) {
  let text;
  try { text = read("package.json"); } catch { text = gitShow("HEAD:package.json"); }
  const v = String(JSON.parse(text).version || "").trim();
  if (!v) throw new Error("the caller's package.json has no version: pass the version input");
  return v;
}

/** The same version without a checkout: package.json at the run's own commit, asked from GitHub. */
async function commitVersion(env = process.env, fetchFn = fetch, wait = 5000) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/contents/package.json?ref=${env.GITHUB_SHA}`;
  for (let n = 1, why; ; n++) {
    try {
      const res = await fetchFn(url, { headers: { Accept: "application/vnd.github.raw+json", "User-Agent": "zee-await", Authorization: `Bearer ${env.GITHUB_TOKEN}` } });
      if (res.ok) { const text = await res.text(); return callerVersion(() => text); }
      why = `HTTP ${res.status}`;
    } catch (err) { why = err.message; }
    if (n === 4 || why === "HTTP 404") throw new Error(`the caller's package.json could not be read (${why}): pass the version input`);
    await new Promise((ok) => setTimeout(ok, wait * n));
  }
}

/** This computer's own Tailscale addresses. ifaces: os.networkInterfaces(). Pure. */
function tailnetOf(ifaces) {
  return Object.values(ifaces || {}).flat().filter((i) => i && !i.internal && (i.family === "IPv4" || i.family === 4)).map((i) => i.address)
    .filter((ip) => { const [a, b] = ip.split(".").map(Number); return a === 100 && b >= 64 && b <= 127; });
}
/** Zee, Jan 1 2027: new versions by push. The list has this release now, so the Software Manager on this computer is told
 *  to look, and passes it on to Zee's other computers (Software-Manager host/new-versions.mjs). It says only how new the
 *  list is. Nobody there, or an older one that doesn't know this: the others find it at their next usual read, and the
 *  release is fine either way. → what happened, in words */
async function tellComputers(at, { ips = tailnetOf(os.networkInterfaces()), port = 47821, fetchFn = fetch } = {}) {
  if (!ips.length) return "no Tailscale on this computer";
  let words = "";
  for (const ip of ips) {
    try {
      const r = await fetchFn(`http://${ip}:${port}/news/v1/list`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ v: 1, at, pass: true }), signal: AbortSignal.timeout(5000) });
      if (r.ok) return "told"; words = `Software Manager here answered ${r.status}`;
    } catch { words = "Software Manager is not open on this computer, or not reachable"; }
  }
  return words;
}

/** Waits for the registration. → the time of the list that has it, or "" */
async function waitFor() {
  const id = (process.env.APP_SLUG || "").trim();
  if (!id) throw new Error("APP_SLUG is required");
  let version = (process.env.VERSION || "").trim();
  if (!version) version = process.env.VERSION_FROM_COMMIT ? await commitVersion() : callerVersion();
  const url = process.env.PUBLIC_REGISTRY || URL_DEFAULT;
  const platform = (process.env.PLATFORM || "").trim().toLowerCase();
  if (platform && !["windows", "macos"].includes(platform)) throw new Error(`PLATFORM must be windows or macos, not ${platform}`);
  const until = Date.now() + Number(process.env.TIMEOUT_MIN || 40) * 60000, every = Number(process.env.EVERY_S || 60) * 1000;
  for (let n = 1; ; n++) {
    let r, at = "";
    try {
      const res = await fetch(`${url}?t=${Date.now()}`, { headers: { "Cache-Control": "no-cache" } });
      const doc = res.ok ? await res.json() : null; at = String(doc?.generated_at || "");
      r = doc ? registeredIn(doc, id, version) : { ok: false, words: `public registry answered ${res.status}` };
      const newer = doc ? newerOut(doc, id, version) : "";
      if (newer && !platform) {
        const own = await liveRelease({ apps: [{ id, release: { repo: doc.apps.find((x) => x.id === id).release.repo, tag_name: tagOf(doc, id, version, newer) } }] }, id, process.env.GITHUB_TOKEN);
        const wait = olderGap(doc, id, version, newer, own, platformOfWorkflow(process.env.GITHUB_WORKFLOW_REF));
        r = { ok: !wait, words: wait || `${id} ${version}: registered and read back; ${newer} is out already on another platform` };
        if (r.ok) { console.log(r.words); return at; }
      }
      if (newer && platform) { console.log(`::warning title=Await registration::${id} ${newer} is out already, so the ${platform} build of ${version} is not published. The ${newer} build takes its place.`); return ""; }
      const gap = r.ok ? platformGap(doc, id, version, platform) : "";
      if (gap) r = { ok: false, words: gap };
      if (r.ok) {
        const live = await liveRelease(doc, id, process.env.GITHUB_TOKEN), late = live ? notLinked(doc, id, version, live) : [];
        if (late.length) r = { ok: false, words: `${id} ${version} is registered, but not yet with ${late.join(", ")}` };
      }
    } catch (err) { r = { ok: false, words: `public registry not reachable (${err.message})` }; }
    console.log(`[${new Date().toISOString()}] check ${n}: ${r.words}`);
    if (r.ok) return at;
    if (Date.now() + every > until) {
      console.log(`::error::${id} v${version} was not registered within ${process.env.TIMEOUT_MIN || 40} minutes. The Registrar is push-based: it runs when the release is pushed to it (notify-registrar.yml, acknowledgement https://github.com/ZeeCreations/shared-workflows/tree/registry/acks/${id}) and once a day as the safety net (05:41 Phoenix). See the "Registrar failed" issue and the "Registrar + public registry" runs in ZeeCreations/shared-workflows.`);
      process.exit(1);
    }
    await new Promise((ok) => setTimeout(ok, every));
  }
}
async function main() {
  const at = await waitFor();
  if (at && process.env.TELL_COMPUTERS !== "0") console.log(`Zee's computers: ${await tellComputers(at).catch((e) => e.message)}`);
}
module.exports = { tailnetOf, tellComputers, registeredIn, platformGap, newerOut, platformOfWorkflow, tagOf, olderGap, notLinked, liveRelease, recordGap, callerVersion, commitVersion, main };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
