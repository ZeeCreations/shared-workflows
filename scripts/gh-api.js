// gh-api — one GitHub REST client for the pipeline scripts (GitHub App brief, Zee Dec 13 2026).
//
// Why: on Dec 13 the Batcave v0.5.0 release sat for hours on "HTTP 403": the releases token's account was over its
// 5,000-calls-an-hour limit, and the scripts failed at once with no words on why or until when. Here:
//   - Rate limit (403/429 with x-ratelimit-remaining 0, or retry-after): wait until the reset when it is close
//     (RATE_WAIT_MAX_S, default 15 min), else fail with the reset time in plain words. Never a bare "HTTP 403".
//   - Network errors and 5xx: retry with backoff (2, 4, 8, 16 s).
//   - Uploads: plain https with a time limit scaled to the size (fetch() gives up after 5 minutes without a reply,
//     which a big installer on a home upload passes), retried; a half upload GitHub left in state "starter" is
//     removed before the retry (it holds the name).
//   - Every reply's rate-limit headers are kept: rateLine() says how many calls are left and when it resets.
"use strict";
const https = require("node:https");
const crypto = require("node:crypto");

const API = "https://api.github.com";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function client(token, opts = {}) {
  const fetchFn = opts.fetch || fetch;
  const backoff = opts.backoffMs || [2000, 4000, 8000, 16000];
  const waitMax = Number(opts.rateWaitMaxS ?? process.env.RATE_WAIT_MAX_S ?? 900) * 1000;
  const log = opts.log || ((s) => console.log(s));
  const now = opts.now || (() => Date.now());
  const wait = opts.sleep || sleep;
  const rate = { limit: null, remaining: null, reset: null, used: null, resource: null, calls: 0, waits: 0 };
  const headers = (extra = {}) => ({ Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "zee-pipeline", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

  function keep(h) {
    const g = (k) => (typeof h.get === "function" ? h.get(k) : h[k]);
    if (g("x-ratelimit-limit") != null) {
      rate.limit = Number(g("x-ratelimit-limit")); rate.remaining = Number(g("x-ratelimit-remaining"));
      rate.reset = Number(g("x-ratelimit-reset")); rate.used = Number(g("x-ratelimit-used")); rate.resource = g("x-ratelimit-resource") || rate.resource;
    }
  }
  /** How long to wait before a retry, or null when it is not a rate limit. */
  function limitWait(status, h, text) {
    const g = (k) => (typeof h.get === "function" ? h.get(k) : h[k]);
    if (status !== 403 && status !== 429) return null;
    const ra = g("retry-after");
    if (ra != null) return Number(ra) * 1000;
    if (g("x-ratelimit-remaining") === "0") return Math.max(0, Number(g("x-ratelimit-reset")) * 1000 - now()) + 1000;
    if (/rate limit/i.test(text || "")) return 60000; // secondary limit without retry-after: GitHub asks for at least a minute
    return null;
  }
  const resetWords = () => (rate.reset ? new Date(rate.reset * 1000).toISOString().replace(/\.\d+Z$/, "Z") : "unknown");

  async function request(method, url, { body, headers: extra, raw = false, redirect = "follow" } = {}) {
    const full = url.startsWith("http") ? url : API + url;
    for (let attempt = 0; ; attempt++) {
      let res, text = "", buf = null;
      try {
        rate.calls++;
        res = await fetchFn(full, { method, headers: headers(extra), body: body === undefined ? undefined : Buffer.isBuffer(body) || typeof body === "string" ? body : JSON.stringify(body), redirect });
        if (raw && res.ok) buf = Buffer.from(await res.arrayBuffer()); else text = await res.text();
      } catch (err) {
        if (attempt < backoff.length) { log(`network error on ${method} ${full} (${err.message}); retry in ${backoff[attempt] / 1000} s`); await wait(backoff[attempt]); continue; }
        throw new Error(`${method} ${full}: network error after ${attempt + 1} tries (${err.message})`);
      }
      keep(res.headers);
      const lw = limitWait(res.status, res.headers, text);
      if (lw != null) {
        if (lw > waitMax || attempt >= 6) throw new Error(`GitHub rate limit for this token: ${rate.remaining ?? "?"} of ${rate.limit ?? "?"} calls left, resets ${resetWords()}. (${method} ${full}, HTTP ${res.status})`);
        rate.waits++;
        log(`rate limit (HTTP ${res.status}); waiting ${Math.ceil(lw / 1000)} s until ${resetWords()}`);
        await wait(lw); continue;
      }
      if (res.status >= 500 && attempt < backoff.length) { log(`HTTP ${res.status} on ${method} ${full}; retry in ${backoff[attempt] / 1000} s`); await wait(backoff[attempt]); continue; }
      let json = null;
      if (!buf) { try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ } }
      return { status: res.status, json, text, buf, headers: res.headers };
    }
  }

  /** Every page of a list endpoint (per_page=100). */
  async function all(url, max = 20) {
    const out = [];
    for (let p = 1; p <= max; p++) {
      const r = await request("GET", `${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${p}`);
      if (r.status !== 200) return { status: r.status, items: out, text: r.text };
      out.push(...r.json);
      if (r.json.length < 100) break;
    }
    return { status: 200, items: out };
  }

  /** Upload one release asset. rel = the release object (upload_url, id); repo = owner/name. */
  async function upload(repo, rel, name, buf, type = "application/octet-stream", { attempts = 4, post = httpsPost } = {}) {
    const url = `${rel.upload_url.replace(/\{.*\}$/, "")}?name=${encodeURIComponent(name)}`;
    const limitMs = 120000 + Math.ceil(buf.length / (256 * 1024)) * 1000; // 2 min + 1 s per 256 KB (a crawling upload is retried)
    for (let a = 1; ; a++) {
      let r;
      try { rate.calls++; r = await post(url, headers({ "Content-Type": type, "Content-Length": buf.length }), buf, limitMs); } catch (err) { r = { status: 0, text: err.message }; }
      if (r.headers) keep(r.headers);
      if (r.status === 201) {
        if (r.json?.digest && r.json.digest !== `sha256:${sha256(buf)}`) throw new Error(`${name}: GitHub's SHA-256 after upload is ${r.json.digest}, not sha256:${sha256(buf)}`);
        return r.json;
      }
      const lw = r.headers ? limitWait(r.status, r.headers, r.text) : null;
      if (a >= attempts && lw == null) throw new Error(`Upload of ${name} failed (HTTP ${r.status}): ${String(r.text).slice(0, 200)}`);
      if (lw != null) {
        if (lw > waitMax) throw new Error(`GitHub rate limit for this token: ${rate.remaining ?? "?"} of ${rate.limit ?? "?"} left, resets ${resetWords()} (upload ${name}).`);
        rate.waits++; log(`rate limit on upload ${name}; waiting ${Math.ceil(lw / 1000)} s`); await wait(lw);
      } else { log(`upload ${name} try ${a} failed (HTTP ${r.status}: ${String(r.text).slice(0, 120)}); retry`); await wait(backoff[Math.min(a - 1, backoff.length - 1)]); }
      // A cut-off try leaves the name taken (state "starter" or a 422 "already_exists"): free it.
      const list = await all(`/repos/${repo}/releases/${rel.id}/assets`);
      const left = list.items.find((x) => x.name === name);
      if (left && left.state === "uploaded" && left.digest === `sha256:${sha256(buf)}`) return left;
      if (left) await request("DELETE", `/repos/${repo}/releases/assets/${left.id}`);
    }
  }

  function rateLine() {
    if (rate.limit == null) return `GitHub API: ${rate.calls} calls, no rate-limit headers seen.`;
    return `GitHub API rate limit (${rate.resource || "core"}): ${rate.remaining} of ${rate.limit} left, resets ${resetWords()}; ${rate.calls} calls this run, ${rate.waits} waits.`;
  }
  return { request, all, upload, rate, rateLine, limitWait };
}

function httpsPost(url, headers, buf, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(url), { method: "POST", headers }, (res) => {
      const parts = []; res.on("data", (d) => parts.push(d));
      res.on("end", () => { const text = Buffer.concat(parts).toString(); let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text, headers: res.headers }); });
    });
    const t = setTimeout(() => req.destroy(new Error(`not done in ${Math.round(timeoutMs / 1000)} s (crawling)`)), timeoutMs);
    req.on("close", () => clearTimeout(t));
    req.on("error", reject);
    req.end(buf);
  });
}

module.exports = { client, sha256, httpsPost, API };
