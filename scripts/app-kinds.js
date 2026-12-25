// The App Library kinds Software Manager can list and install (Software-Manager core/kinds.mjs, protocol v1.0 §2 +
// brief v0.5 §5). A manifest with any other kind is listed there as "Can't check", so the registration gate refuses it
// (PeopleDex v0.1.0 shipped as "desktop-web-app" and needed a Vault fix, Dec 25 2026). Keep in step with kinds.mjs.
"use strict";
const APP_KINDS = ["windows-exe-portable", "windows-installer", "python-script", "powershell-script", "electron", "web-app", "unity-game", "godot", "static-web"];
// Code that other programs build in, never installed by itself (PerfectCore, Sound Engine Suite): not App Library apps.
const NOT_INSTALLED_KINDS = ["library", "embedded-engine"];
const isAppKind = (k) => APP_KINDS.includes(String(k || ""));
const kindOk = (k) => isAppKind(k) || NOT_INSTALLED_KINDS.includes(String(k || ""));
module.exports = { APP_KINDS, NOT_INSTALLED_KINDS, isAppKind, kindOk };
