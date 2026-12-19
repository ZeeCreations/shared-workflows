# Web version: Firebase Hosting template (Web Version Standard, Zee Dec 18 2026)

One Hosting **site per app** in the shared StarNet Firebase project `gen-lang-client-0776257298`. Never a new Firebase
project, never a token in an app repo. Reference app: ZeeCreations/GearPerfect 0.2.0 (`firebase.json`, `.firebaserc`,
`tools/pack-web.mjs`, the `web` job in `.github/workflows/build.yml`).

## In the app repo

1. `firebase.json` from this folder, `site` = the app's slug (the address becomes `https://<slug>.web.app`),
   `public` = the folder the web build writes. `.firebaserc`: `{ "projects": { "default": "gen-lang-client-0776257298" } }`.
2. The web build writes `index.html` with `<title>` = the real app name and a `version.json` with
   `{ "version": "<the release version>" }` (the gate reads both back from the live site).
3. The release workflow builds and tests the web face, then stages two files next to the installers (they go public
   with the release like everything else):
   - `<App>-<version>-web.zip`: the web build's files at the zip's root.
   - `web-manifest.json`:
     ```json
     { "format": "ps-web/1", "app": "<slug>", "name": "<App>", "version": "<version>", "kind": "full",
       "firebase": { "project": "gen-lang-client-0776257298", "site": "<slug>" },
       "url": "https://<slug>.web.app", "expect": { "title": "<App>" },
       "zip": { "name": "<App>-<version>-web.zip", "size": 0, "sha256": "…" },
       "hosting": { "headers": [ … ], "trailingSlash": true, "cleanUrls": false },
       "files": [ { "path": "index.html", "size": 0, "sha256": "…" } ] }
     ```
   `stage-ready.json` lists `web-manifest.json` under `last`.

## What the pipeline does (no manual step)

The registrar (`public-registry.yml`) sees the new public release, and before registering it:
checks `web-manifest.json` (this app, this version, the StarNet project, the site's own address), downloads the zip
(size + SHA-256, then every file's SHA-256), makes the Hosting site if it does not exist, deploys with firebase-tools
(org secret `FIREBASE_SERVICE_ACCOUNT`), and reads the live site back: HTTP 200, the app name in the title,
`version.json` = this version, not a Firebase placeholder. Only then it writes the manifest field
`web: { kind, url, status: "live", verified, version }` and `platforms` + `"web"`, registers, and runs the gate, which
checks the field and the live site again. A web build that does not go live means no registration, so the app's
`await-registration` job fails the release. The daily drift audit checks every listed `web.url`.
