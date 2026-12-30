#!/usr/bin/env node
// Central publisher (GitHub App brief, Zee Dec 13 2026). Runs in the registrar job, BEFORE the registrar.
//
// Why: app repos are private and ZeeCreations is on GitHub Free, so org secrets never reach them; until now each
// app held a personal access token for its public -Releases repo, and one busy account's 5,000-calls-an-hour limit
// stopped every release (Batcave v0.5.0, Dec 13). Now:
//   1. An app's release run uploads its files to a DRAFT release in its OWN repo with the run's own token
//      (contents: write), then uploads stage-ready.json last: { tag, files: [{ name, size, sha256 }], last: [names],
//      latest, body }. No secret in the app repo.
//   2. This script, with a GitHub App installation token (minted per run, own rate limit), finds every such staged
//      draft (apps in AI-Vault programs/software-registry.json whose manifest names private_repo + public_repo),
//      copies each file to a draft of the same tag in the public repo (a file already there with the same SHA-256 is
//      kept: delta), files named in "last" go last (an update feed is never there before its files), checks every
//      SHA-256 on both sides, publishes the release, then downloads every public link fresh with no sign-in
//      (size + SHA-256). Then it removes the staged draft (the public release is the copy of record).
//   3. The registrar (next step) registers the new public release as before.
// Exit 1 when any app failed (the workflow's "Registrar failed" alert then opens). Report: PUBLISH_REPORT
// (default publisher-report.json) { at, staged, published: [...], failed: [...], rate }.
// Env: APP_TOKEN (installation token; GITHUB_TOKEN as fallback for a dry look), VAULT_DIR, ONLY, DRY_RUN.
//
// Apps built inside AI-Vault (the Kami Garden editors, Dec 14 2026): their manifests name stage_repo
// arpeggi5150/AI-Vault (not private_repo, which Software Manager reads as the app's own repo). Many apps stage in
// that ONE repo, so the draft's tag is "<app id>-v<version>" and stage-ready.json carries { app, public_tag }: a
// draft is only ever published for the app it names, under public_tag (the plain v<version> the registrar wants).
// Stage repos outside ZeeCreations are read with VAULT_APP_TOKEN (the App, only AI-Vault).
// Public repos still on arpeggi5150 (Dec 27 2026: they move once each app's updater knows the new address) are written
// with PERSONAL_APP_TOKEN, the same App installed there. A missing token fails that app only.
"use strict";
const fs = require("fs");
const path = require("path");
const { client, sha256 } = require("./gh-api");
const { signer: makeSigner, checkFeed, earlierTags } = require("./feed-sign");
const { signApk } = require("./apk-sign");
const webDeploy = require("./web-deploy");
const { newestPublicRelease } = require("./public-registry");
const { downloadKey } = require("./manifest-downloads");
const { provenSource, canAsk } = require("./proven-source");

const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const READY = "stage-ready.json";

/** public_tag without the app's own "<app id>-" in front. Utility Suite's updater only reads utility-suite-v<version>, and
 *  that tag is its private release in the repo where it stages, so the stage has another one. Pure. */
const plainTag = ({ app, public_tag }) => (app && String(public_tag).startsWith(`${app}-v`) ? String(public_tag).slice(app.length + 1) : String(public_tag));

/** Check a stage-ready.json against the staged draft's assets. Pure. → { ok, why, files } */
function checkStage(ready, rel, assets) {
  // The draft's own tag again (Homebrew Search Catalog, run 51771781101) says the same as no public_tag.
  if (ready && ready.public_tag !== undefined && ready.public_tag !== ready.tag && !/^v\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(plainTag(ready))) return { ok: false, why: `${READY} public_tag ${ready.public_tag} is not v<major>.<minor>.<patch>, or that after "<app id>-"` };
  // A test version (v0.3.6-test.165, Command Center) goes out as a pre-release, a full one never does.
  const test = /-[a-z]+\.\d+$/.test(String(ready?.public_tag || ready?.tag));
  if (ready && !ready.sign_only && (ready.prerelease ? !test : test && ready.public_tag !== undefined)) return { ok: false, why: `${READY} prerelease is ${!!ready.prerelease}, but the public tag is ${ready.public_tag || ready.tag}` };
  if (!ready || ready.tag !== rel.tag_name) return { ok: false, why: `${READY} names tag ${ready?.tag}, the draft is ${rel.tag_name}` };
  if (!Array.isArray(ready.files) || !ready.files.length) return { ok: false, why: `${READY} lists no files` };
  for (const f of ready.files) {
    const a = assets.find((x) => x.name === f.name);
    if (!a) return { ok: false, why: `${f.name} is listed but not staged` };
    if (a.state !== "uploaded" || a.size !== f.size || a.digest !== `sha256:${f.sha256}`) return { ok: false, why: `${f.name}: staged file does not match ${READY} (${a.state}, ${a.size} bytes, ${a.digest})` };
  }
  const extra = assets.filter((a) => a.name !== READY && !ready.files.some((f) => f.name === a.name));
  if (extra.length) return { ok: false, why: `staged but not listed: ${extra.slice(0, 5).map((a) => a.name).join(", ")}` };
  return { ok: true, files: ready.files };
}

/** What to do on the public draft. Pure. → { copy: [file], keep: [name], remove: [asset] } with "last" files at the end. */
function planCopy(ready, publicAssets) {
  const last = new Set(ready.last || []);
  const order = ready.files.filter((f) => !last.has(f.name)).concat(ready.files.filter((f) => last.has(f.name)));
  const copy = [], keep = [];
  for (const f of order) {
    const a = publicAssets.find((x) => x.name === f.name);
    if (a && a.state === "uploaded" && a.digest === `sha256:${f.sha256}` && a.size === f.size) keep.push(f.name); else copy.push(f);
  }
  // A draft file with a listed name but other bytes (a rebuilt stage of the same tag: PeopleDex v0.1.0 re-staged Dec 21,
  // publisher run 50919132277 got HTTP 422 on every changed name) goes too, so its new copy can take the name.
  const remove = publicAssets.filter((a) => {
    const f = ready.files.find((x) => x.name === a.name);
    return !f || a.state !== "uploaded" || a.digest !== `sha256:${f.sha256}` || a.size !== f.size;
  });
  return { copy, keep, remove };
}

/** What a stage with `joins: true` adds to a release that is public already. Nothing public is ever replaced: a finished file
 *  with the same name and other bytes is a clash. An upload that was cut off holds only the name, so it goes. Pure. */
function joinPlan(plan, publicAssets) {
  const p = planCopy(plan, publicAssets), wanted = new Set(plan.files.map((f) => f.name)), mine = p.remove.filter((a) => wanted.has(a.name));
  return { copy: p.copy, keep: p.keep, remove: mine.filter((a) => a.state !== "uploaded"), clash: mine.filter((a) => a.state === "uploaded").map((a) => a.name) };
}

/**
 * The page's file with the download links (web.links, such as version.json), with no link that leads nowhere: a link to an
 * installer that this version doesn't have yet goes to the newest public version that has that platform's. mine: the
 * version's files. others: the other public releases, newest first → { tag, names }. Pure apart from log.
 */
function pageLinks(data, { publicRepo, tag, mine, others, log = () => {} }) {
  const base = `https://github.com/${publicRepo}/releases/download/`, prefix = tag.replace(/v?\d.*$/, "");
  const same = others.filter((o) => o.tag.replace(/v?\d.*$/, "") === prefix);
  const doc = JSON.parse(data.toString("utf8")); let changed = false;
  for (const [k, v] of Object.entries(doc)) {
    if (typeof v !== "string" || !v.startsWith(`${base}${tag}/`)) continue;
    const name = decodeURIComponent(v.slice(base.length + tag.length + 1)), key = downloadKey(name); if (!key || mine.includes(name)) continue;
    const from = same.map((o) => ({ tag: o.tag, name: o.names.find((n) => downloadKey(n) === key) })).find((o) => o.name);
    if (!from) { log(`::warning::the page links ${name}, which is not public yet, and no earlier version has one`); continue; }
    doc[k] = `${base}${from.tag}/${encodeURIComponent(from.name)}`; changed = true; log(`page: ${k} leads to ${from.tag} until ${name} is public`);
  }
  return changed ? Buffer.from(JSON.stringify(doc)) : data;
}

/** Did this program hold its Windows build back until the Mac's was there (or the other way round)? Pure. */
function waitedForBoth(ready) {
  const keys = new Set((ready.files || []).filter((f) => !f.check_only && !/^f-[0-9a-f]{64}$/.test(f.name)).map((f) => downloadKey(f.name)));
  return !ready.joins && keys.has("windows") && ["mac", "mac_arm64", "mac_x64"].some((k) => keys.has(k));
}

/** Where an app stages: stage_repo (apps built in a shared repo) or its own private_repo. Pure. */
function stageRepoOf(m) {
  const s = String(m?.stage_repo || m?.private_repo || "");
  return REPO_RE.test(s) ? s : "";
}

/** The client that may write to an app's public repo: the org's, or the personal account's. null = none. Pure. */
function publicClient(repo, org, personal) {
  return repo.toLowerCase().startsWith("arpeggi5150/") ? personal : org;
}

/**
 * stage-ready.json `repo_files: [{ path, text }]`: small text files the public repo itself holds (README.md, Kami Garden's
 * latest.txt, which installed games read). Written just before the release is published, and the release then points at
 * that commit. Top-level names only, never anything GitHub runs. Pure. → the list, or throws with the reason.
 */
function repoFiles(ready) {
  const list = ready?.repo_files;
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > 5) throw new Error(`${READY} repo_files is not a list of up to 5 files`);
  for (const f of list) {
    if (!f || typeof f.path !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*\.(md|txt|json)$/.test(f.path)) throw new Error(`${READY} repo_files: ${f?.path} is not a top-level .md, .txt or .json file`);
    if (typeof f.text !== "string" || !f.text || Buffer.byteLength(f.text) > 100000) throw new Error(`${READY} repo_files: ${f.path} has no text, or more than 100 KB`);
  }
  return list;
}

/** Write repo_files to the public repo's default branch (a file with the same text stays as it is). → the commit, or "" */
async function writeRepoFiles(gh, publicRepo, list, log) {
  let commit = "";
  for (const f of list) {
    const url = `/repos/${publicRepo}/contents/${f.path}`;
    const old = await gh.request("GET", url);
    if (old.status !== 200 && old.status !== 404) throw new Error(`could not read ${f.path} in ${publicRepo} (HTTP ${old.status})`);
    const content = Buffer.from(f.text).toString("base64");
    if (old.status === 200 && String(old.json.content || "").replace(/\s/g, "") === content) continue;
    const r = await gh.request("PUT", url, { body: { message: `${f.path}: ${list.message || "update"}`, content, ...(old.status === 200 ? { sha: old.json.sha } : {}) } });
    if (r.status !== 200 && r.status !== 201) throw new Error(`could not write ${f.path} in ${publicRepo} (HTTP ${r.status}): ${r.text.slice(0, 200)}`);
    commit = r.json.commit.sha; log(`${publicRepo}: wrote ${f.path}`);
  }
  return commit;
}

/** Programs whose list is signed for a private delivery: { id, stage_repo, with } (with: the app whose waiting release run also
 *  stands for this one). Their feed's base is the stage repo's own download folder. Pure. */
function signedPrivate(list = require("../data/signed-private.json")) {
  for (const p of list) if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(p.id) || !REPO_RE.test(p.stage_repo)) throw new Error(`data/signed-private.json: ${JSON.stringify(p)} needs an id and a stage_repo`);
  return list;
}

/** Does this staged draft belong to app `id`? A shared stage repo needs stage-ready.json to name the app. Pure. */
function belongs(ready, id, shared) {
  if (ready && ready.app !== undefined) return ready.app === id;
  return !shared;
}

/**
 * Central signing (stage-ready.json `sign: [feed names]`): each feed is checked (checkFeed) and signed with the org
 * key; `<feed>.sig` joins the release just before its feed. → the stage plan with the signatures added + their bytes.
 */
async function signFeeds({ id, tag, publicRepo, ready: asked, signer, stagedBuf, log, assetsOf = async () => [], publicBuf = async () => null, apk = (buf, before) => signApk(buf, { id, before, seed: process.env.UPDATE_SIGNING_KEY }) }) {
  const made = new Map(); let ready = asked;
  // `sign_apk`: the staged Android file is unsigned; what becomes public under that name is the signed one (apk-sign.js).
  for (const n of ready.sign_apk || []) {
    const f = ready.files.find((x) => x.name === n);
    if (!f || !/\.apk$/.test(n)) throw new Error(`sign_apk: ${n} is not a staged .apk file`);
    const buf = apk(await stagedBuf(f), await publicBuf(n)), done = { ...f, size: buf.length, sha256: sha256(buf) };
    made.set(n, buf); ready = { ...ready, files: ready.files.map((x) => (x === f ? done : x)) }; log(`${id} ${tag}: signed ${n} with this app's own Android key (sha256 ${done.sha256})`);
  }
  if (!Array.isArray(ready.sign) || !ready.sign.length) return { plan: ready, made };
  if (!signer) throw new Error("the stage asks for a signed update feed, but UPDATE_SIGNING_KEY is not available to the publisher (set it once as a ZeeCreations org secret)");
  const files = [...ready.files], last = new Set(ready.last || []);
  for (const n of ready.sign) {
    const f = ready.files.find((x) => x.name === n);
    if (!f || !/\.json$/.test(n)) throw new Error(`sign: ${n} is not a staged .json feed`);
    if (files.some((x) => x.name === `${n}.sig`)) throw new Error(`${n}.sig is staged; only the publisher makes signatures`);
    const buf = await stagedBuf(f);
    const earlier = new Map(); for (const t of earlierTags(buf, { tag, publicRepo })) earlier.set(t, await assetsOf(t));
    checkFeed(buf, { id, tag, publicRepo, files: ready.files, earlier });
    const sig = Buffer.from(signer.sign(buf));
    const sf = { name: `${n}.sig`, size: sig.length, sha256: sha256(sig) };
    files.splice(files.indexOf(f), 0, sf); // the signature is public before its feed
    last.add(sf.name); last.add(n);
    made.set(sf.name, sig);
  }
  log(`${id} ${tag}: signed ${ready.sign.length} update feed(s) centrally (Ed25519 public key ${signer.publicKey})`);
  return { plan: { ...ready, files, last: [...last] }, made };
}

/**
 * stage-ready.json `sign_only: true`: the app publishes by itself, because the App can't write to its public repo
 * (Web AI Hub's is in arpeggi5150). The feeds are checked and signed exactly as above, and each `<feed>.sig` goes back
 * onto the staged draft; nothing is published here. A signature that is there already and right is left alone.
 */
async function signOnly(gh, { id, stageRepo, publicRepo, rel, ready, dry, log, stageGh, signer }) {
  const sg = stageGh || gh, tag = ready.public_tag || rel.tag_name, sigs = (ready.sign || []).map((n) => `${n}.sig`);
  if (!sigs.length) throw new Error("sign_only, but no feed is named to sign");
  if (ready.sign_apk?.length) throw new Error("sign_only gives back signatures, not a signed .apk");
  const staged = await sg.all(`/repos/${stageRepo}/releases/${rel.id}/assets`);
  if (staged.status !== 200) throw new Error(`could not list the staged files (HTTP ${staged.status})`);
  const c = checkStage(ready, rel, staged.items.filter((a) => !sigs.includes(a.name)));
  if (!c.ok) throw new Error(`staged draft ${tag} is not ready: ${c.why}`);
  const read = async (a) => (await sg.request("GET", `/repos/${stageRepo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true })).buf;
  const stagedBuf = async (f) => { const buf = await read(staged.items.find((a) => a.name === f.name)); if (sha256(buf) !== f.sha256) throw new Error(`${f.name}: staged download does not match`); return buf; };
  const list = await gh.all(`/repos/${publicRepo}/releases`, 3);
  if (list.status !== 200) throw new Error(`could not list ${publicRepo} releases (HTTP ${list.status})`);
  const { made } = await signFeeds({ id, tag, publicRepo, ready, signer, stagedBuf, log, assetsOf: async (t) => { const o = list.items.find((r) => r.tag_name === t && !r.draft); return o ? (await gh.all(`/repos/${publicRepo}/releases/${o.id}/assets`)).items : []; } });
  if (dry) { log(`${id} ${tag}: would hand ${made.size} signature(s) back to ${stageRepo}.`); return { id, tag, dry: true }; }
  let n = 0;
  for (const [name, sig] of made) {
    const have = staged.items.find((a) => a.name === name);
    if (have && have.state === "uploaded" && have.digest === `sha256:${sha256(sig)}`) continue; // Ed25519 gives the same bytes every time
    if (have) await sg.request("DELETE", `/repos/${stageRepo}/releases/assets/${have.id}`);
    await sg.upload(stageRepo, rel, name, sig, "text/plain"); n++;
  }
  log(`${id} ${tag}: ${n} signature(s) handed back to ${stageRepo}, ${made.size - n} there already. The app publishes ${publicRepo} itself.`);
  return { id, tag, signed: ready.sign, sign_only: true };
}

async function publishOne(gh, { id, stageRepo, publicRepo, rel, ready, dry, log, get, stageGh, signer, web }) {
  const sg = stageGh || gh;
  const tag = ready.public_tag || rel.tag_name;
  const staged = await sg.all(`/repos/${stageRepo}/releases/${rel.id}/assets`);
  if (staged.status !== 200) throw new Error(`could not list the staged files (HTTP ${staged.status})`);
  const c = checkStage(ready, rel, staged.items);
  const inRepo = repoFiles(ready);
  // The public release: a draft of the same tag (made here when missing). Already public with these files → done.
  const list = await gh.all(`/repos/${publicRepo}/releases`, 3);
  if (list.status !== 200) throw new Error(`could not list ${publicRepo} releases (HTTP ${list.status}): is the App installed on it?`);
  let pub = list.items.find((r) => r.tag_name === tag);
  // A leftover stage of a tag that is already public by another route (Batcave v0.5.1, published by hand Dec 14,
  // failed every registrar run from Dec 17): nothing to publish. Skip it, touch neither side, say how to clear it.
  if (!c.ok && pub && !pub.draft) {
    log(`::warning::${id} ${tag}: leftover staged draft in ${stageRepo} (${c.why}), but ${publicRepo} ${tag} is already public. Skipped, nothing touched. Delete the draft "${rel.tag_name}" in ${stageRepo} to stop this warning.`);
    return { id, tag, skipped: "already public; stale stage left as is" };
  }
  if (!c.ok) throw new Error(`staged draft ${tag} is not ready: ${c.why}`);
  const byName = new Map(staged.items.map((a) => [a.name, a]));
  const stagedBuf = async (f) => {
    const r = await sg.request("GET", `/repos/${stageRepo}/releases/assets/${byName.get(f.name).id}`, { headers: { Accept: "application/octet-stream" }, raw: true });
    if (r.status !== 200 || sha256(r.buf) !== f.sha256 || r.buf.length !== f.size) throw new Error(`${f.name}: staged download does not match (HTTP ${r.status})`);
    return r.buf;
  };
  // Files marked check_only are there for checkFeed alone (Kami Garden's feed lists the files inside its zip): not published.
  const shown = { ...ready, files: ready.files.filter((f) => !f.check_only) };
  if (!shown.files.length) throw new Error(`staged draft ${tag} has only check_only files`);
  let plan = shown, webResult = null, joined = false;
  const deployWeb = async () => {
    if (!web) throw new Error("the stage asks for a web deploy, but there is no deploy route for this app (manifest web.firebase_site / web.firebase_project, org secret FIREBASE_SERVICE_ACCOUNT)");
    const z = ready.files.find((f) => f.name === ready.web.zip); let buf;
    if (z) buf = await stagedBuf(z);
    else if (ready.web.published) { // the page that the other platform's build brought, put online again with this one's link
      const a = pub.draft ? null : (await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`)).items.find((x) => x.name === ready.web.zip && x.state === "uploaded");
      if (!a) { log(`${id} ${tag}: the web page comes with the other platform's build.`); return null; }
      const r = await gh.request("GET", `/repos/${publicRepo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true });
      if (r.status !== 200 || `sha256:${sha256(r.buf)}` !== a.digest) throw new Error(`${a.name}: the public page could not be read back (HTTP ${r.status})`); buf = r.buf;
    } else throw new Error(`web.zip ${ready.web.zip} is not a staged file`);
    let page = webDeploy.readZip(buf);
    if (ready.web.links) {
      const others = list.items.filter((r) => !r.draft && !r.prerelease && r.tag_name !== tag).map((r) => ({ tag: r.tag_name, names: (r.assets || []).filter((a) => a.state === "uploaded").map((a) => a.name) }));
      const mine = [...plan.files.map((f) => f.name), ...(pub.draft ? [] : (await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`)).items.filter((a) => a.state === "uploaded").map((a) => a.name))];
      page = page.map((f) => (f.path === ready.web.links ? { ...f, data: pageLinks(f.data, { publicRepo, tag, mine, others, log }) } : f));
    }
    return web({ files: page, config: webDeploy.hostingConfig(ready.web.headers), message: `${id} ${tag}` });
  };
  // A file that an earlier try of this run made public already, or put in the draft.
  const publicBuf = async (name) => {
    const a = pub && (await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`)).items.find((x) => x.name === name && x.state === "uploaded"); if (!a) return null;
    const r = await gh.request("GET", `/repos/${publicRepo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true }); return r.status === 200 && `sha256:${sha256(r.buf)}` === a.digest ? r.buf : null;
  };
  const signNow = () => signFeeds({ id, tag, publicRepo, ready, signer, stagedBuf, publicBuf, log, assetsOf: async (t) => { const o = list.items.find((r) => r.tag_name === t && !r.draft); return o ? (await gh.all(`/repos/${publicRepo}/releases/${o.id}/assets`)).items : []; } });
  const typeOf = (f, made) => (made.has(f.name) && !/\.apk$/.test(f.name) ? "text/plain" : byName.get(f.name).content_type || "application/octet-stream");
  if (pub && !pub.draft && ready.joins) {
    // The other platform's build of a version that is public already (README, "Windows never waits for the Mac"). Only
    // files are added: one that is public with other bytes stops the join before anything is uploaded.
    const have = (await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`)).items;
    if (dry) { log(`${id} ${tag}: would add up to ${shown.files.length} files to the public ${publicRepo} ${tag}.`); return { id, tag, dry: true }; }
    const signed = await signNow();
    plan = { ...signed.plan, files: signed.plan.files.filter((f) => !f.check_only) };
    const p = joinPlan(plan, have);
    if (p.clash.length) throw new Error(`${publicRepo} ${tag} is already public with other bytes for ${p.clash.slice(0, 5).join(", ")}. Nothing was added.`);
    for (const a of p.remove) { await gh.request("DELETE", `/repos/${publicRepo}/releases/assets/${a.id}`); log(`removed the unfinished upload ${a.name} (${a.state})`); }
    for (const f of p.copy) await gh.upload(publicRepo, pub, f.name, signed.made.get(f.name) || await stagedBuf(f), typeOf(f, signed.made));
    log(`${id} ${tag}: ${p.copy.length} files joined the public release, ${p.keep.length} were there already (same SHA-256).`);
    joined = true;
  } else if (pub && !pub.draft) {
    const have = await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`);
    const p = planCopy(shown, have.items);
    if (p.copy.length) throw new Error(`${publicRepo} ${tag} is already public but differs from the stage (${p.copy.length} files). Not touched.`);
    log(`${id} ${tag}: already public with the same files.`);
  } else {
    if (dry) { log(`${id} ${tag}: would copy ${shown.files.length} files to ${publicRepo}${ready.sign?.length ? `, sign ${ready.sign.join(", ")}` : ""}${ready.web ? ", deploy the web face" : ""} and publish.`); return { id, tag, dry: true }; }
    const signed = await signNow();
    plan = { ...signed.plan, files: signed.plan.files.filter((f) => !f.check_only) };
    if (!pub) {
      const r = await gh.request("POST", `/repos/${publicRepo}/releases`, { body: { tag_name: tag, name: rel.name || tag, body: ready.body || rel.body || "", draft: true } });
      if (r.status !== 201) throw new Error(`could not make the draft ${tag} in ${publicRepo} (HTTP ${r.status}): ${r.text.slice(0, 200)}`);
      pub = r.json; log(`${id} ${tag}: made draft in ${publicRepo}.`);
    }
    const have = await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`);
    const p = planCopy(plan, have.items);
    for (const a of p.remove) { await gh.request("DELETE", `/repos/${publicRepo}/releases/assets/${a.id}`); log(`removed leftover ${a.name} (${a.state}) from the draft`); }
    let bytes = 0;
    for (const f of p.copy) {
      const buf = signed.made.get(f.name) || await stagedBuf(f);
      await gh.upload(publicRepo, pub, f.name, buf, typeOf(f, signed.made));
      bytes += f.size;
    }
    log(`${id} ${tag}: copied ${p.copy.length} files (${(bytes / 1048576).toFixed(1)} MB), kept ${p.keep.length} (same SHA-256).`);
    const after = await gh.all(`/repos/${publicRepo}/releases/${pub.id}/assets`);
    const again = planCopy(plan, after.items);
    if (again.copy.length || again.remove.length) throw new Error(`public draft does not match the stage after the copy (${again.copy.length} differ, ${again.remove.length} extra)`);
    // Web face (stage-ready.json `web: { zip, headers }`): deployed and read back live BEFORE the release is public.
    if (ready.web) webResult = await deployWeb();
    const commit = await writeRepoFiles(gh, publicRepo, Object.assign([...inRepo], { message: `${rel.name || id} ${tag}` }), log);
    const r = await gh.request("PATCH", `/repos/${publicRepo}/releases/${pub.id}`, { body: { draft: false, ...(commit ? { target_commitish: commit } : {}), ...(ready.prerelease ? { prerelease: true } : {}), make_latest: ready.latest === false || ready.prerelease ? "false" : "true", ...(ready.body ? { body: ready.body } : {}) } });
    if (r.status !== 200) throw new Error(`could not publish ${tag} (HTTP ${r.status}): ${r.text.slice(0, 200)}`);
    log(`${id} ${tag}: published ${r.json.html_url}`);
  }
  // Fresh download of every public link, no sign-in: size + SHA-256.
  const bad = [];
  let i = 0;
  const files = plan.files;
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, async () => {
    while (i < files.length) {
      const f = files[i++];
      const url = `https://github.com/${publicRepo}/releases/download/${tag}/${encodeURIComponent(f.name)}`;
      let g; try { g = await get(url); } catch (e) { g = { status: 0, buf: Buffer.alloc(0) }; }
      const ok = g.status === 200 && g.buf.length === f.size && sha256(g.buf) === f.sha256;
      if (!ok) bad.push(`${f.name} (HTTP ${g.status}, ${g.buf.length} bytes)`);
      else if (!/^[0-9a-f]{64}\.bin$|^f-[0-9a-f]{64}/.test(f.name)) log(`OK   ${url} ${f.size} bytes sha256 ${f.sha256}`);
    }
  }));
  if (bad.length) throw new Error(`fresh download check failed for ${bad.length} file(s): ${bad.slice(0, 5).join("; ")}`);
  log(`${id} ${tag}: fresh download check OK for all ${files.length} files (size + SHA-256, no sign-in).`);
  // A join deploys its page last: the page's new download link must lead to a file that is there.
  if (joined && ready.web) webResult = await deployWeb();
  if (waitedForBoth(ready)) log(`::warning title=Windows waited for the Mac::${id} ${tag} was handed over with both installers in one stage. In its next update: README, "Windows never waits for the Mac".`);
  // The stage has done its job.
  const d = await sg.request("DELETE", `/repos/${stageRepo}/releases/${rel.id}`);
  if (d.status !== 204) log(`::warning::${id}: could not remove the staged draft (HTTP ${d.status}); it is skipped next time because ${publicRepo} ${tag} is public.`);
  return { id, tag, files: files.length, release: `https://github.com/${publicRepo}/releases/tag/${tag}`, ...(joined ? { joined: true } : {}), ...(plan.sign?.length ? { signed: plan.sign } : {}), ...(webResult ? { web: webResult } : {}) };
}

async function publicGet(url) {
  const res = await fetch(url, { redirect: "follow" });
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
}

async function main() {
  const vault = path.resolve(process.env.VAULT_DIR || "vault"), dry = process.env.DRY_RUN === "true", only = (process.env.ONLY || "").trim();
  const token = process.env.APP_TOKEN || "";
  const report = { at: new Date().toISOString(), app_token: !!token, staged: 0, published: [], failed: [], rate: "" };
  const out = () => { report.rate = gh.rateLine(); fs.writeFileSync(process.env.PUBLISH_REPORT || "publisher-report.json", JSON.stringify(report, null, 2)); console.log(report.rate); };
  const gh = client(token);
  const vaultToken = process.env.VAULT_APP_TOKEN || "";
  const vgh = vaultToken ? client(vaultToken) : null;
  const pgh = process.env.PERSONAL_APP_TOKEN ? client(process.env.PERSONAL_APP_TOKEN) : null;
  const ghFor = (repo) => (repo.toLowerCase().startsWith("zeecreations/") ? gh : vgh);
  let signer = null;
  if (process.env.UPDATE_SIGNING_KEY) {
    try { signer = makeSigner(process.env.UPDATE_SIGNING_KEY); console.log(`Update signing key: present. Ed25519 public key (compile into apps): ${signer.publicKey}`); }
    catch (e) { console.log(`::error::${e.message}`); }
  } else console.log("Update signing key: not set (apps that stage a feed to sign will fail until the org secret UPDATE_SIGNING_KEY exists).");
  let sa = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error("missing client_email / private_key / project_id"); console.log(`Firebase deploy: service account for project ${sa.project_id}.`); }
    catch (e) { sa = null; console.log(`::error::FIREBASE_SERVICE_ACCOUNT is not a service account key JSON (${e.message})`); }
  } else console.log("Firebase deploy: not set (apps that stage a web face will fail until the org secret FIREBASE_SERVICE_ACCOUNT exists).");
  if (!token) { console.log("::warning::No GitHub App token (RELEASE_APP_ID / RELEASE_APP_PRIVATE_KEY org secrets not set yet): publisher skipped."); out(); return; }
  const registry = JSON.parse(fs.readFileSync(path.join(vault, "programs/software-registry.json"), "utf8"));
  const manifests = [];
  for (const e of registry.apps || []) {
    const id = String(e?.id || "");
    if (!id) continue;
    let m; try { m = JSON.parse(fs.readFileSync(path.join(vault, String(e.manifest_path || "")), "utf8")); } catch { continue; }
    manifests.push({ id, m });
  }
  const stageCount = new Map();
  for (const { m } of manifests) { const s = stageRepoOf(m).toLowerCase(); if (s) stageCount.set(s, (stageCount.get(s) || 0) + 1); }
  // Signed here, never published (data/signed-private.json). After the count: an app that shares the repo stays its only app.
  for (const p of signedPrivate()) manifests.push({ id: p.id, m: { stage_repo: p.stage_repo, public_repo: p.stage_repo, release: { tag_prefix: `${p.id}-v` } }, priv: p });
  for (const { id, m, priv } of manifests) {
    if (only && id !== only && !(priv && priv.with === only)) continue;
    const stageRepo = stageRepoOf(m), publicRepo = String(m.public_repo || "");
    if (!stageRepo || !REPO_RE.test(publicRepo)) continue;
    const shared = !!priv || stageCount.get(stageRepo.toLowerCase()) > 1;
    const sg = ghFor(stageRepo);
    if (!sg) { if (m.stage_repo) console.log(`::warning::${id}: stages in ${stageRepo} but there is no VAULT_APP_TOKEN (install the App on ZeeCreations, All repositories).`); continue; }
    await canAsk(sg, { id, stageRepo }).catch((e) => console.log(`::warning::${id}: ${e.message}`));
    let rels;
    try {
      const r = await sg.all(`/repos/${stageRepo}/releases`, 2);
      if (r.status === 404 || r.status === 403) { continue; } // the App is not installed there: that app does not stage
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      rels = [];
      for (const x of r.items.filter((v) => v.draft)) { // the release object may not list every asset
        let a = (x.assets || []).find((v) => v.name === READY);
        if (!a && (x.assets || []).length >= 100) a = (await sg.all(`/repos/${stageRepo}/releases/${x.id}/assets`)).items.find((v) => v.name === READY);
        if (a && a.state === "uploaded") rels.push({ ...x, ready: a });
      }
    } catch (err) { report.failed.push({ id, step: "list staged drafts", error: err.message }); console.log(`::error::${id}: ${err.message}`); continue; }
    // Read every staged draft of this app first, so a superseded older draft is never published after a newer one
    // (Dec 21 2026, PatchPerfect: v0.2.0 and v0.2.1 both staged; publishing v0.2.0 second would have redeployed its
    // older web build over v0.2.1 and taken GitHub's "Latest").
    const staged = [];
    for (const rel of rels) {
      try {
        const a = rel.ready;
        const r = await sg.request("GET", `/repos/${stageRepo}/releases/assets/${a.id}`, { headers: { Accept: "application/octet-stream" }, raw: true });
        if (r.status !== 200) throw new Error(`could not read ${READY} (HTTP ${r.status})`);
        const ready = JSON.parse(r.buf.toString("utf8"));
        if (!belongs(ready, id, shared)) continue; // another app's draft in a shared stage repo
        staged.push({ rel, ready });
      } catch (err) { report.failed.push({ id, tag: rel.tag_name, error: err.message }); console.log(`::error::${id} ${rel.tag_name}: ${err.message}`); }
    }
    const pub = publicClient(publicRepo, gh, pgh);
    if (staged.some((x) => !x.ready.sign_only) && !pub) {
      const why = `${publicRepo} is on arpeggi5150 and the ZeeCreations Publisher App is not installed there (no PERSONAL_APP_TOKEN)`;
      report.failed.push({ id, step: "publish", error: why }); console.log(`::error::${id}: ${why}; nothing published`); continue;
    }
    // Never publish a staged draft at or below the newest PUBLIC release (Dec 21 2026, PatchPerfect: once v0.2.1 was
    // public, the leftover v0.2.0 draft was the only one staged and was published after it, redeploying the older web
    // build and taking GitHub's "Latest"). A draft whose own tag is already public goes on (publishOne is idempotent).
    let pubNewest = null;
    if (staged.length) {
      const pr = await gh.all(`/repos/${publicRepo}/releases`, 2);
      // An app with its own release.tag_prefix shares its public repo: only its own releases can supersede its draft.
      if (pr.status === 200) pubNewest = newestPublicRelease(pr.items, publicRepo, String(m.release?.tag_prefix || ""));
      else if (pr.status !== 404) { report.failed.push({ id, step: "list public releases", error: `HTTP ${pr.status}` }); console.log(`::error::${id}: could not list ${publicRepo} releases (HTTP ${pr.status}); nothing published`); continue; }
    }
    const { publish: toPublish, superseded } = newestStaged(staged, pubNewest ? pubNewest.tag_name : "");
    for (const x of superseded) {
      console.log(`::warning::${id} ${x.rel.tag_name}: superseded by ${x.by}; not published. Delete this draft in ${stageRepo} (and in ${publicRepo} if it is there) when it is no longer wanted.`);
      (report.superseded = report.superseded || []).push({ id, tag: x.rel.tag_name, by: x.by });
    }
    for (const { rel, ready } of toPublish) {
      try {
        if (priv && !ready.sign_only) throw new Error("it is on data/signed-private.json, so its stage must say sign_only: nothing of it is ever published");
        await provenSource(sg, { id, stageRepo, ready, tag: ready.public_tag || rel.tag_name, log: (t) => console.log(t) });
        if (ready.sign_only) { const x = await signOnly(gh, { id, stageRepo, publicRepo, rel, ready, dry, log: (t) => console.log(t), stageGh: sg, signer }); (report.signed = report.signed || []).push(x); continue; }
        report.staged++;
        console.log(`\n== ${id} ${rel.tag_name}: staged in ${stageRepo}, ${ready.files?.length || 0} files -> ${publicRepo} ${ready.public_tag || rel.tag_name}`);
        let web = null;
        if (ready.web && sa) {
          const t = webDeploy.target(m, sa);
          web = async ({ files, config, message }) => {
            if (!(await webDeploy.readBack({ url: t.url, files, tries: 1 })).length) { console.log(`web: ${t.url} already serves these ${files.length} files; not redeployed`); return { url: t.url, files: files.length, uploaded: 0, already: true }; }
            return webDeploy.deploy({ sa, ...t, files, config, message });
          };
        }
        report.published.push(await publishOne(pub, { id, stageRepo, publicRepo, rel, ready, dry, log: (s) => console.log(s), get: publicGet, stageGh: sg, signer, web }));
      } catch (err) { report.failed.push({ id, tag: rel.tag_name, error: err.message }); console.log(`::error::${id} ${rel.tag_name}: ${err.message}`); }
    }
  }
  out();
  if (report.failed.length) process.exit(1);
}

/** Of one app's staged drafts, publish only the newest version; older ones are superseded. Drafts whose version can't
 *  be read are all kept (nothing to compare). Pure. → { publish: [{rel, ready}], superseded: [{rel, ready, by}] } */
function newestStaged(items, publicTag = "") {
  const num = (t) => { const m = /v?(\d+(?:\.\d+)*)/.exec(String(t || "").replace(/^.*?(?=v?\d)/, "")); return m ? m[1].split(".").map(Number) : null; };
  const cmp = (x, y) => { for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; } return 0; };
  const tagOf = (it) => String(it.ready?.public_tag || it.rel?.tag_name || "");
  // Below or equal to the newest public release (and not that release itself): superseded, never published.
  const pv = publicTag ? num(publicTag) : null;
  const old = [], rest = [];
  for (const it of items) { const v = num(tagOf(it)); if (pv && v && tagOf(it) !== publicTag && cmp(v, pv) <= 0) old.push({ ...it, by: `${publicTag} (public)` }); else rest.push(it); }
  if (old.length) { const r = newestStaged(rest); return { publish: r.publish, superseded: [...old, ...r.superseded] }; }
  const withV = items.map((it) => ({ ...it, v: num(tagOf(it)) }));
  if (withV.length < 2 || withV.some((it) => !it.v)) return { publish: items, superseded: [] };
  const top = withV.reduce((a, b) => (cmp(b.v, a.v) > 0 ? b : a));
  const publish = [], superseded = [];
  for (const it of withV) {
    const { v, ...orig } = it;
    if (cmp(v, top.v) < 0) superseded.push({ ...orig, by: tagOf(top) }); else publish.push(orig);
  }
  return { publish, superseded };
}

module.exports = { repoFiles, checkStage, planCopy, joinPlan, waitedForBoth, pageLinks, publishOne, signFeeds, signOnly, signedPrivate, stageRepoOf, publicClient, belongs, newestStaged, READY };
if (require.main === module) main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
