const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { tailnetOf, tellComputers } = require("../scripts/await-registration.js");

test("tell: only this computer's own Tailscale addresses", () => {
  const v4 = (address, internal = false) => ({ family: "IPv4", address, internal });
  assert.deepStrictEqual(tailnetOf({ lo: [v4("127.0.0.1", true)], eth: [v4("192.168.1.5"), v4("100.63.0.1"), v4("100.128.0.1")], ts: [v4("100.101.2.3"), { family: "IPv6", address: "fd7a::1" }], none: undefined }), ["100.101.2.3"]);
});
test("tell: it says how new the list is and nothing else", async () => {
  const got = []; const srv = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { got.push([q.method, q.url, q.headers["content-type"], q.headers.origin, JSON.parse(b)]); r.end("{}"); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  assert.strictEqual(await tellComputers("2027-01-01T02:26:51.317Z", { ips: ["127.0.0.1"], port: srv.address().port }), "told"); srv.close();
  assert.deepStrictEqual(got, [["POST", "/news/v1/list", "application/json", undefined, { v: 1, at: "2027-01-01T02:26:51.317Z", pass: true }]]);
});
test("tell: nobody there, an older Software Manager or no Tailscale never fails a release", async () => {
  assert.match(await tellComputers("x", { ips: [] }), /no Tailscale/);
  assert.match(await tellComputers("x", { ips: ["100.101.2.3"], fetchFn: async () => { throw new Error("ECONNREFUSED"); } }), /not open/);
  assert.match(await tellComputers("x", { ips: ["100.101.2.3"], fetchFn: async () => ({ ok: false, status: 404 }) }), /answered 404/);
});
