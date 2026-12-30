"use strict";
// Sandbox check: why a test against the test Notion workspace can't work, before it runs. The log is public, so it says only
// what Notion answered and how many databases there are, never a name, an id or any of the key.

/** What the key reaches. Throws, with who fixes it, when no app's test could pass. */
async function look(token, fetchImpl = fetch) {
  token = token.trim(); // as the apps do
  const dbs = [];
  for (let cursor, page = 0; ; page++) {
    const r = await fetchImpl("https://api.notion.com/v1/search", { method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${token}`, "notion-version": "2026-03-11", "content-type": "application/json" },
      body: JSON.stringify({ filter: { property: "object", value: "data_source" }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }) });
    if (r.status === 401) throw new Error(`Notion does not accept NOTION_TEST_TOKEN. ${/^(ntn_|secret_)[A-Za-z0-9]+$/.test(token) ? "It is written like a Notion key, so it is an old one, a deleted one or not copied to the end." : "It is not written like a Notion key (ntn_...), so something else was pasted, or something around it."} Owner: Muse.`);
    if (r.status !== 200) throw new Error(`Notion did not say what NOTION_TEST_TOKEN reaches (HTTP ${r.status}).`);
    const body = await r.json();
    if (!Array.isArray(body.results)) throw new Error("Notion's answer was not understood.");
    dbs.push(...body.results);
    if (!body.has_more) break;
    if (!body.next_cursor || page >= 20) throw new Error("Notion's list did not end.");
    cursor = body.next_cursor;
  }
  const title = (d) => (d.title || []).map((t) => t.plain_text || "").join("");
  const sandbox = dbs.filter((d) => /sandbox/i.test(title(d))).length, other = dbs.length - sandbox;
  if (!dbs.length) throw new Error("Notion accepts NOTION_TEST_TOKEN, but no database is shared with it. Owner: Muse, who connects the test databases to it in Notion.");
  if (!sandbox) throw new Error(`Notion accepts NOTION_TEST_TOKEN, but none of its ${dbs.length} databases has "Sandbox" in its title, so they may be real ones and no test touches them. Owner: Muse.`);
  return { sandbox, other };
}

module.exports = { look };
if (require.main === module) look(process.env.NOTION_TEST_TOKEN || "").then(
  (n) => console.log(`NOTION_TEST_TOKEN works: ${n.sandbox} databases named as a sandbox${n.other ? `, and ${n.other} that are not` : ""}`),
  (e) => { console.log(`::error::${e.message}`); process.exit(1); });
