"use strict";
require("../../../scripts/link-earlier.js").main().catch((e) => { console.log(`::error title=link-earlier::${e.message}`); process.exit(1); });
