#!/usr/bin/env node
// The Registrar step can be fine and the registration still not land: the push to AI-Vault comes after it, when the program's
// Master Board card already says "done". This puts such a card on "blocked" at once (Zee, Dec 31 2026: no silent failure).
// Env: REPORT, VAULT_DIR, OUT_DIR, STEP (what failed, in plain words), MASTER_BOARD_TOKEN, MASTER_BOARD_URL.
"use strict";
const fs = require("fs");
const path = require("path");
const { tellStuck } = require("./registrar");

async function main(e = process.env) {
  let rep; try { rep = JSON.parse(fs.readFileSync(e.REPORT || "registrar-report.json", "utf8")); } catch { console.log("No registrar report."); return; }
  const failed = (rep.registered || []).filter((r) => !r.dry).map((r) => ({ id: r.id, version: r.version, tag: r.tag, step: e.STEP || "its registration was not saved" }));
  let registry = { apps: [] }; try { registry = JSON.parse(fs.readFileSync(path.join(e.VAULT_DIR || "vault", "programs/software-registry.json"), "utf8")); } catch { /* ids will do */ }
  await tellStuck(failed, { registry, vault: e.VAULT_DIR || "vault", outDir: e.OUT_DIR || "out" });
}
if (require.main === module) main().catch((err) => { console.log(`::error::${err.message}`); process.exit(1); });
