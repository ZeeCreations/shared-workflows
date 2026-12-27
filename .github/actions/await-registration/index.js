"use strict";
process.env.VERSION_FROM_COMMIT = "1"; // no checkout: a package.json in the workspace is an older job's
require("../../../scripts/await-registration.js").main().catch((e) => { console.log(`::error title=Await registration::${e.message}`); process.exit(1); });
