// Preloaded with `node --require tests/fake-notion.js`: answers register.js / gate.js Notion calls from a JSON file
// (FAKE_NOTION_STATE) instead of api.notion.com. Only what those scripts use: database query, page create, page patch.
"use strict";
const fs = require("node:fs");
const file = process.env.FAKE_NOTION_STATE;
const load = () => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (s) => fs.writeFileSync(file, JSON.stringify(s, null, 1));
// Notion returns typed property values; the scripts read title/rich_text plain_text, select.name, url, date.start.
function typed(v) {
  if (v.title) return { type: "title", title: v.title.map((t) => ({ plain_text: t.text.content })) };
  if (v.rich_text) return { type: "rich_text", rich_text: v.rich_text.map((t) => ({ plain_text: t.text.content })) };
  if ("select" in v) return { type: "select", select: v.select };
  if ("url" in v) return { type: "url", url: v.url };
  if (v.date) return { type: "date", date: v.date };
  return v;
}
const text = (p) => (p?.title || p?.rich_text || []).map((t) => t.plain_text).join("");
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname !== "api.notion.com") throw new Error(`fake-notion: unexpected fetch ${url}`);
  const s = load(), body = opts.body ? JSON.parse(opts.body) : {};
  const reply = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
  let m;
  if ((m = /^\/v1\/databases\/([^/]+)\/query$/.exec(u.pathname))) {
    let rows = s.pages.filter((p) => p.db === m[1]);
    if (body.filter?.title?.equals) rows = rows.filter((p) => text(p.properties[body.filter.property]) === body.filter.title.equals);
    return reply({ results: rows, has_more: false });
  }
  if (u.pathname === "/v1/pages" && opts.method === "POST") {
    const p = { id: `page-${s.pages.length + 1}`, db: body.parent.database_id, properties: {} };
    for (const [k, v] of Object.entries(body.properties)) p.properties[k] = typed(v);
    s.pages.push(p); save(s); return reply(p);
  }
  if ((m = /^\/v1\/pages\/([^/]+)$/.exec(u.pathname)) && opts.method === "PATCH") {
    const p = s.pages.find((x) => x.id === m[1]);
    for (const [k, v] of Object.entries(body.properties)) p.properties[k] = typed(v);
    save(s); return reply(p);
  }
  throw new Error(`fake-notion: unhandled ${opts.method} ${u.pathname}`);
};
