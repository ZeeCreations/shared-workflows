#!/usr/bin/env node
// Verify registration after the register step: manifest + registry +
// Notion Projects row + Notion Apps row must all reflect this version.
// Read-only. Exits 1 with a clear message on the first failure set.
// Env: APP_SLUG, PLATFORM, ASSET_NAME (may contain {version}), NOTION_TOKEN,
//   VAULT_DIR (default "vault"), PROJECTS_DB_ID, APPS_DB_ID, EXTRA_ASSETS (more installers, manifest links only),
//   TAG (release tag, default v<version>), SOURCE_VERSIONED ("true": the app's repo bumps manifest.version ahead of
//   its builds, so the read-back checks manifest.registered + the registry's registered record instead; register.js).

const fs = require("fs");
const path = require("path");
const { assetList, checkDownloads, releaseUrls, downloadKey } = require("./manifest-downloads");
const { APP_KINDS, NOT_INSTALLED_KINDS, kindOk } = require("./app-kinds");

const NOTION_VERSION = "2022-06-28";
const PROJECTS_DB = process.env.PROJECTS_DB_ID || "a82389c5-a5a5-40a5-a165-3031ee325189";
const APPS_DB = process.env.APPS_DB_ID || "429a6f3f-cca7-81ed-9e24-d9dc1be52910";

function env(name, required) {
  const v = (process.env[name] || "").trim();
  if (required && !v) throw new Error(`Missing required env ${name}`);
  return v;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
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
  return "";
}

async function main() {
  const slug = env("APP_SLUG", true);
  const platform = env("PLATFORM", true);
  const assetPattern = env("ASSET_NAME", true);
  const vaultDir = process.env.VAULT_DIR || "vault";
  if (!process.env.NOTION_TOKEN) throw new Error("Missing required env NOTION_TOKEN");
  const pkg = readJson("package.json");
  const host = readJson("host.config.json");
  const version = pkg.version || "";
  const appName = host.appName || pkg.productName || pkg.name || slug;
  const releasesRepo = host.releasesRepo || "";
  const asset = assetPattern.replaceAll("{version}", version);
  const tag = env("TAG") || `v${version}`;
  const sourceVersioned = process.env.SOURCE_VERSIONED === "true";
  const downloadUrl = releaseUrls(releasesRepo, version, tag).file(asset);
  const downloadProp = platform === "windows" ? "Download Windows" : platform === "macos" ? "Download Mac" : null;
  const webUrl = /^https:\/\//.test(process.env.WEB_URL || "") ? process.env.WEB_URL : "";
  const failures = [];
  const check = (ok, label, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failures.push(label);
  };

  // Manifest + registry (local vault checkout). The manifest is the one the registry points at:
  // that is the file Software Manager reads, so a fresh copy anywhere else does not count.
  let registry = { apps: [] };
  try {
    registry = readJson(path.join(vaultDir, "programs/software-registry.json"));
  } catch { /* missing */ }
  const entry = (registry.apps || []).find((a) => a.id === slug);
  check(!!entry, "registry entry", `slug=${slug}`);
  const manifestRel = entry?.manifest_path || `${String(host.vaultPath || `programs/${slug}/`).replace(/\/?$/, "/")}app-manifest.json`;
  const manifestPath = path.join(vaultDir, manifestRel);
  let manifest = null;
  try {
    manifest = readJson(manifestPath);
  } catch { /* missing */ }
  check(!!manifest, "manifest exists", manifestPath);
  if (manifest) check(kindOk(manifest.kind), "manifest kind is a Software Manager kind", `manifest=${manifest.kind ?? "(none)"} allowed=${APP_KINDS.concat(NOT_INSTALLED_KINDS).join("|")}`);
  if (manifest && !sourceVersioned) check(manifest.version === version, "manifest version", `manifest=${manifest.version} expected=${version}`);
  if (manifest && sourceVersioned) {
    const r = manifest.registered || {};
    check(r.version === version && r.tag === tag, "manifest registered", `manifest=${r.version || "(none)"} ${r.tag || ""} expected=${version} ${tag}`);
    const k = downloadKey(asset);
    if (k) check((r.downloads || {})[k] === downloadUrl, `manifest registered.downloads.${k}`, `manifest=${(r.downloads || {})[k] || "(empty)"} expected=${downloadUrl}`);
    const mv = String(manifest.version || "").split(".").map(Number), rv = version.split(".").map(Number);
    let cmp = 0; for (let i = 0; i < Math.max(mv.length, rv.length) && !cmp; i++) cmp = Math.sign((mv[i] || 0) - (rv[i] || 0));
    check(cmp >= 0, "manifest version not behind the release", `manifest=${manifest.version} release=${version}`);
    check(entry?.registered?.version === version && entry?.registered?.tag === tag, "registry registered", `registry=${entry?.registered?.version || "(none)"} expected=${version}`);
  }
  if (manifest && webUrl && !sourceVersioned) check(manifest.web?.url === webUrl && manifest.web?.status === "live", "manifest web live", `manifest=${manifest.web?.url || "(none)"} ${manifest.web?.status || ""} expected=${webUrl} live`);
  if (manifest && releasesRepo) check(manifest.public_repo === releasesRepo, "manifest public_repo", `manifest=${manifest.public_repo} expected=${releasesRepo}`);
  // Download links + checksum file names must be this version's (a stale link = the old installer).
  if (!sourceVersioned) for (const r of checkDownloads(manifest, { releasesRepo, version, tag, assets: assetList(assetPattern, process.env.EXTRA_ASSETS, version) })) check(r.ok, r.label, r.detail);

  // Projects row
  const projectRows = await queryDatabase(PROJECTS_DB, {
    property: "Registry ID",
    rich_text: { equals: slug },
  });
  const projectRow = projectRows[0];
  check(!!projectRow, "Projects row exists", `Registry ID=${slug}`);
  if (projectRow) {
    check(plainText(projectRow.properties["Version"]) === version, "Projects row version",
      `row=${plainText(projectRow.properties["Version"])} expected=${version}`);
    check(plainText(projectRow.properties["Publish Status"]) === "Public build live", "Projects row Publish Status",
      `row=${plainText(projectRow.properties["Publish Status"])}`);
  }

  // Apps row
  const appRows = await queryDatabase(APPS_DB, {
    property: "Name",
    title: { equals: appName },
  });
  const appRow = appRows[0];
  check(!!appRow, "Apps row exists", `Name=${appName}`);
  if (appRow) {
    check(plainText(appRow.properties["Version"]) === version, "Apps row version",
      `row=${plainText(appRow.properties["Version"])} expected=${version}`);
    if (downloadProp) check(plainText(appRow.properties[downloadProp]) === downloadUrl, `Apps row ${downloadProp}`,
      `row=${plainText(appRow.properties[downloadProp]) || "(empty)"} expected=${downloadUrl}`);
    // The web face (registrar.js sets WEB_URL when the public release carries the web zip the publisher read back).
    if (webUrl) {
      check(plainText(appRow.properties["Web App"]) === "Yes", "Apps row Web App", `row=${plainText(appRow.properties["Web App"]) || "(empty)"} expected=Yes`);
      check(plainText(appRow.properties["Web App Link"]) === webUrl, "Apps row Web App Link", `row=${plainText(appRow.properties["Web App Link"]) || "(empty)"} expected=${webUrl}`);
    }
  }

  if (failures.length) {
    console.error(`gate.js FAILED: ${failures.length} check(s) failed: ${failures.join("; ")}`);
    console.error("Registration did not land. Re-run the publish workflow with publish ticked, or fix the row/manifest by hand.");
    process.exit(1);
  }
  console.log("gate.js PASS — registration verified for " + slug + " v" + version);
}

main().catch((e) => {
  console.error(`gate.js FAILED: ${e.message}`);
  process.exit(1);
});
