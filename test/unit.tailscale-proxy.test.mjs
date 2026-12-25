import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { isLocalDirectRequest, startProxy } from "../lib/proxy.mjs";

const TS_HOST = "my-pc.tail1234.ts.net";
const KEY = "ProxyGuardTestKey_AbCdEf0123456789_abcdeXYZ";
const WRONG_KEY = "W".repeat(43);
const FORWARDED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "cf-connecting-ip",
  "tailscale-user-login",
];

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function request(port, { method = "GET", path: requestPath = "/", headers = {}, body } = {}) {
  const hasLength = Object.keys(headers).some((name) => name.toLowerCase() === "content-length");
  const finalHeaders = body !== undefined && !hasLength
    ? { ...headers, "content-length": String(Buffer.byteLength(body)) }
    : headers;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: requestPath, headers: finalHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function startUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    seen,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function setup(options = {}) {
  const upstream = await startUpstream();
  const port = await freePort();
  const proxy = await startProxy({ port, targetPort: upstream.port, secretKey: KEY, ...options });
  return {
    port,
    proxy,
    upstream,
    async close() {
      await proxy.close();
      await upstream.close();
    },
  };
}

function jsonBody(extra = {}) {
  return { "content-type": "application/json", ...extra };
}

test("isLocalDirectRequest rejects any forwarding header on a loopback socket", () => {
  const loopback = (headers = {}) => ({ socket: { remoteAddress: "127.0.0.1" }, headers });
  assert.equal(isLocalDirectRequest(loopback()), true);
  assert.equal(isLocalDirectRequest({ socket: { remoteAddress: "::1" }, headers: {} }), true);
  assert.equal(isLocalDirectRequest({ socket: { remoteAddress: "::ffff:127.0.0.1" }, headers: {} }), true);
  assert.equal(isLocalDirectRequest(loopback({ "user-agent": "local-doctor", authorization: "Bearer local" })), true);
  assert.equal(isLocalDirectRequest({ socket: { remoteAddress: "10.0.0.5" }, headers: {} }), false);
  assert.equal(isLocalDirectRequest({ socket: {}, headers: {} }), false);
  for (const header of [...FORWARDED_HEADERS, "cf-ray"]) {
    assert.equal(isLocalDirectRequest(loopback({ [header]: "value" })), false, header);
    assert.equal(isLocalDirectRequest(loopback({ [header]: "" })), false, `${header} empty still counts`);
  }
});

test("forwarding headers block /_proxy/stats even when Host is allowed; direct loopback still works", async () => {
  const env = await setup({ allowedHosts: [TS_HOST, `${TS_HOST}:8443`] });
  try {
    const direct = await request(env.port, { path: "/_proxy/stats" });
    assert.equal(direct.status, 200);
    assert.equal(JSON.parse(direct.body).port, env.port);

    const forwardedValues = {
      "x-forwarded-for": "203.0.113.10",
      "x-forwarded-host": TS_HOST,
      "x-forwarded-proto": "https",
      forwarded: "for=203.0.113.10;host=my-pc.tail1234.ts.net;proto=https",
      "cf-connecting-ip": "203.0.113.10",
      "tailscale-user-login": "user@example.com",
    };
    for (const header of FORWARDED_HEADERS) {
      const res = await request(env.port, { path: "/_proxy/stats", headers: { host: TS_HOST, [header]: forwardedValues[header] } });
      assert.notEqual(res.status, 200, `${header} must never read stats`);
      assert.equal(res.status, 404, `${header} with an allowed Host falls through to the key check`);
    }

    const stats = await request(env.port, { path: "/_proxy/stats", headers: { host: "evil.example", "x-forwarded-for": "1.2.3.4" } });
    assert.equal(stats.status, 403, "a wrong Host is rejected before anything else");
  } finally {
    await env.close();
  }
});

test("allowedHosts rejects a wrong public Host with 403 and lets a matching ts.net Host reach the target", async () => {
  const env = await setup({ allowedHosts: [TS_HOST, `${TS_HOST}:8443`] });
  try {
    const denied = [
      { host: "evil.example", "x-forwarded-for": "203.0.113.10" },
      { host: TS_HOST, "x-forwarded-host": "evil.example", "x-forwarded-for": "203.0.113.10" },
      { host: "evil.example", "x-forwarded-host": TS_HOST, "x-forwarded-proto": "https" },
      { host: `${TS_HOST}.evil.example`, "tailscale-user-login": "user@example.com" },
      { host: "evil.example", forwarded: "for=203.0.113.10;host=evil.example;proto=https" },
      { host: "evil.example", "cf-connecting-ip": "203.0.113.10" },
    ];
    for (const headers of denied) {
      const res = await request(env.port, {
        method: "POST",
        path: `/mcp/${KEY}`,
        headers: jsonBody(headers),
        body: "{}",
      });
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.equal(JSON.parse(res.body).error, "forbidden");
    }
    assert.equal(env.upstream.seen.length, 0, "Host-rejected calls must not reach the gateway");

    const accepted = [
      { host: TS_HOST, "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https", "tailscale-user-login": "user@example.com" },
      { host: `${TS_HOST.toUpperCase()}:8443`, "x-forwarded-for": "203.0.113.10" },
      { host: `127.0.0.1:${env.port}`, "x-forwarded-host": TS_HOST, "x-forwarded-for": "203.0.113.10" },
      { host: "localhost", "x-forwarded-host": `${TS_HOST}:443`, "x-forwarded-proto": "https" },
    ];
    for (const headers of accepted) {
      const res = await request(env.port, {
        method: "POST",
        path: `/mcp/${KEY}`,
        headers: jsonBody(headers),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(res.status, 200, JSON.stringify(headers));
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    }
    assert.equal(env.upstream.seen.length, accepted.length);
    assert.equal(env.upstream.seen[0].headers.host, `127.0.0.1:${env.upstream.port}`, "upstream Host is still rewritten");
    assert.equal(env.upstream.seen[0].headers["tailscale-user-login"], "user@example.com", "forwarded headers reach upstream");

    const forwarded = accepted[0];
    assert.equal((await request(env.port, { path: "/health", headers: forwarded })).status, 403);
    assert.equal((await request(env.port, { path: "/_proxy/stats", headers: forwarded })).status, 404);
    assert.equal((await request(env.port, { path: "/anything", headers: forwarded })).status, 404);
    assert.equal((await request(env.port, { method: "HEAD", path: `/mcp/${KEY}`, headers: forwarded })).status, 200);

    const wrongKey = await request(env.port, {
      method: "POST",
      path: `/mcp/${WRONG_KEY}`,
      headers: jsonBody(forwarded),
      body: "{}",
    });
    assert.equal(wrongKey.status, 404, "the existing key check still protects every MCP route");
    assert.equal(env.upstream.seen.length, accepted.length);
  } finally {
    await env.close();
  }
});

test("without allowedHosts relayed MCP access keeps legacy behavior while stats/control paths stay closed", async () => {
  const env = await setup();
  try {
    const headers = { host: "anything.example", "x-forwarded-for": "203.0.113.10", "x-forwarded-proto": "https" };
    const ok = await request(env.port, {
      method: "POST",
      path: `/mcp/${KEY}`,
      headers: jsonBody(headers),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(ok.status, 200);
    assert.equal(env.upstream.seen.length, 1);

    assert.equal((await request(env.port, { path: "/_proxy/stats", headers })).status, 404);
    assert.equal((await request(env.port, { path: "/health", headers })).status, 403);
    assert.equal((await request(env.port, { path: "/health" })).status, 403);
    assert.equal((await request(env.port, { method: "HEAD", path: `/mcp/${KEY}` })).status, 200);
    assert.equal((await request(env.port, { path: "/_proxy/stats" })).status, 200);
  } finally {
    await env.close();
  }
});
