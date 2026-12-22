import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig, normalizeHostname, isValidHostname, detectBrowserPath, detectGemlatchDir, detectCloudflaredConfig, parseBoundedInt, MANAGED_CONFIG_MARKER } from "../lib/config.mjs";
import { blocksOnPermissionPolicy } from "../lib/dispatcher.mjs";
import http from "node:http";
import crypto from "node:crypto";
import { buildCloudflaredConfig, cloudflaredConfigMatches, downloadFile, cloudflaredRouteDnsArgs, ensureLocalAssets, inspectSetup, provisionCloudflare, parseTunnelListOutput, ensureCloudflaredProtocol, resolveDownloadUrl, parseAllowlistPresets, pickReadOnlyPreset, buildWarmupPrompt, diffToolCoverage, getDownloadStatus, warmupExpectedTools } from "../lib/bootstrap.mjs";
import { GemLatchSupervisor, staleProcessEntries, sameDirectory, gatewayPortIsOurs, proxyPortIsOurs, isStartResultOk } from "../lib/supervisor.mjs";
import { runDoctor } from "../lib/doctor.mjs";
import { resolveDelegateExitCode } from "../lib/dispatcher.mjs";
import { isLoopbackUrl, parseWindowsProxyServer, toProxyUrl, currentProxySettings, formatFetchError, redactMcpToken } from "../lib/proxy-fetch.mjs";
import { startProxy, sanitizeCandidates } from "../lib/proxy.mjs";
import { apply as applyPlugin } from "../index.js";

test("normalizeHostname strips scheme, path, whitespace and trailing dot", () => {
  assert.equal(normalizeHostname(" HTTPS://Example.COM/a?b#c "), "example.com");
  assert.equal(normalizeHostname("gemlatch.cptlu.cn."), "gemlatch.cptlu.cn");
});

test("isValidHostname requires a bare DNS name", () => {
  assert.equal(isValidHostname("gemlatch.cptlu.cn"), true);
  assert.equal(isValidHostname("Example.com"), true);
  assert.equal(isValidHostname("bad"), false);
  assert.equal(isValidHostname("a b.com"), false);
  assert.equal(isValidHostname("https://example.com"), false);
  assert.equal(isValidHostname("example.com/path"), false);
});

test("missing workspace has no cwd fallback while schema defaults stay consistent", () => {
  const c = normalizeConfig({});
  assert.equal(c.workspace, "");
  assert.equal(c.workspaceExplicit, false);
  assert.equal(c.autoStart, true);
  assert.equal(c.enableBrowserAutoLaunch, true);
  assert.equal(normalizeConfig({ autoStart: false, enableBrowserAutoLaunch: false }).autoStart, false);
  assert.equal(normalizeConfig({ autoStart: false }).enableBrowserAutoLaunch, true);
  assert.equal(normalizeConfig({ autoStart: false, enableBrowserAutoLaunch: false }).enableBrowserAutoLaunch, false);
});

test("non-empty explicit paths are honored even before files exist", () => {
  const preferred = {
    gemlatchDir: "Z:\\does-not-exist-yet",
    gemlatchExe: "Z:\\x\\gemlatch.exe",
    cloudflaredExe: "Z:\\x\\cloudflared.exe",
    allowlistPath: "Z:\\x\\allowlist.toml",
    keyFile: "Z:\\x\\secret.key",
    cloudflaredConfig: "Z:\\x\\config.yml",
    browserExe: "Z:\\x\\custom-browser.exe",
  };
  const c = normalizeConfig(preferred);
  assert.equal(c.gemlatchDir, preferred.gemlatchDir);
  assert.equal(c.gemlatchExe, preferred.gemlatchExe);
  assert.equal(c.cloudflaredExe, preferred.cloudflaredExe);
  assert.equal(c.allowlistPath, preferred.allowlistPath);
  assert.equal(c.keyFile, preferred.keyFile);
  assert.equal(c.cloudflaredConfig, preferred.cloudflaredConfig);
  assert.equal(c.browserExe, preferred.browserExe);
  assert.equal(detectBrowserPath(preferred.browserExe), preferred.browserExe);
  assert.equal(detectGemlatchDir(preferred.gemlatchDir), preferred.gemlatchDir);
  assert.equal(detectCloudflaredConfig(preferred.cloudflaredConfig), preferred.cloudflaredConfig);
});

test("buildCloudflaredConfig quotes values and records the tunnel-name marker", () => {
  const c = { hostname: "a.example.com", tunnelName: "my-tunnel", proxyPort: 3456 };
  const raw = buildCloudflaredConfig(c, "11111111-2222-3333-4444-555555555555");
  assert.match(raw, /^# dsh-gemlatch-tunnel-name: my-tunnel$/m);
  assert.match(raw, /^  - hostname: 'a\.example\.com'$/m);
  assert.match(raw, /^    service: http:\/\/127\.0\.0\.1:3456$/m);
});

test("cloudflaredConfigMatches detects hostname, port and marker drift", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-test-"));
  try {
    const c = { hostname: "gate.example.com", tunnelName: "home-gemlatch", tunnelId: "11111111-2222-3333-4444-555555555555", proxyPort: 3456, cloudflaredConfig: path.join(dir, "config.yml") };
    fs.writeFileSync(c.cloudflaredConfig, buildCloudflaredConfig(c, c.tunnelId), "utf8");
    assert.equal(cloudflaredConfigMatches(c), true);
    assert.equal(cloudflaredConfigMatches({ ...c, proxyPort: 3457 }), false);
    assert.equal(cloudflaredConfigMatches({ ...c, hostname: "other.example.com" }), false);
    assert.equal(cloudflaredConfigMatches({ ...c, tunnelName: "other" }), false);
    assert.equal(cloudflaredConfigMatches({ ...c, tunnelId: "99999999-2222-3333-4444-555555555555" }), false);
    fs.writeFileSync(c.cloudflaredConfig, buildCloudflaredConfig(c, c.tunnelId).replace(/# dsh-gemlatch-tunnel-name:.*\n/, ""), "utf8");
    assert.equal(cloudflaredConfigMatches(c), false, "an old config without marker is reprovisioned");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("downloadFile verifies the checksum, returns it, and leaves no partial download on mismatch", async () => {
  const body = Buffer.from("dsh-gemlatch test payload");
  const good = crypto.createHash("sha256").update(body).digest("hex");
  const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(body); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-dl-"));
  try {
    const url = `http://127.0.0.1:${server.address().port}/asset`;
    const dest = path.join(dir, "asset.bin");
    const got = await downloadFile(url, dest, good);
    assert.equal(got, good);
    assert.equal(fs.readFileSync(dest, "utf8"), body.toString());
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes(".download-")), []);
    const bad = path.join(dir, "bad.bin");
    await assert.rejects(() => downloadFile(url, bad, "0".repeat(64)), /checksum mismatch/i);
    assert.equal(fs.existsSync(bad), false);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes(".download-")), []);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cloudflared route args put --overwrite-dns before the tunnel name and hostname", () => {
  const args = cloudflaredRouteDnsArgs({ tunnelName: "home-gemlatch", hostname: "gate.example.com" });
  assert.deepEqual(args, ["tunnel", "route", "dns", "--overwrite-dns", "home-gemlatch", "gate.example.com"]);
  assert.ok(args.indexOf("--overwrite-dns") < args.indexOf("home-gemlatch"));
});

test("ensureLocalAssets deduplicates concurrent runs for the same target set", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-assets-"));
  try {
    for (const f of ["gemlatch.exe", "cloudflared.exe", "allowlist.toml"]) fs.writeFileSync(path.join(dir, f), "x");
    fs.writeFileSync(path.join(dir, "secret.key"), "k".repeat(43) + "\n");
    const c = { enableTunnel: true, gemlatchDir: dir, gemlatchExe: path.join(dir, "gemlatch.exe"), cloudflaredExe: path.join(dir, "cloudflared.exe"), allowlistPath: path.join(dir, "allowlist.toml"), keyFile: path.join(dir, "secret.key"), logDir: path.join(dir, "logs"), runtimeDir: path.join(dir, "runtime") };
    const first = ensureLocalAssets(c);
    const second = ensureLocalAssets(c);
    assert.equal(second, first);
    assert.deepEqual((await first).errors, []);
    const next = ensureLocalAssets(c);
    assert.notEqual(next, first);
    assert.deepEqual((await next).errors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enableTunnel=false stages ready without Cloudflare files or authorization and uses a local endpoint", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-local-"));
  try {
    fs.writeFileSync(path.join(dir, "gemlatch.exe"), "x");
    fs.writeFileSync(path.join(dir, "allowlist.toml"), "x");
    fs.writeFileSync(path.join(dir, "secret.key"), "L".repeat(43) + "\n");
    const c = { enableTunnel: false, workspace: dir, workspaceExplicit: true, hostname: "", tunnelName: "gemlatch", tunnelId: "", gemlatchDir: dir, gemlatchExe: path.join(dir, "gemlatch.exe"), cloudflaredExe: path.join(dir, "missing-cloudflared.exe"), allowlistPath: path.join(dir, "allowlist.toml"), keyFile: path.join(dir, "secret.key"), cloudflaredConfig: path.join(dir, "missing-config.yml"), logDir: path.join(dir, "logs"), runtimeDir: path.join(dir, "runtime"), proxyPort: 3546, gatewayPort: 3547, cdpPort: 9222, mention: "Gemlatch" };
    const assets = await ensureLocalAssets(c);
    assert.deepEqual(assets.errors, []);
    assert.equal(fs.existsSync(c.cloudflaredExe), false);
    const st = await inspectSetup(c);
    assert.equal(st.stage, "ready");
    assert.deepEqual(st.missing, []);
    assert.match(st.endpoint, /^http:\/\/127\.0\.0\.1:3546\/mcp\/[A-Za-z0-9_-]+$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("package.json ships schemastery as a regular runtime dependency (DSH installs plugins in an isolated pnpm project)", () => {
  const pj = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pj.dependencies["@deepseek-ai/schemastery"], /^\^?3\.20\./);
  assert.equal(pj.peerDependencies?.["@deepseek-ai/schemastery"], undefined);
});

test("default cloudflaredConfig lives in gemlatchDir and normalizeConfig ignores unmanaged configs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-cf-"));
  try {
    const defaultCfg = detectCloudflaredConfig("", dir);
    assert.equal(defaultCfg, path.join(dir, "cloudflared.yml"));

    // Unmanaged config without MANAGED_CONFIG_MARKER must never be read for hostname/tunnel.
    const unmanaged = path.join(dir, "cloudflared.yml");
    fs.writeFileSync(
      unmanaged,
      "tunnel: prod-tunnel\ningress:\n  - hostname: prod.example.com\n    service: http://127.0.0.1:8080\n",
      "utf8"
    );
    const c1 = normalizeConfig({ gemlatchDir: dir });
    assert.equal(c1.hostname, "");
    assert.equal(c1.tunnelName, "gemlatch");
    assert.equal(c1.tunnelId, "");

    // Managed config with MANAGED_CONFIG_MARKER is read cleanly.
    const managedUuid = "11111111-2222-3333-4444-555555555555";
    fs.writeFileSync(
      unmanaged,
      buildCloudflaredConfig({ hostname: "managed.example.com", tunnelName: "my-gemlatch", proxyPort: 3006 }, managedUuid),
      "utf8"
    );
    const c2 = normalizeConfig({ gemlatchDir: dir });
    assert.equal(c2.hostname, "managed.example.com");
    assert.equal(c2.tunnelId, managedUuid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("provisionCloudflare refuses to overwrite an existing unmanaged cloudflaredConfig", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-unmanaged-"));
  const origUserProfile = process.env.USERPROFILE;
  try {
    const cfHome = path.join(dir, ".cloudflared");
    fs.mkdirSync(cfHome, { recursive: true });
    fs.writeFileSync(path.join(cfHome, "cert.pem"), "dummy-cert\n", "utf8");
    process.env.USERPROFILE = dir;

    const unmanagedPath = path.join(dir, "existing-prod.yml");
    const originalContent = "tunnel: prod-tunnel\ningress:\n  - hostname: prod.example.com\n    service: http://127.0.0.1:8080\n";
    fs.writeFileSync(unmanagedPath, originalContent, "utf8");

    const cfg = normalizeConfig({
      gemlatchDir: dir,
      workspace: dir,
      hostname: "gemlatch.example.com",
      tunnelName: "gemlatch",
      cloudflaredConfig: unmanagedPath,
    });
    const res = await provisionCloudflare(cfg);
    assert.equal(res.ok, false);
    assert.equal(res.error, "cloudflared-config-unmanaged");
    assert.equal(fs.readFileSync(unmanagedPath, "utf8"), originalContent);
  } finally {
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("staleProcessEntries skips live gateway/tunnel PIDs and invalid records", () => {
  const entries = [
    { label: "gateway", pid: 1001, image: "gemlatch.exe" },
    { label: "tunnel", pid: 2002, image: "cloudflared.exe" },
    { label: "gateway", pid: 3003, image: "gemlatch.exe" },
    { label: "broken", pid: 0, image: "gemlatch.exe" },
    { label: "broken2", pid: 4004, image: "" },
    null,
  ];
  const stale = staleProcessEntries(entries, [1001, null, undefined, 2002]);
  assert.deepEqual(stale, [{ label: "gateway", pid: 3003, image: "gemlatch.exe" }]);
});

test("supervisor _startExclusive aborts and rolls back on port conflicts and tunnel failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-sup-"));
  try {
    const baseCfg = normalizeConfig({
      gemlatchDir: dir,
      workspace: dir,
      hostname: "test.example.com",
      enableTunnel: true,
      enableBrowserAutoLaunch: false,
      watchdogEnabled: false,
      gatewayPort: 43107,
      proxyPort: 43106,
    });

    // 1. Gateway port conflict -> abort before proxy and tunnel.
    const sup1 = new GemLatchSupervisor({ ...baseCfg });
    let proxyCalled = false;
    let tunnelCalled = false;
    sup1.reapStale = async () => [];
    sup1._portOpen = async (p) => p === baseCfg.gatewayPort;
    sup1._gatewayPortIsOurs = async () => false;
    sup1.startProxyServer = async () => { proxyCalled = true; return "started"; };
    sup1.startTunnel = async () => { tunnelCalled = true; return "started"; };
    const r1 = await sup1.start("test-gw-conflict");
    assert.equal(r1.ok, false);
    assert.equal(r1.gateway, "port-conflict");
    assert.equal(r1.proxy, "aborted");
    assert.equal(r1.tunnel, "aborted");
    assert.equal(proxyCalled, false);
    assert.equal(tunnelCalled, false);
    assert.equal(isStartResultOk(r1, baseCfg), false);

    // 2. Proxy port conflict -> never start tunnel, roll back newly started gateway.
    const sup2 = new GemLatchSupervisor({ ...baseCfg });
    const killed2 = [];
    let tunnelCalled2 = false;
    sup2.reapStale = async () => [];
    sup2._portOpen = async (p) => p === baseCfg.proxyPort;
    sup2._proxyPortIsOurs = async () => false;
    sup2._killPid = async (pid) => { killed2.push(pid); return { ok: true }; };
    sup2.startGateway = async () => { sup2.gateway = { label: "gateway", pid: 9001 }; return "started"; };
    sup2.startTunnel = async () => { tunnelCalled2 = true; return "started"; };
    const r2 = await sup2.start("test-proxy-conflict");
    assert.equal(r2.ok, false);
    assert.equal(r2.gateway, "started");
    assert.equal(r2.proxy, "port-conflict");
    assert.equal(r2.tunnel, "aborted");
    assert.equal(tunnelCalled2, false);
    assert.deepEqual(r2.rolledBack, ["gateway"]);
    assert.deepEqual(killed2, [9001]);
    assert.equal(sup2.gateway, null);

    // 3. Tunnel failure -> roll back newly started proxy and gateway.
    const sup3 = new GemLatchSupervisor({ ...baseCfg });
    const killed3 = [];
    let proxyClosed = false;
    sup3.reapStale = async () => [];
    sup3._portOpen = async () => false;
    sup3._killPid = async (pid) => { killed3.push(pid); return { ok: true }; };
    sup3.startGateway = async () => { sup3.gateway = { label: "gateway", pid: 9002 }; return "started"; };
    sup3.startProxyServer = async () => { sup3.proxy = { close: async () => { proxyClosed = true; } }; return "started"; };
    sup3.startTunnel = async () => "exited";
    const r3 = await sup3.start("test-tunnel-fail");
    assert.equal(r3.ok, false);
    assert.equal(r3.tunnel, "exited");
    assert.deepEqual(r3.rolledBack, ["proxy", "gateway"]);
    assert.equal(proxyClosed, true);
    assert.deepEqual(killed3, [9002]);
    assert.equal(sup3.proxy, null);
    assert.equal(sup3.gateway, null);

    // 4. Re-running start() while owned preserves already-owned components.
    const sup4 = new GemLatchSupervisor({ ...baseCfg });
    sup4.reapStale = async () => [];
    sup4.gateway = { label: "gateway", pid: 9003, startedAt: new Date().toISOString() };
    sup4.proxy = { close: async () => {} };
    sup4.tunnel = { label: "tunnel", pid: 9004, startedAt: new Date().toISOString() };
    const r4 = await sup4.start("test-already-owned");
    assert.equal(r4.ok, true);
    assert.equal(r4.gateway, "already-owned");
    assert.equal(r4.proxy, "already-owned");
    assert.equal(r4.tunnel, "already-owned");
    assert.equal(isStartResultOk(r4, baseCfg), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sameDirectory strips Windows extended-length prefixes", () => {
  assert.equal(sameDirectory("\\\\?\\D:\\Workspacce\\dsh-gemlatch", "d:/Workspacce/dsh-gemlatch/"), true);
  assert.equal(sameDirectory("\\\\?\\UNC\\server\\share\\proj", "\\\\server\\share\\proj"), true);
  assert.equal(sameDirectory("D:\\A", "D:\\B"), false);
  assert.equal(sameDirectory("", "D:\\A"), false);
});

test("gatewayPortIsOurs and proxyPortIsOurs verify secret key via HEAD /mcp/<key>", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-own-"));
  const key = "TestSecretKey1234567890abcdef";
  const keyFile = path.join(dir, "secret.key");
  fs.writeFileSync(keyFile, key + "\n", "utf8");

  const gwServer = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", delegate: true, root: "\\\\?\\" + dir }));
      return;
    }
    if (req.method === "HEAD" && req.url === "/mcp/" + key) {
      res.writeHead(405);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => gwServer.listen(0, "127.0.0.1", r));
  const gwPort = gwServer.address().port;

  let proxyPort = 0;
  const proxyServer = http.createServer((req, res) => {
    if (req.url === "/_proxy/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ preserveAnnotations: true, port: proxyPort, targetPort: gwPort }));
      return;
    }
    if (req.method === "HEAD" && req.url === "/mcp/" + key) {
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  proxyPort = proxyServer.address().port;

  try {
    const goodCfg = { workspace: dir, gatewayPort: gwPort, proxyPort, keyFile };
    assert.equal(await gatewayPortIsOurs(goodCfg), true);
    assert.equal(await proxyPortIsOurs(goodCfg), true);

    const wrongKeyFile = path.join(dir, "other.key");
    fs.writeFileSync(wrongKeyFile, "WrongKey12345\n", "utf8");
    assert.equal(await gatewayPortIsOurs({ ...goodCfg, keyFile: wrongKeyFile }), false);
    assert.equal(await proxyPortIsOurs({ ...goodCfg, keyFile: wrongKeyFile }), false);

    assert.equal(await gatewayPortIsOurs({ ...goodCfg, workspace: path.join(dir, "other") }), false);
  } finally {
    gwServer.closeAllConnections?.();
    proxyServer.closeAllConnections?.();
    await new Promise((r) => gwServer.close(r));
    await new Promise((r) => proxyServer.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enableTunnel=false works end-to-end for supervisor endpoint and doctor check 10", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-notunnel-"));
  try {
    const keyFile = path.join(dir, "secret.key");
    fs.writeFileSync(keyFile, "LocalOnlyKey1234567890abcdefghijk\n", "utf8");
    const cfg = normalizeConfig({
      gemlatchDir: dir,
      workspace: dir,
      enableTunnel: false,
      hostname: "",
      proxyPort: 43206,
      gatewayPort: 43207,
      keyFile,
    });
    const sup = new GemLatchSupervisor(cfg);
    assert.equal(sup.endpoint(), "http://127.0.0.1:43206/mcp/LocalOnlyKey1234567890abcdefghijk");
    assert.equal(sup.maskedEndpoint(), "http://127.0.0.1:43206/mcp/Loca...(33B)");

    const doc = await runDoctor(cfg, { includePublic: false, includeCdp: false });
    const check10 = doc.checks.find((c) => c.id === "10_config_consistency");
    assert.equal(check10.status, "PASS");
    const check6 = doc.checks.find((c) => c.id === "6_tunnel_process");
    assert.equal(check6.status, "SKIP");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy-fetch parses env vars, Windows ProxyServer formats, loopback and errors", () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:3006/mcp/k"), true);
  assert.equal(isLoopbackUrl("http://localhost:9222/json"), true);
  assert.equal(isLoopbackUrl("http://[::1]:3007/health"), true);
  assert.equal(isLoopbackUrl("https://github.com/DicSeek/gemlatch"), false);

  assert.equal(parseWindowsProxyServer("127.0.0.1:7890"), "127.0.0.1:7890");
  assert.equal(parseWindowsProxyServer("http=127.0.0.1:7890;https=127.0.0.1:7891"), "127.0.0.1:7891");
  assert.equal(parseWindowsProxyServer("http=127.0.0.1:7890;socks=127.0.0.1:7892"), "127.0.0.1:7890");
  assert.equal(parseWindowsProxyServer("socks=127.0.0.1:1080"), "");

  assert.equal(toProxyUrl("127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.equal(toProxyUrl("https://proxy.example.com:8443/"), "https://proxy.example.com:8443");
  assert.equal(toProxyUrl("socks5://127.0.0.1:1080"), "");

  const envUpper = currentProxySettings({ HTTPS_PROXY: "127.0.0.1:7890", NO_PROXY: "localhost,127.0.0.1" }, null);
  assert.equal(envUpper.kind, "env");
  assert.equal(envUpper.httpsProxy, "http://127.0.0.1:7890");
  assert.equal(envUpper.noProxy, "localhost,127.0.0.1");

  const envLower = currentProxySettings({ http_proxy: "http://127.0.0.1:8080", no_proxy: ".internal" }, null);
  assert.equal(envLower.kind, "env");
  assert.equal(envLower.httpProxy, "http://127.0.0.1:8080");

  const winEnabled = currentProxySettings({}, { enabled: true, server: "http=127.0.0.1:7890;https=127.0.0.1:7891" });
  assert.equal(winEnabled.kind, "windows");
  assert.equal(winEnabled.url, "http://127.0.0.1:7891");

  const winDisabled = currentProxySettings({}, { enabled: false, server: "127.0.0.1:7890" });
  assert.equal(winDisabled, null);

  const msg = formatFetchError(
    Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" } }),
    "https://github.com/a",
    { kind: "windows", url: "http://user:pass@127.0.0.1:7890" }
  );
  assert.match(msg, /ECONNREFUSED/);
  assert.doesNotMatch(msg, /user:pass/);
});

test("parseBoundedInt and normalizeConfig reject empty strings and out-of-range numbers", () => {
  assert.equal(parseBoundedInt("", 0, 50), null);
  assert.equal(parseBoundedInt("   ", 1, 65535), null);
  assert.equal(parseBoundedInt("0", 1, 65535), null);
  assert.equal(parseBoundedInt("65536", 1, 65535), null);
  assert.equal(parseBoundedInt("3006.5", 1, 65535), null);
  assert.equal(parseBoundedInt("3006", 1, 65535), 3006);
  assert.equal(parseBoundedInt("0", 0, 50), 0);
  assert.equal(parseBoundedInt("50", 0, 50), 50);
  assert.equal(parseBoundedInt("51", 0, 50), null);
  assert.equal(parseBoundedInt("2999", 3000, 300000), null);
  assert.equal(parseBoundedInt("3000", 3000, 300000), 3000);

  const cfg = normalizeConfig({ proxyPort: "", watchdogMaxRestarts: "", watchdogIntervalMs: "100" });
  assert.equal(cfg.proxyPort, 3006);
  assert.equal(cfg.watchdogMaxRestarts, 5);
  assert.equal(cfg.watchdogIntervalMs, 15000);
  assert.equal(normalizeConfig({ watchdogMaxRestarts: "0" }).watchdogMaxRestarts, 0);
});

test("resolveDelegateExitCode maps timeout kills to exit code 5", () => {
  assert.equal(resolveDelegateExitCode(null), 0);
  assert.equal(resolveDelegateExitCode({ code: 12 }), 12);
  assert.equal(resolveDelegateExitCode({ killed: true, signal: "SIGTERM", code: null }), 5);
  assert.equal(resolveDelegateExitCode({ code: "ETIMEDOUT" }), 5);
  assert.equal(resolveDelegateExitCode({ code: "ENOENT" }), 1);
});

test("waitGeminiReady returns immediately when CDP is closed or on login page", async () => {
  const sup = new GemLatchSupervisor(normalizeConfig({ cdpPort: 43222 }));
  let probes = 0;
  sup._portOpen = async () => false;
  sup._probeCdp = async () => { probes += 1; return null; };
  assert.equal(await sup.waitGeminiReady(30000, { pollIntervalMs: 10 }), false);
  assert.equal(probes, 0);

  sup._portOpen = async () => true;
  sup._probeCdp = async () => {
    probes += 1;
    return { ok: true, probe: { logged_in: false, input_ready: false, url: "https://accounts.google.com/v3/signin" } };
  };
  assert.equal(await sup.waitGeminiReady(30000, { pollIntervalMs: 10 }), false);
  assert.equal(probes, 1);

  probes = 0;
  sup._probeCdp = async () => {
    probes += 1;
    return { ok: true, probe: { logged_in: true, input_ready: probes >= 2 } };
  };
  assert.equal(await sup.waitGeminiReady(5000, { pollIntervalMs: 10 }), true);
  assert.equal(probes, 2);
});

test("proxy forces accept-encoding: identity toward upstream on POST", async () => {
  let seenAcceptEncoding = null;
  const upstream = http.createServer((req, res) => {
    seenAcceptEncoding = req.headers["accept-encoding"];
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const key = "ProxyEncodingTestKey1234567890";
  const proxy = await startProxy({ port: 0, targetPort: upPort, secretKey: key });
  // startProxy binds on port 0 if we read the actual bound port, or pick a free high port:
  await proxy.close();

  // Pick a free ephemeral port cleanly.
  const probeSrv = http.createServer();
  await new Promise((r) => probeSrv.listen(0, "127.0.0.1", r));
  const freePort = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(r));

  const liveProxy = await startProxy({ port: freePort, targetPort: upPort, secretKey: key });
  try {
    const res = await fetch(`http://127.0.0.1:${freePort}/mcp/${key}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept-encoding": "gzip, deflate, br",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.result.tools, []);
    assert.equal(seenAcceptEncoding, "identity");
  } finally {
    await liveProxy.close();
    upstream.closeAllConnections?.();
    await new Promise((r) => upstream.close(r));
  }
});

test("fetch and doctor error text redact the MCP path token", () => {
  const key = "AbCdEf0123456789_AbCdEf0123456789_AbCdEf012345";
  assert.equal(redactMcpToken(`POST /mcp/${key} failed`), "POST /mcp/<key> failed");
  assert.equal(redactMcpToken("https://gemlatch.example.com/mcp/short failed"), "https://gemlatch.example.com/mcp/short failed");
  const err = Object.assign(new Error(`fetch failed for https://gemlatch.example.com/mcp/${key}`), {
    cause: { code: "ETIMEDOUT", message: "connect ETIMEDOUT" },
  });
  const msg = formatFetchError(err, `https://gemlatch.example.com/mcp/${key}`, null);
  assert.equal(msg.includes(key), false);
  assert.match(msg, /\/mcp\/\<key\>/);
});

test("settings watcher still applies a field change even when a tool handler refreshes config first", { timeout: 9000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-watch-"));
  const cleanups = [];
  const tools = {};
  const ctx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
    tools: {
      register(def) {
        tools[def.name] = def;
      },
    },
    get() {
      return undefined;
    },
  };
  const raw = {
    autoStart: false,
    gemlatchDir: tmp,
    workspace: path.join(tmp, "workspace"),
    logDir: path.join(tmp, "logs"),
    runtimeDir: path.join(tmp, "runtime"),
    hostname: "",
    enableTunnel: false,
    enableBrowserAutoLaunch: false,
    watchdogEnabled: false,
    watchdogIntervalMs: 15000,
  };
  fs.mkdirSync(raw.workspace, { recursive: true });
  try {
    applyPlugin(ctx, raw);
    assert.equal(typeof tools.gemlatch_setup.execute, "function");
    raw.watchdogIntervalMs = 20000;
    // Simulates any tool handler calling refresh() in the same 2s window as a
    // form save. The old watcher compared against a snapshot taken after refresh
    // and silently missed the change.
    await tools.gemlatch_setup.execute({ action: "status" });
    const logFile = path.join(raw.logDir, "gemlatch-suite.log");
    const deadline = Date.now() + 5000;
    let log = "";
    while (Date.now() < deadline) {
      if (fs.existsSync(logFile)) log = fs.readFileSync(logFile, "utf8");
      if (log.includes("settings-changed")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(log, /settings-changed/);
  } finally {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch {}
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test("parseTunnelListOutput treats a brand-new Cloudflare account as an empty list", () => {
  // Exact text observed on a fresh account: no JSON array at all, just this sentence.
  assert.deepEqual(parseTunnelListOutput("No tunnels were found for account\n"), []);
  assert.deepEqual(parseTunnelListOutput(""), []);
  assert.deepEqual(parseTunnelListOutput("  \r\n"), []);
  assert.deepEqual(parseTunnelListOutput("[]"), []);
  assert.deepEqual(parseTunnelListOutput('WARNING: token expiring\n[{"id":"a","name":"gemlatch"}]\n'), [{ id: "a", name: "gemlatch" }]);
  assert.throws(() => parseTunnelListOutput("boom, not json"), /unexpected cloudflared tunnel list output/);
});

test("buildCloudflaredConfig writes the transport line only when pinned", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  const base = { tunnelName: "gemlatch", hostname: "gemlatch.example.com", proxyPort: 3006, tunnelProtocol: "auto" };
  const auto = buildCloudflaredConfig(base, id);
  assert.equal(/^protocol:/m.test(auto), false);
  const pinned = buildCloudflaredConfig({ ...base, tunnelProtocol: "http2" }, id);
  assert.match(pinned, /no-autoupdate: true\nprotocol: http2\n/);
});

test("ensureCloudflaredProtocol adds, replaces and then no-ops the transport line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-proto-"));
  const file = path.join(dir, "cloudflared.yml");
  const config = { tunnelName: "gemlatch", hostname: "gemlatch.example.com", proxyPort: 3006, tunnelProtocol: "http2", cloudflaredConfig: file };
  fs.writeFileSync(file, buildCloudflaredConfig({ ...config, tunnelProtocol: "auto" }, "1-2-3-4-5"));
  assert.equal(ensureCloudflaredProtocol(config, "http2").changed, true);
  assert.match(fs.readFileSync(file, "utf8"), /^protocol: http2$/m);
  assert.equal(ensureCloudflaredProtocol(config, "http2").changed, false);
  assert.equal(ensureCloudflaredProtocol(config, "quic").changed, true);
  assert.match(fs.readFileSync(file, "utf8"), /^protocol: quic$/m);
  const unmanaged = path.join(dir, "unmanaged.yml");
  fs.writeFileSync(unmanaged, "tunnel: x\n");
  const refused = ensureCloudflaredProtocol({ ...config, cloudflaredConfig: unmanaged }, "http2");
  assert.equal(refused.changed, false);
  assert.equal(refused.reason, "not-managed");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("cloudflaredConfigMatches ignores the transport line only in auto mode", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-match-"));
  const file = path.join(dir, "cloudflared.yml");
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const config = { tunnelName: "gemlatch", hostname: "gemlatch.example.com", proxyPort: 3006, tunnelId: id, cloudflaredConfig: file, tunnelProtocol: "auto" };
  fs.writeFileSync(file, buildCloudflaredConfig({ ...config, tunnelProtocol: "quic" }, id));
  assert.equal(cloudflaredConfigMatches(config), true);
  assert.equal(cloudflaredConfigMatches({ ...config, tunnelProtocol: "http2" }), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("resolveDownloadUrl rewrites GitHub releases through the configured mirror", () => {
  const url = "https://github.com/DicSeek/gemlatch/releases/download/v0.6.5/x.zip";
  assert.equal(resolveDownloadUrl(url, ""), url);
  assert.equal(resolveDownloadUrl(url, "https://gh-proxy.example.com/"), "https://gh-proxy.example.com/DicSeek/gemlatch/releases/download/v0.6.5/x.zip");
  assert.equal(resolveDownloadUrl(url, "https://mirror.example.com/{url}"), "https://mirror.example.com/" + encodeURIComponent(url));
  assert.equal(resolveDownloadUrl("https://example.org/a.exe", "https://gh-proxy.example.com"), "https://example.org/a.exe");
});

test("pickReadOnlyPreset only trusts presets marked read_only", () => {
  const template = fs.readFileSync(path.join(process.cwd(), "templates", "allowlist.toml"), "utf8");
  const parsed = parseAllowlistPresets(template);
  assert.equal(parsed.allowShellExec, false);
  assert.equal(parsed.presets.length, 3);
  assert.equal(pickReadOnlyPreset(template), "cargo_check");
  assert.equal(pickReadOnlyPreset('[presets.run_tests]\nread_only = false\nprogram = "npm"\n'), "");
});

test("diffToolCoverage counts only calls made during the warm-up window", () => {
  const before = { workspace_snapshot: 2, batch_read: 1 };
  const after = { workspace_snapshot: 3, batch_read: 2, safe_patch: 1 };
  const res = diffToolCoverage(before, after, ["workspace_snapshot", "batch_read", "safe_patch", "git_diff"]);
  assert.equal(res.covered, false);
  assert.deepEqual(res.missing, ["git_diff"]);
  assert.equal(res.coverage, 75);
  assert.deepEqual(res.called.map((c) => c.tool), ["workspace_snapshot", "batch_read", "safe_patch"]);
  const nothing = diffToolCoverage(before, before, ["workspace_snapshot"]);
  assert.equal(nothing.covered, false);
  assert.equal(nothing.coverage, 0);
});

test("buildWarmupPrompt covers every expected tool and never asks for shell_exec", () => {
  const prompt = buildWarmupPrompt({ mention: "Gemlatch" }, { readOnlyPreset: "git_readonly", stamp: 42 });
  for (const name of warmupExpectedTools({ readOnlyPreset: "git_readonly" })) {
    assert.ok(prompt.includes(name), name + " missing from the warm-up prompt");
  }
  assert.ok(prompt.includes(".gemlatch-warmup-42.tmp"));
  assert.equal(prompt.includes("shell_exec"), false);
  assert.equal(buildWarmupPrompt({ mention: "Gemlatch" }, { stamp: 7 }).includes("scoped_exec"), false);
});

test("sanitizeCandidates never exposes a usable key", () => {
  const key = "A".repeat(43);
  const now = Date.now();
  const view = sanitizeCandidates([{ key, prefix: key.slice(0, 6), sha256: "abcdef0123456789", count: 2, firstSeen: now, lastSeen: now }]);
  assert.equal(JSON.stringify(view).includes(key), false);
  assert.equal(view[0].keyPrefix, "AAAAAA");
  assert.equal(view[0].keyLen, 43);
});

test("getDownloadStatus reports per-asset progress without leaking internals", () => {
  const list = getDownloadStatus();
  assert.ok(Array.isArray(list));
  for (const item of list) {
    assert.equal(typeof item.asset, "string");
    assert.ok(["starting", "downloading", "done", "failed"].includes(item.phase));
    assert.equal(typeof item.bytes, "number");
    assert.equal(typeof item.attempt, "number");
    // A finished asset reports 100%, a failed one keeps its error text.
    if (item.phase === "done") assert.equal(item.percent, 100);
    if (item.phase === "failed") assert.ok(item.error.length > 0);
  }
});

test("normalizeConfig defaults and clamps the v1.0.10 options", () => {
  const c = normalizeConfig({});
  assert.equal(c.browserMode, "background");
  assert.equal(c.autoApproveCards, false);
  assert.equal(c.autoApproveMode, "always");
  assert.equal(c.tunnelProtocol, "auto");
  assert.equal(c.downloadMirrorBase, "");
  const bad = normalizeConfig({ browserMode: "nope", autoApproveMode: "sometimes", tunnelProtocol: "sctp", downloadMirrorBase: "ftp://mirror" });
  assert.equal(bad.browserMode, "background");
  assert.equal(bad.autoApproveMode, "always");
  assert.equal(bad.tunnelProtocol, "auto");
  assert.equal(bad.downloadMirrorBase, "");
  const good = normalizeConfig({ browserMode: "headless", autoApproveCards: true, tunnelProtocol: "http2", downloadMirrorBase: "https://gh-proxy.example.com/" });
  assert.equal(good.browserMode, "headless");
  assert.equal(good.autoApproveCards, true);
  assert.equal(good.tunnelProtocol, "http2");
  assert.equal(good.downloadMirrorBase, "https://gh-proxy.example.com");
});

test("a Gemini permission-policy notice is retried instead of failing the task", () => {
  const notice = { summary: "Unable to retrieve task because accessing the task specification via Gemlatch cptlu was blocked by a permission policy change" };
  assert.equal(blocksOnPermissionPolicy(notice), true);
  assert.equal(blocksOnPermissionPolicy({ summary: "program not found" }), false);
  assert.equal(blocksOnPermissionPolicy(null), false);
});
