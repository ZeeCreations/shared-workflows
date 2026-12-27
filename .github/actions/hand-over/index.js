"use strict";
require("../../../scripts/hand-over.js").main().catch((e) => { console.log(`::error title=hand-over::${e.message}`); process.exit(1); });
