#!/usr/bin/env node
// Register an app on publish: manifest + Notion Projects row + Notion Apps row
// + software-registry.json (same rules as AI-Vault
// app-library/sync-registry-from-notion.py, reimplemented here because that
// script needs notion-cli + the GitHub CLI, which do not exist on runners).
//
// No dependencies. Node 18+ (global fetch).
// Reads ./package.json and ./host.config.json from the caller repo checkout
// (the workflow checks the caller out at the working directory).
//
// Env:
//   APP_SLUG        required, e.g. web-ai-hub
//   PLATFORM        required, windows | macos
//   ASSET_NAME      required, e.g. Web-AI-Hub-{version}-win-x64.exe
//   NOTION_TOKEN    required
//   VAULT_DIR       path to the AI-Vault checkout, default "vault"
//   DRY_RUN         "true" prints what would change and writes nothing
//   PROJECTS_DB_ID  default a82389c5-a5a5-40a5-a165-3031ee325189
//   APPS_DB_ID      default 429a6f3f-cca7-81ed-9e24-d9dc1be52910
//   VISIBILITY      used only when creating a Projects row, default "Hybrid"
//   EXTRA_ASSETS    optional, more installers of the same release (comma separated, may contain {version}), e.g.
//                   the Intel .dmg next to the Apple silicon one. Manifest only: links + checksums, never Notion.
//   CHECKSUMS       "false" skips downloading the installers to hash them (default: hash when the manifest
//                   keeps a "checksums" object)
//   NO_CREATE       "true" (registration audit backfill): never create a Projects or Apps row; a missing row is
//                   an error to report (a name that differs slightly must not become a duplicate row)
//   TAG             the release tag, default v<version>. Download links use it.
//   SOURCE_VERSIONED "true" for an app whose own repo bumps manifest.version at merge time, before its build is
//                   public (Kami Garden: merge train, tag kami-garden-v<version>; Dec 21 2026). Its manifest is
//                   then NOT rewritten: only manifest.registered = { version, tag, release_page, downloads, at } is
//                   set (key order kept, version never moved backwards), and the registry entry gets the same
//                   registered { version, tag }. The read-back (gate.js) checks those.

const fs = require("fs");
const path = require("path");
const { assetList, applyDownloads, sumOf, downloadKey, releaseUrls } = require("./manifest-downloads");

/** a > b → 1, a < b → -1, equal 0 (numeric dotted parts). */
function cmpVersion(a, b) {
  const x = String(a || "").split(/[.+-]/).map((n) => Number(n) || 0), y = String(b || "").split(/[.+-]/).map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

const NOTION_VERSION = "2022-06-28";
const PROJECTS_DB = process.env.PROJECTS_DB_ID || "a82389c5-a5a5-40a5-a165-3031ee325189";
const APPS_DB = process.env.APPS_DB_ID || "429a6f3f-cca7-81ed-9e24-d9dc1be52910";

function env(name, required) {
  const v = (process.env[name] || "").trim();
  if (required && !v) throw new Error(`Missing required env ${name}`);
  return v;
}

function todayPhoenix() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Phoenix" });
}

/** The app's folder in the vault, with one trailing slash. First non-empty answer wins. */
function resolveVaultPath(...args) {
  const slug = args.pop();
  for (const a of args) {
    const v = String(a || "").trim().replace(/^\/+/, "");
    if (v) return v.endsWith("/") ? v : v + "/";
  }
  return `programs/${slug}/`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function notion(pathname, method, body) {
  const res = await fetch(`https://api.notion.com/v1${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Notion ${method} ${pathname} -> ${res.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

async function queryDatabase(dbId, filter) {
  const rows = [];
  let cursor = undefined;
  do {
    const body = { page_size: 100 };
    if (filter) body.filter = filter;
    if (cursor) body.start_cursor = cursor;
    const data = await notion(`/databases/${dbId}/query`, "POST", body);
    rows.push(...(data.results || []));
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return rows;
}

function plainText(prop) {
  if (!prop) return "";
  if (prop.type === "title" || prop.type === "rich_text") {
    return (prop[prop.type] || []).map((t) => t.plain_text || "").join("");
  }
  if (prop.type === "select") return (prop.select && prop.select.name) || "";
  if (prop.type === "url") return prop.url || "";
  if (prop.type === "date") return (prop.date && prop.date.start) || "";
  return "";
}

const title = (s) => ({ title: [{ text: { content: s } }] });
const rich = (s) => ({ rich_text: [{ text: { content: s } }] });
const sel = (s) => ({ select: { name: s } });
const urlProp = (s) => ({ url: s });
const dateProp = (s) => ({ date: { start: s } });

async function main() {
  const slug = env("APP_SLUG", true);
  const platform = env("PLATFORM", true);
  const assetPattern = env("ASSET_NAME", true);
  const dryRun = (process.env.DRY_RUN || "") === "true";
  const vaultDir = process.env.VAULT_DIR || "vault";
  if (!["windows", "macos", "library"].includes(platform)) throw new Error(`PLATFORM must be windows|macos|library, got ${platform}`);
  if (!process.env.NOTION_TOKEN) throw new Error("Missing required env NOTION_TOKEN");

  const pkg = readJson("package.json", {});
  const host = readJson("host.config.json", {});
  const version = pkg.version || "";
  if (!version) throw new Error("No version in package.json");
  // Expose the version to later workflow steps (commit message).
  if (process.env.GITHUB_ENV) {
    fs.appendFileSync(process.env.GITHUB_ENV, `APP_VERSION=${version}\n`);
  }
  const appName = host.appName || pkg.productName || pkg.name || slug;
  const releasesRepo = host.releasesRepo || "";
  const privateRepo = host.privateRepo || process.env.GITHUB_REPOSITORY || "";
  const description = pkg.description || "";
  const asset = assetPattern.replaceAll("{version}", version);
  const tag = env("TAG") || `v${version}`;
  const sourceVersioned = process.env.SOURCE_VERSIONED === "true";
  const downloadUrl = releasesRepo ? releaseUrls(releasesRepo, version, tag).file(asset) : "";
  if (!downloadUrl) throw new Error("No releasesRepo in host.config.json, cannot build a download URL");
  const today = todayPhoenix();
  // A library has no Windows/Mac download column: its tarball link lives in the manifest (downloads.library).
  const downloadProp = platform === "windows" ? "Download Windows" : platform === "macos" ? "Download Mac" : null;
  // Set by registrar.js when this public release carries the web zip the publisher deployed and read back live.
  const webUrl = /^https:\/\//.test(process.env.WEB_URL || "") ? process.env.WEB_URL : "";

  console.log(`Register ${slug} v${version} (${platform})`);
  console.log(`  app: ${appName}  download: ${downloadUrl}`);
  if (dryRun) console.log("  DRY RUN — no writes");

  // Where the app lives in the vault. Apps registered by hand may sit deeper (programs/utilities/<slug>/):
  // writing programs/<slug>/ for those made a second, unread manifest and left the real one stale.
  // Order: host.config.json vaultPath, the Projects row's Vault Path, the registry entry, programs/<slug>/.
  const projectRows = await queryDatabase(PROJECTS_DB);
  const projectRow = projectRows.find((r) => plainText(r.properties["Registry ID"]) === slug);
  const registryPath = path.join(vaultDir, "programs/software-registry.json");
  const registry = readJson(registryPath, { apps: [] });
  const vaultPath = resolveVaultPath(host.vaultPath, projectRow && plainText(projectRow.properties["Vault Path"]),
    (registry.apps || []).find((a) => a.id === slug)?.vault_path, slug);
  console.log(`  vault path: ${vaultPath}`);

  // ---- 1. Manifest (in the vault checkout) ----
  const manifestPath = path.join(vaultDir, vaultPath, "app-manifest.json");
  const manifest = readJson(manifestPath, {});
  const manifestExisted = Object.keys(manifest).length > 0;
  const assets = assetList(assetPattern, process.env.EXTRA_ASSETS, version);
  if (sourceVersioned) {
    // The app's own repo owns this file (its merge train bumps version before the build is public): add the
    // registration record only, in place, so the train's "higher version wins" merge never meets a rewritten line.
    if (!manifestExisted) throw new Error(`SOURCE_VERSIONED: no manifest at ${manifestPath} (the app's repo must own one)`);
    const u = releaseUrls(releasesRepo, version, tag);
    const prev = manifest.registered || {};
    // One record per release: the second platform's pass adds its link, never drops the first one's.
    const downloads = prev.version === version && prev.tag === tag && prev.downloads ? { ...prev.downloads } : {};
    for (const a of assets) { const k = downloadKey(a); if (k) downloads[k] = u.file(a); }
    manifest.registered = { version, tag, release_page: u.page, downloads, at: today };
    // The web face, recorded here as for every other app (WEB_URL is set only when the manifest already names web.url).
    if (webUrl) manifest.web = { ...(manifest.web || {}), url: webUrl, status: "live",
      verified: `${today}: ${version} deployed and read back live by the central publisher before ${tag} went public (release carries the web zip)` };
    if (cmpVersion(manifest.version, version) < 0) { console.log(`  manifest version ${manifest.version} -> ${version} (was behind the release)`); manifest.version = version; }
    else if (manifest.version !== version) console.log(`  manifest version ${manifest.version} kept (source is ahead; registered ${version})`);
    if (!dryRun) fs.writeFileSync(manifestPath, JSON.stringify(manifest) + "\n");
    console.log(`  manifest: registered ${version} (${tag}) recorded in ${vaultPath}app-manifest.json`);
  } else {
  manifest.id = slug;
  manifest.name = appName;
  manifest.version = version;
  manifest.version_note = `${version} published ${today} as tag ${tag} in ${releasesRepo}.`;
  manifest.vault_path = vaultPath;
  manifest.protocol = "app-library/1.0";
  if (privateRepo) manifest.private_repo = privateRepo;
  if (releasesRepo) manifest.public_repo = releasesRepo;
  if (!manifest.status) manifest.status = "Current";
  if (!manifest.visibility) manifest.visibility = releasesRepo ? "Hybrid" : "Private";
  // Download links (+ size and SHA-256) for this version: a manifest must never say the new version and still
  // hand out the old installer.
  const sums = {};
  if (manifest.checksums && typeof manifest.checksums === "object" && process.env.CHECKSUMS !== "false") {
    for (const a of assets) {
      if (!downloadKey(a)) continue;
      sums[a] = await sumOf(releaseUrls(releasesRepo, version, tag).file(a));
      console.log(`  checksum: ${a} ${sums[a].bytes} bytes sha256 ${sums[a].sha256}`);
    }
  }
  for (const c of applyDownloads(manifest, { releasesRepo, version, tag, assets, sums })) console.log(`  manifest ${c}`);
  if (webUrl) {
    manifest.web = { ...(manifest.web || {}), url: webUrl, status: "live",
      verified: `${today}: ${version} deployed and read back live by the central publisher before ${tag} went public (release carries the web zip)` };
    if (Array.isArray(manifest.platforms) && !manifest.platforms.includes("web")) manifest.platforms.push("web");
    console.log(`  manifest web: live at ${webUrl}`);
  }
  const sorted = {};
  for (const k of Object.keys(manifest).sort()) sorted[k] = manifest[k];
  const manifestText = JSON.stringify(sorted, null, 0) + "\n";
  if (!dryRun) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, manifestText);
  }
  console.log(`  manifest: ${manifestExisted ? "updated" : "created"} ${vaultPath}app-manifest.json`);
  }

  // ---- 2. Projects row (found above by Registry ID, else create) ----
  const projectProps = {
    Version: rich(version),
    "Publish Status": sel("Public build live"),
    "Last Public Sync": dateProp(today),
  };
  if (releasesRepo) projectProps["Public Repo"] = urlProp(`https://github.com/${releasesRepo}`);
  if (projectRow) {
    if (!dryRun) await notion(`/pages/${projectRow.id}`, "PATCH", { properties: projectProps });
    console.log(`  Projects row: updated "${appName}" (${projectRow.id.slice(0, 8)}...)`);
  } else if (process.env.NO_CREATE === "true") {
    throw new Error(`no Projects row with Registry ID ${slug} (audit backfill never creates rows: add or fix the row)`);
  } else {
    const createProps = {
      Name: title(appName),
      "Registry ID": rich(slug),
      "Vault Path": rich(vaultPath),
      "Project Status": sel("Current"),
      "Sync Trigger": sel("On stable release only"),
      Visibility: sel(process.env.VISIBILITY || "Hybrid"),
      ...projectProps,
    };
    if (!dryRun) {
      await notion("/pages", "POST", { parent: { database_id: PROJECTS_DB }, properties: createProps });
    }
    console.log(`  Projects row: created "${appName}"`);
  }

  // ---- 3. Apps row (find by Name, else create) ----
  const appRows = await queryDatabase(APPS_DB);
  const appRow = appRows.find((r) => plainText(r.properties["Name"]) === appName);
  const appProps = {
    Version: rich(version),
    ...(downloadProp ? { [downloadProp]: urlProp(downloadUrl) } : {}),
    Status: sel("Built"),
    ...(webUrl ? { "Web App": sel("Yes"), "Web App Link": urlProp(webUrl) } : {}),
  };
  if (privateRepo) appProps["Repo"] = urlProp(`https://github.com/${privateRepo}`);
  if (appRow) {
    if (!dryRun) await notion(`/pages/${appRow.id}`, "PATCH", { properties: appProps });
    console.log(`  Apps row: updated "${appName}" (${downloadProp ? `${downloadProp} set` : "library: no download column"}${webUrl ? `, Web App Yes ${webUrl}` : ""})`);
  } else if (process.env.NO_CREATE === "true") {
    throw new Error(`no Apps row named "${appName}" (audit backfill never creates rows: rename the row or the manifest name)`);
  } else {
    const createProps = {
      Name: title(appName),
      Status: sel("Built"),
      Version: rich(version),
      ...(downloadProp ? { [downloadProp]: urlProp(downloadUrl) } : {}),
      Function: rich(description),
      Type: sel("Software"),
      "Level of development": sel("Demo"),
      "Web App": sel(webUrl ? "Yes" : "No"),
      ...(webUrl ? { "Web App Link": urlProp(webUrl) } : {}),
    };
    if (privateRepo) createProps["Repo"] = urlProp(`https://github.com/${privateRepo}`);
    if (!dryRun) {
      await notion("/pages", "POST", { parent: { database_id: APPS_DB }, properties: createProps });
    }
    console.log(`  Apps row: created "${appName}" (Type Software, Level Demo — correct in Notion if wrong)`);
  }

  // ---- 4. Registry sync (same rules as sync-registry-from-notion.py) ----
  const currentIds = (registry.apps || []).map((a) => a.id);
  const currentMap = new Map((registry.apps || []).map((a) => [a.id, a]));
  const kept = [];
  const skipped = [];
  for (const r of projectRows) {
    const rid = plainText(r.properties["Registry ID"]).trim();
    if (!rid) continue;
    const vault = plainText(r.properties["Vault Path"]).trim();
    const name = plainText(r.properties["Name"]) || rid;
    if (!vault) { skipped.push(`${rid} — no Vault Path`); continue; }
    const v = vault.endsWith("/") ? vault : vault + "/";
    if (!fs.existsSync(path.join(vaultDir, v, "app-manifest.json"))) {
      skipped.push(`${rid} — manifest missing: ${v}app-manifest.json`);
      continue;
    }
    kept.push({ id: rid, vault: v, name });
  }
  // An app already in the registry whose manifest is still in the vault stays, unless its Projects row says
  // "Past — do not register". On Dec 7 a run that did not see two rows dropped Legal Case Manager and
  // Divination Suite, and Software Manager stopped listing them. Dropping needs the row's own word.
  const pastIds = new Set(projectRows.filter((r) => plainText(r.properties["Publish Status"]) === "Past — do not register")
    .map((r) => plainText(r.properties["Registry ID"]).trim()).filter(Boolean));
  for (const a of registry.apps || []) {
    if (kept.some((k) => k.id === a.id) || pastIds.has(a.id)) continue;
    const v = String(a.vault_path || "").replace(/\/?$/, "/");
    if (v !== "/" && fs.existsSync(path.join(vaultDir, v, "app-manifest.json"))) {
      kept.push({ id: a.id, vault: v, name: a.id });
      console.log(`  registry KEEP: ${a.id} — no Projects row seen with a Vault Path, manifest still at ${v}`);
    }
  }
  const keptIds = new Set(kept.map((k) => k.id));
  const newApps = [];
  for (const id of currentIds) if (keptIds.has(id)) newApps.push(currentMap.get(id));
  for (const k of kept) {
    if (!currentIds.includes(k.id)) {
      newApps.push({ id: k.id, manifest_path: k.vault + "app-manifest.json", vault_path: k.vault });
    }
  }
  if (sourceVersioned) {
    // The registry keeps the registration record too: the registrar decides from it, so a merge-train edit of the
    // app's manifest can never make it register the same release again.
    const e = newApps.find((a) => a.id === slug);
    if (e) newApps[newApps.indexOf(e)] = { ...e, registered: { version, tag } };
  }
  const newRegistry = { apps: newApps, protocol: "app-library/1.0", updated: today };
  const registryText = JSON.stringify(newRegistry, null, 0) + "\n";
  const registryChanged = registryText !== (fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8") : "");
  if (registryChanged && !dryRun) fs.writeFileSync(registryPath, registryText);
  const added = newApps.map((a) => a.id).filter((id) => !currentIds.includes(id));
  const removed = currentIds.filter((id) => !keptIds.has(id));
  console.log(`  registry: ${kept.length} apps, added [${added.join(", ")}], removed [${removed.join(", ")}]${registryChanged ? "" : " (unchanged)"}`);
  for (const s of skipped) console.log(`  registry SKIP: ${s}`);

  console.log(dryRun ? "DRY RUN done — nothing was written." : "Register done.");
}

main().catch((e) => {
  console.error(`register.js FAILED: ${e.message}`);
  process.exit(1);
});
