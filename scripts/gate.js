#!/usr/bin/env node
// Verify registration after the register step: manifest + registry +
// Notion Projects row + Notion Apps row must all reflect this version.
// Read-only. Exits 1 with a clear message on the first failure set.
// Env: APP_SLUG, PLATFORM, ASSET_NAME (may contain {version}), NOTION_TOKEN,
//   VAULT_DIR (default "vault"), PROJECTS_DB_ID, APPS_DB_ID, EXTRA_ASSETS (more installers, manifest links only).

const fs = require("fs");
const path = require("path");
const { assetList, checkDownloads } = require("./manifest-downloads");
const { WEB_MANIFEST, checkLive, httpGet, webFieldChecks, webRequired } = require("./web");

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
  const downloadUrl = `https://github.com/${releasesRepo}/releases/download/v${version}/${asset}`;
  const downloadProp = platform === "windows" ? "Download Windows" : "Download Mac";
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
  if (manifest) check(manifest.version === version, "manifest version", `manifest=${manifest.version} expected=${version}`);
  if (manifest && releasesRepo) check(manifest.public_repo === releasesRepo, "manifest public_repo", `manifest=${manifest.public_repo} expected=${releasesRepo}`);
  // Download links + checksum file names must be this version's (a stale link = the old installer).
  for (const r of checkDownloads(manifest, { releasesRepo, version, assets: assetList(assetPattern, process.env.EXTRA_ASSETS, version) })) check(r.ok, r.label, r.detail);

  // Web version (Web Version Standard, Zee Dec 18 2026): a release that carries a web build, an app whose manifest
  // lists one, or (WEB_GATE_ALL=true) every release must have the manifest web field AND a live site: HTTP 200, the
  // real app name in the page title, version.json = this version. A dead or placeholder site fails like a missing
  // manifest. Retired apps and a named exception are exempt.
  if (manifest) {
    let releaseWeb = false;
    if (releasesRepo) { try { releaseWeb = (await httpGet(`https://github.com/${releasesRepo}/releases/download/v${version}/${WEB_MANIFEST}`)).status === 200; } catch { /* unreachable: decided by the manifest */ } }
    const need = webRequired(manifest, { releaseWeb, allApps: process.env.WEB_GATE_ALL === "true" });
    console.log(`web version: ${need.required ? "required" : "not required"} (${need.why})`);
    if (need.required) {
      for (const r of webFieldChecks(manifest, version)) check(r.ok, r.label, r.detail);
      if (manifest.web?.url) { const live = await checkLive(httpGet, manifest.web.url, { title: appName, version }); check(live.ok, "web version live", live.words); }
    }
  }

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
    check(plainText(appRow.properties[downloadProp]) === downloadUrl, `Apps row ${downloadProp}`,
      `row=${plainText(appRow.properties[downloadProp]) || "(empty)"} expected=${downloadUrl}`);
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
