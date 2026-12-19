#!/usr/bin/env node
// Drift check: compare the three tracking surfaces and report gaps.
//   registry (AI-Vault programs/software-registry.json, derived from Notion)
//   Notion Projects rows (Registry ID is the key)
//   Notion Apps rows (Name is the key) + their download links vs the public release
// Read-only. Writes drift-report.md and exits 1 when gaps exist.
// Env: NOTION_TOKEN, VAULT_DIR (default "vault"), PROJECTS_DB_ID, APPS_DB_ID,
//   GITHUB_TOKEN (optional, raises the GitHub API rate limit),
//   OUTPUT (default "drift-report.md").

const fs = require("fs");
const path = require("path");
const { checkLive, httpGet, webException } = require("./web");

const NOTION_VERSION = "2022-06-28";
const PROJECTS_DB = process.env.PROJECTS_DB_ID || "a82389c5-a5a5-40a5-a165-3031ee325189";
const APPS_DB = process.env.APPS_DB_ID || "429a6f3f-cca7-81ed-9e24-d9dc1be52910";

function plainText(prop) {
  if (!prop) return "";
  if (prop.type === "title" || prop.type === "rich_text") {
    return (prop[prop.type] || []).map((t) => t.plain_text || "").join("");
  }
  if (prop.type === "select") return (prop.select && prop.select.name) || "";
  if (prop.type === "url") return prop.url || "";
  return "";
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

async function queryDatabase(dbId) {
  const rows = [];
  let cursor = undefined;
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const data = await notion(`/databases/${dbId}/query`, "POST", body);
    rows.push(...(data.results || []));
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return rows;
}

async function releaseAssets(publicRepo, version) {
  // Returns [{name, url}] for tag v<version>, or null when there is no such release.
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${publicRepo}/releases/tags/v${version}`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub releases API -> ${res.status} for ${publicRepo} v${version}`);
  const data = await res.json();
  return (data.assets || []).map((a) => ({
    name: a.name,
    url: `https://github.com/${publicRepo}/releases/download/v${version}/${a.name}`,
  }));
}

async function main() {
  if (!process.env.NOTION_TOKEN) throw new Error("Missing required env NOTION_TOKEN");
  const vaultDir = process.env.VAULT_DIR || "vault";
  const outFile = process.env.OUTPUT || "drift-report.md";
  const gaps = [];
  const notes = [];
  const noWeb = [];        // apps that have not shipped their web version yet (listed, not drift)
  let webScope = "on";     // one check per app; a 403/429 stops the web checks for this audit (human-paced)

  const registry = JSON.parse(fs.readFileSync(path.join(vaultDir, "programs/software-registry.json"), "utf8"));
  const projectRows = await queryDatabase(PROJECTS_DB);
  const appRows = await queryDatabase(APPS_DB);
  const projectsById = new Map();
  for (const r of projectRows) {
    const rid = plainText(r.properties["Registry ID"]).trim();
    if (rid) projectsById.set(rid, r);
  }
  const appsByName = new Map();
  for (const r of appRows) {
    const name = plainText(r.properties["Name"]).trim();
    if (name) appsByName.set(name, r);
  }

  for (const app of registry.apps || []) {
    const manifestPath = path.join(vaultDir, app.manifest_path);
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch { /* missing */ }
    if (!manifest) {
      gaps.push(`**${app.id}**: registry points at ${app.manifest_path} but the manifest is missing.`);
      continue;
    }
    const name = manifest.name || app.id;
    const version = manifest.version || "";
    // Web version (Web Version Standard): a listed web.url must answer with the app. Missing ones are listed apart.
    if (manifest.web?.url) {
      if (webScope === "on") {
        const live = await checkLive(async (u) => { const r = await httpGet(u); if (r.status === 403 || r.status === 429) webScope = `stopped at ${app.id} (HTTP ${r.status})`; return r; }, manifest.web.url, { title: name });
        if (!live.ok && webScope === "on") gaps.push(`**${name}**: web version ${manifest.web.url} is not live: ${live.words}.`);
      }
    } else if (String(manifest.status || "").toLowerCase() !== "retired" && !webException(manifest)) noWeb.push(app.id);
    const prows = projectsById.get(app.id);
    if (!prows) {
      gaps.push(`**${name}** (${app.id}): in the registry but no Projects row has Registry ID ${app.id}.`);
    } else {
      const pv = plainText(prows.properties["Version"]);
      if (pv && pv !== version) gaps.push(`**${name}**: Projects row version ${pv} != manifest version ${version}.`);
      if (!pv) gaps.push(`**${name}**: Projects row has no Version set (manifest says ${version}).`);
    }
    const arow = appsByName.get(name);
    if (!arow) {
      gaps.push(`**${name}**: in the registry but no Apps row with that Name.`);
      continue;
    }
    const av = plainText(arow.properties["Version"]);
    if (av && av !== version) gaps.push(`**${name}**: Apps row version ${av} != manifest version ${version}.`);
    if (!av) gaps.push(`**${name}**: Apps row has no Version set (manifest says ${version}).`);
    // Download links vs the public release.
    const publicRepo = manifest.public_repo || "";
    const platforms = manifest.platforms || [];
    if (publicRepo && version) {
      let assets = null;
      try {
        assets = await releaseAssets(publicRepo, version);
      } catch (e) {
        notes.push(`**${name}**: could not check the public release (${e.message}).`);
      }
      if (assets === null) {
        if (plainText(prows?.properties["Publish Status"]) === "Public build live") {
          gaps.push(`**${name}**: Projects says "Public build live" but no release v${version} exists in ${publicRepo}.`);
        }
      } else {
        for (const [platform, prop, ext] of [["windows", "Download Windows", ".exe"], ["macos", "Download Mac", ".dmg"]]) {
          if (!platforms.includes(platform)) continue;
          const asset = assets.find((a) => a.name.endsWith(ext));
          if (!asset) { notes.push(`**${name}**: release v${version} has no ${ext} asset.`); continue; }
          const rowUrl = plainText(arow.properties[prop]);
          if (!rowUrl) gaps.push(`**${name}**: Apps row ${prop} is empty, but the release has ${asset.name}. Set it to ${asset.url}`);
          else if (rowUrl !== asset.url) gaps.push(`**${name}**: Apps row ${prop} is ${rowUrl}, expected ${asset.url}`);
        }
      }
    }
  }

  // Reverse checks: rows with no registry entry.
  const registryIds = new Set((registry.apps || []).map((a) => a.id));
  for (const [rid, r] of projectsById) {
    if (registryIds.has(rid)) continue;
    const vault = plainText(r.properties["Vault Path"]).trim();
    const manifestMissing = !vault || !fs.existsSync(path.join(vaultDir, vault, "app-manifest.json"));
    gaps.push(manifestMissing
      ? `**${plainText(r.properties["Name"]) || rid}**: Projects row has Registry ID ${rid} but no manifest at ${vault || "(no Vault Path)"}app-manifest.json, so the sync skips it.`
      : `**${plainText(r.properties["Name"]) || rid}**: Projects row has Registry ID ${rid} and a manifest, but no registry entry — re-run register/sync.`);
  }
  const manifestNames = new Set();
  for (const app of registry.apps || []) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(vaultDir, app.manifest_path), "utf8"));
      if (m.name) manifestNames.add(m.name);
    } catch { /* already reported */ }
  }
  for (const [name] of appsByName) {
    if (!manifestNames.has(name)) gaps.push(`**${name}**: Apps row exists but no registered manifest has that name.`);
  }

  if (noWeb.length) notes.push(`Web versions not shipped yet (${noWeb.length}, Web Version Standard: each ships in its next update): ${noWeb.join(", ")}.`);
  if (webScope !== "on") notes.push(`Web URL checks ${webScope}; the rest wait for the next audit.`);
  const lines = [
    "# Drift report",
    "",
    `Checked ${(registry.apps || []).length} registry apps, ${projectRows.length} Projects rows, ${appRows.length} Apps rows.`,
    "",
  ];
  if (gaps.length === 0) {
    lines.push("No drift. Registry, Projects rows and Apps rows agree.");
  } else {
    lines.push(`## Gaps (${gaps.length})`, "");
    for (const g of gaps) lines.push(`- ${g}`);
  }
  if (notes.length) {
    lines.push("", "## Notes", "");
    for (const n of notes) lines.push(`- ${n}`);
  }
  lines.push("");
  const report = lines.join("\n");
  fs.writeFileSync(outFile, report);
  console.log(report);
  if (gaps.length) {
    console.error(`drift-check.js FAILED: ${gaps.length} gap(s). See ${outFile}.`);
    process.exit(1);
  }
  console.log("drift-check.js PASS — no drift.");
}

main().catch((e) => {
  console.error(`drift-check.js FAILED: ${e.message}`);
  process.exit(1);
});
