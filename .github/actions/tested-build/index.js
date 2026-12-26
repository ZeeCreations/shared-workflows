"use strict";
require("../../../scripts/tested-build.js").main().catch((e) => { console.log(`::error title=tested-build::${e.message}`); process.exit(1); });
