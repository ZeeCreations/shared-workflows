"use strict";
// The test folders machine-care may remove. To add one: name the script that makes it, and list everything that script
// can put directly inside. A folder that holds anything else is left alone and reported.
// On Dec 24 2026 these held about 44 GB of the Mac's disk: each kid17-upd and wah-upd folder is two full copies of an app.
const APP_COPIES = /^(install|next|next\.app|KiD\.17\.app|Web AI Hub\.app|data|data-refuse-\d+|\.DS_Store)$/;
module.exports = [
  { prefix: "kid17-upd-", by: "KiD17 scripts/ci-update-test.js", holds: APP_COPIES },
  { prefix: "wah-upd-", by: "Web-AI-Hub scripts/ci-update-test.js", holds: APP_COPIES },
  { prefix: "cp-smoke-", by: "ControlPerfect scripts/ci-desktop-smoke.js", holds: /^(dist|selftest\.json|home|\.DS_Store)$/ },
  { prefix: "ps-su-", by: "Perfect-Suite tests/e2e/self-update-test.ts", holds: /^(Programs|data|release|release-away|builds|\.DS_Store)$/ },
  { prefix: "ps-ut-", by: "Perfect-Suite tests/e2e/update-test.ts", holds: /^(Programs|data|release|marker\.json|\.DS_Store)$/ },
  // Copies of app files on their way to a release; the build they came from is not touched.
  { prefix: "feed-", by: "scripts/publish-release.js of KiD17 and Web-AI-Hub", holds: /^(f-[0-9a-f]{64}|update-manifest-[a-z0-9]+-[a-z0-9]+\.json|\.DS_Store)$/ },
  // An update SchoolOfLife downloaded: 0.3 GB each, never taken away. The name ends in the
  // number of the app's process. While that runs, a downloaded update may wait for a quiet moment: a week. Only that process knows
  // of the folder, so once it has ended, the usual 7 quiet hours are enough (Jan 1 2027: 37 of them, and the Mac had 1.9 GB free).
  { prefix: "SchoolOfLife-update-", ending: /^\d+\.\d+\.\d+-\d+$/, restDays: 7, whileRuns: /-(\d+)$/, by: "SchoolOfLife desktop/update.js", holds: /^(blobs|update\.json|updater\.log|SchoolOfLife Updater(\.exe)?)$/i },
  // Software Manager's unit tests never take their folders away, and its Mac job has no job-temp: 20 GB on the Mac (Jan 1 2027).
  { prefix: "in-place-", by: "Software-Manager tests/unit/in-place.test.mjs", holds: /^(Programs|lib|cache|state\.json|\.DS_Store)$/ },
  { prefix: "hold-real-", by: "Software-Manager tests/unit/runner-hold.test.mjs", holds: /^(bin|ticks\.txt|other\.txt|\.DS_Store)$/ },
];
