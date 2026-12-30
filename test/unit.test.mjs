import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig, normalizeHostname, isValidHostname, detectBrowserPath, detectGemlatchDir, detectCloudflaredConfig, parseBoundedInt, MANAGED_CONFIG_MARKER } from "../lib/config.mjs";
import { approvalBaselineIds, DEFAULT_DELEGATE_TOOLS, HUMAN_STOP_REASONS, AUTO_RECOVERY_STOP_REASONS, THINKING_CUTOFF_REASON, THINKING_CUTOFF_HINT, MENTION_FAILURE_MAX_CANDIDATES, MENTION_FAILURE_TEXT_LIMIT, parseMentionSelectionFailure, blocksOnPermissionPolicy, isLegacyConversationGate, shouldStopAutoRecovery, buildDelegateArgs, dispatchDelegate } from "../lib/dispatcher.mjs";
import { normalizeGeminiConversationUrl, conversationTitleLabel, normalizeConversationTitle, listOpenConversations, selectConversationByTitle, planConversationTarget, readSavedDelegateSession, ensureConversationTab } from "../lib/conversations.mjs";
import http from "node:http";
import crypto from "node:crypto";
import { PINNED, buildCloudflaredConfig, cloudflaredConfigMatches, downloadFile, cloudflaredRouteDnsArgs, ensureLocalAssets, inspectSetup, provisionCloudflare, parseTunnelListOutput, ensureCloudflaredProtocol, resolveDownloadUrl, parseAllowlistPresets, pickReadOnlyPreset, buildWarmupPrompt, diffToolCoverage, getDownloadStatus, warmupExpectedTools, discardPartialAfterDownloadError, parseGemlatchVersion, installedGemlatchVersion, gemlatchNeedsUpgrade } from "../lib/bootstrap.mjs";
import { GemLatchSupervisor, staleProcessEntries, sameDirectory, gatewayPortIsOurs, proxyPortIsOurs, isStartResultOk, TUNNEL_RECONNECT_BACKOFF_MS, tunnelReconnectDelay, canRestartLocalProcess } from "../lib/supervisor.mjs";
import { runDoctor } from "../lib/doctor.mjs";
import { resolveDelegateExitCode } from "../lib/dispatcher.mjs";
import { isLoopbackUrl, parseWindowsProxyServer, toProxyUrl, currentProxySettings, formatFetchError, redactMcpToken } from "../lib/proxy-fetch.mjs";
import { isToolsListRequest, startProxy, sanitizeCandidates, appendLogWithRotate, LOG_ROTATE_MAX_BYTES } from "../lib/proxy.mjs";
import { getSetupGuide } from "../lib/cua-guides.mjs";
import { apply as applyPlugin, createDelegateJobId, delegateJobPaths, getDelegateJobStatus, startDelegateJob, pruneDelegateJobs } from "../index.js";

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

test("the pinned upstream gemlatch release is v0.8.0 and stale installs are detected", async () => {
  assert.equal(PINNED.gemlatchVersion, "v0.8.0");
  assert.equal(PINNED.gemlatchZipUrl, "https://github.com/DicSeek/gemlatch/releases/download/v0.8.0/gemlatch-v0.8.0-windows-x86_64.zip");
  assert.equal(PINNED.gemlatchSumsUrl, "https://github.com/DicSeek/gemlatch/releases/download/v0.8.0/SHA256SUMS.txt");
  assert.equal(PINNED.gemlatchZipSha256, "259fcdb60c43ab1f6289e1e2c82eeec709ed0b489d336fd7357a335ef680c6e8");
  assert.equal(parseGemlatchVersion("gemlatch 0.8.0"), "v0.8.0");
  assert.equal(parseGemlatchVersion("gemlatch 0.6.5\r\n"), "v0.6.5");
  assert.equal(parseGemlatchVersion("v0.8.0"), "");
  assert.equal(parseGemlatchVersion(""), "");
  assert.equal(gemlatchNeedsUpgrade("v0.6.5"), true);
  assert.equal(gemlatchNeedsUpgrade("v0.8.0"), false);
  assert.equal(gemlatchNeedsUpgrade(""), false);
  assert.equal(await installedGemlatchVersion("Z:\\no-such\\gemlatch.exe"), "");
  // v0.8.0 adds code_context: the known-tool list the approver trusts must include it,
  // and the warm-up prompt has to exercise it too.
  assert.ok(DEFAULT_DELEGATE_TOOLS.includes("code_context"));
  assert.ok(warmupExpectedTools({ readOnlyPreset: "git_readonly" }).includes("code_context"));
  const prompt = buildWarmupPrompt({ mention: "Gemlatch" }, { readOnlyPreset: "git_readonly", stamp: 1 });
  assert.ok(prompt.includes("code_context"));
  assert.ok(prompt.indexOf("code_context") < prompt.indexOf("safe_patch"), "code_context runs with the read-only block");
});
test("normalizeConfig defaults and clamps the v1.0.10 options", () => {
  const c = normalizeConfig({});
  assert.equal(c.browserMode, "headless");
  assert.equal(c.autoApproveCards, false);
  assert.equal(c.autoApproveMode, "always");
  assert.equal(c.tunnelProtocol, "auto");
  assert.equal(c.downloadMirrorBase, "");
  const bad = normalizeConfig({ browserMode: "nope", autoApproveMode: "sometimes", tunnelProtocol: "sctp", downloadMirrorBase: "ftp://mirror" });
  assert.equal(bad.browserMode, "headless");
  assert.equal(bad.autoApproveMode, "always");
  assert.equal(bad.tunnelProtocol, "auto");
  assert.equal(bad.downloadMirrorBase, "");
  const good = normalizeConfig({ browserMode: "headless", autoApproveCards: true, tunnelProtocol: "http2", downloadMirrorBase: "https://gh-proxy.example.com/" });
  assert.equal(good.browserMode, "headless");
  assert.equal(good.autoApproveCards, true);
  assert.equal(normalizeConfig({ browserMode: "background" }).browserMode, "background");
  assert.equal(normalizeConfig({ browserMode: "visible" }).browserMode, "visible");
  assert.equal(good.tunnelProtocol, "http2");
  assert.equal(good.downloadMirrorBase, "https://gh-proxy.example.com");
});

test("a Gemini permission-policy notice is retried instead of failing the task", () => {
  const notice = { summary: "Unable to retrieve task because accessing the task specification via Gemlatch cptlu was blocked by a permission policy change" };
  assert.equal(blocksOnPermissionPolicy(notice), true);
  assert.equal(blocksOnPermissionPolicy({ summary: "program not found" }), false);
  assert.equal(blocksOnPermissionPolicy(null), false);
});

test("isToolsListRequest recognises only real JSON-RPC tools/list envelopes", () => {
  assert.equal(isToolsListRequest('{"jsonrpc":"2.0","id":1,"method":"tools/list"}'), true);
  assert.equal(
    isToolsListRequest('[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]'),
    true,
    "a tools/list inside a batch is still a tools/list request",
  );
  assert.equal(
    isToolsListRequest('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"safe_patch","arguments":{"new_str":"tools/list"}}}'),
    false,
    "tools/list inside tools/call arguments is not a tools/list request",
  );
  assert.equal(isToolsListRequest('{"jsonrpc":"2.0","id":3,"method":"tools/list_changed"}'), false);
  assert.equal(isToolsListRequest('{"method":"notifications/tools/list"}'), false);
  assert.equal(isToolsListRequest("not json tools/list"), false, "invalid JSON must not throw");
  assert.equal(isToolsListRequest(""), false);
  assert.equal(isToolsListRequest(null), false);
  assert.equal(isToolsListRequest(undefined), false);
  assert.equal(isToolsListRequest(42), false);
});
test("login page, blocked path and CAPTCHA reasons stop automatic recovery immediately", () => {
  for (const reason of ["login_page", "login_required", "blocked_path", "captcha"]) {
    assert.equal(HUMAN_STOP_REASONS.has(reason), true);
    assert.equal(shouldStopAutoRecovery(reason), true, reason + " must stop the resume loop");
  }
  for (const reason of ["always_allow", "allow_once", "no_card", "no_matching_card", "cdp_unreachable", "scan_failed", "quota", "", null, undefined]) {
    assert.equal(shouldStopAutoRecovery(reason), false, String(reason) + " must not stop the resume loop");
  }
  // Regression guard: the loop used to compare against a reason string the page
  // guard never returns ("login_required"), so login_page/blocked_path fell through.
  const source = fs.readFileSync(new URL("../lib/dispatcher.mjs", import.meta.url), "utf8");
  assert.equal((source.match(/if \(shouldStopAutoRecovery\(reason\)\) break;/g) || []).length, 2);
  assert.equal(/reason === "login_required"/.test(source), false, "no stale login_required comparison may remain");
  // A thinking-time cutoff is not a human-auth state, but retrying the same oversized
  // prompt is equally wrong: it must stop the automatic loop and surface a clear reason.
  assert.equal(THINKING_CUTOFF_REASON, "thinking_cutoff");
  assert.equal(AUTO_RECOVERY_STOP_REASONS.has("thinking_cutoff"), true);
  assert.equal(HUMAN_STOP_REASONS.has("thinking_cutoff"), false);
  assert.equal(shouldStopAutoRecovery("thinking_cutoff"), true);
  assert.ok(THINKING_CUTOFF_HINT.includes("拆"), "the hint must tell the caller to split the task");
  assert.equal((source.match(/out\.reason = THINKING_CUTOFF_REASON;/g) || []).length, 1, "dispatch result must carry reason=thinking_cutoff");
  assert.ok(source.includes("startApprover(config, baselineTabs, delegateStartedAt)"), "live approver receives the delegate start time");
  assert.ok(source.includes("conversationTargetId = prepared.targetId"), "preflight returns the exact resolved tab id");
  assert.ok(source.includes("baselineTabs = approvalBaselineIds(baselineTabs, conversationTargetId)"), "the live approver baseline exempts only the dispatch destination");
  assert.deepEqual(approvalBaselineIds(["target-tab", "human-tab"], "target-tab"), ["human-tab"]);
  assert.deepEqual(approvalBaselineIds(["target-tab", "human-tab"], ""), ["target-tab", "human-tab"]);
  assert.ok(/startedAt,\s*\n\s*logDir: config\.logDir/.test(source), "startApprover forwards startedAt into startCardApprover");
  assert.equal((source.match(/startedAt: delegateStartedAt/g) || []).length, 1, "fallback scan uses the same delegate start time");
});
test("downloadFile keeps a partial .part after a dropped connection and resumes it with a Range request", async () => {
  const payload = Buffer.alloc(200 * 1024, 0x5a);
  const good = crypto.createHash("sha256").update(payload).digest("hex");
  const seen = [];
  const server = http.createServer((req, res) => {
    const range = req.headers.range || null;
    seen.push(range);
    const m = /^bytes=(\d+)-$/.exec(range || "");
    if (!m) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": payload.length });
      res.write(payload.subarray(0, 80000));
      setTimeout(() => res.destroy(), 30);
      return;
    }
    const start = Number(m[1]);
    res.writeHead(206, { "content-type": "application/octet-stream", "content-length": payload.length - start, "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` });
    res.end(payload.subarray(start));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-resume-"));
  try {
    const url = `http://127.0.0.1:${server.address().port}/asset`;
    const dest = path.join(dir, "resumable.bin");
    const got = await downloadFile(url, dest, good);
    assert.equal(got, good);
    assert.equal(fs.readFileSync(dest).equals(payload), true, "the resumed file is byte-identical");
    assert.ok(seen.length >= 2, "the first attempt died mid-body and was retried");
    assert.equal(seen[0], null, "first request asked for the whole file");
    assert.match(seen[1] || "", /^bytes=[1-9]\d*-$/, "the retry asked for the remaining bytes, not byte 0");
    assert.equal(fs.existsSync(dest + ".part"), false, "the .part is renamed to the final file");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("discardPartialAfterDownloadError keeps partials on network faults but drops them on checksum/HTTP-refused errors", () => {
  assert.equal(discardPartialAfterDownloadError("socket hang up"), false);
  assert.equal(discardPartialAfterDownloadError("terminated"), false);
  assert.equal(discardPartialAfterDownloadError("download stalled for 30s"), false);
  assert.equal(discardPartialAfterDownloadError("checksum mismatch for https://x: got abc"), true);
  assert.equal(discardPartialAfterDownloadError("download https://x -> HTTP 404"), true);
  assert.equal(discardPartialAfterDownloadError("download https://x -> HTTP 403"), true);
  assert.equal(discardPartialAfterDownloadError("server rejected the resume offset; restarting from byte 0"), true);
});

test("downloadFile removes the .part file after a checksum mismatch", async () => {
  const body = Buffer.from("corrupt me please");
  const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(body); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-corrupt-"));
  try {
    const url = `http://127.0.0.1:${server.address().port}/asset`;
    const dest = path.join(dir, "corrupt.bin");
    await assert.rejects(() => downloadFile(url, dest, "0".repeat(64)), /checksum mismatch/i);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(dest + ".part"), false, "corrupt bytes are not kept for resuming");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("appendLogWithRotate rotates before the active file exceeds maxBytes and keeps one backup", () => {
  assert.equal(LOG_ROTATE_MAX_BYTES, 5 * 1024 * 1024);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-rotate-"));
  const file = path.join(dir, "proxy.log");
  try {
    const lines = Array.from({ length: 10 }, (_, i) => "line-" + String(i).padStart(4, "0") + "-" + "x".repeat(20) + "\n");
    assert.equal(Buffer.byteLength(lines[0]), 31);
    for (const line of lines.slice(0, 4)) appendLogWithRotate(file, line, 128);
    assert.equal(fs.statSync(file).size, 124);
    assert.equal(fs.existsSync(file + ".1"), false);
    // The fifth line would push the active file past 128 bytes: rotate first.
    appendLogWithRotate(file, lines[4], 128);
    assert.equal(fs.statSync(file + ".1").size, 124);
    assert.equal(fs.readFileSync(file + ".1", "utf8"), lines.slice(0, 4).join(""));
    assert.equal(fs.readFileSync(file, "utf8"), lines[4]);
    for (const line of lines.slice(5)) appendLogWithRotate(file, line, 128);
    assert.ok(fs.statSync(file).size <= 128, "active log stays within maxBytes");
    assert.equal(fs.readFileSync(file + ".1", "utf8"), lines.slice(4, 8).join(""), "backup holds the previous generation");
    assert.equal(fs.readFileSync(file, "utf8"), lines.slice(8).join(""));
    assert.deepEqual(fs.readdirSync(dir).sort(), ["proxy.log", "proxy.log.1"], "only one backup is kept");
    // A missing parent directory is created, and a nonexistent file is not an error.
    const nested = path.join(dir, "nested", "new.log");
    appendLogWithRotate(nested, "first\n", 128);
    assert.equal(fs.readFileSync(nested, "utf8"), "first\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("tunnel reconnect backoff grows 5s to a 60s cap without ever going higher", () => {
  assert.deepEqual([...TUNNEL_RECONNECT_BACKOFF_MS], [5000, 10000, 20000, 30000, 60000]);
  assert.deepEqual([1, 2, 3, 4, 5].map(tunnelReconnectDelay), [5000, 10000, 20000, 30000, 60000]);
  assert.equal(tunnelReconnectDelay(6), 60000);
  assert.equal(tunnelReconnectDelay(7), 60000);
  assert.equal(tunnelReconnectDelay(1000), 60000);
  // Defensive handling for invalid / fractional attempts never yields an unbounded delay.
  assert.equal(tunnelReconnectDelay(0), 5000);
  assert.equal(tunnelReconnectDelay(-4), 5000);
  assert.equal(tunnelReconnectDelay(NaN), 5000);
  assert.equal(tunnelReconnectDelay(undefined), 5000);
  assert.equal(tunnelReconnectDelay(2.9), 10000);
  assert.equal(tunnelReconnectDelay("3"), 20000);
  for (let i = 1; i <= 200; i++) assert.ok(tunnelReconnectDelay(i) <= 60000);
});

test("tunnel reconnects never consume the local gateway crash circuit breaker", () => {
  assert.equal(canRestartLocalProcess(0, 5), true);
  assert.equal(canRestartLocalProcess(4, 5), true);
  assert.equal(canRestartLocalProcess(5, 5), false);
  assert.equal(canRestartLocalProcess(99, 5), false);
  assert.equal(canRestartLocalProcess(0, 0), false);
  assert.equal(canRestartLocalProcess(-3, 5), true);
  // Even after hundreds of tunnel reconnect attempts the local crash budget is untouched.
  let tunnelReconnects = 0;
  let localCrashRestarts = 0;
  for (let i = 0; i < 300; i++) {
    tunnelReconnects += 1;
    assert.ok(tunnelReconnectDelay(tunnelReconnects) <= 60000);
    assert.equal(canRestartLocalProcess(localCrashRestarts, 5), true, "tunnel reconnect must not trip the local breaker");
  }
  // The local breaker still stops after exactly five real local crashes.
  let gatewayStarts = 0;
  for (let tick = 0; tick < 20; tick++) {
    if (canRestartLocalProcess(localCrashRestarts, 5)) {
      localCrashRestarts += 1;
      gatewayStarts += 1;
    }
  }
  assert.equal(gatewayStarts, 5);
  assert.equal(localCrashRestarts, 5);
  assert.equal(canRestartLocalProcess(localCrashRestarts, 5), false);
});

test("supervisor status reports tunnel reconnects and local crashes as separate counters", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gemlatch-watchdog-"));
  try {
    const cfg = normalizeConfig({
      gemlatchDir: dir,
      workspace: dir,
      hostname: "gemlatch.example.com",
      keyFile: path.join(dir, "secret.key"),
      proxyPort: 43306,
      gatewayPort: 43307,
      enableTunnel: true,
    });
    const sup = new GemLatchSupervisor(cfg);
    sup.startedAt = new Date().toISOString();
    sup.proxy = {};
    sup.localCrashRestarts = 2;
    sup.tunnelReconnects = 7;
    sup.tunnelBackoffMs = 60000;
    sup.tunnelNextRetryAt = Date.now() + 60000;
    const st = sup.status();
    assert.equal(st.localCrashRestarts, 2);
    assert.equal(st.tunnelReconnects, 7);
    assert.equal(st.tunnelReconnectBackoffMs, 60000);
    assert.ok(typeof st.tunnelNextRetryAt === "string" && !Number.isNaN(Date.parse(st.tunnelNextRetryAt)));
    assert.equal("restartCount" in st, false, "the old shared restart counter is gone");

    // First missing-tunnel schedule uses the 5s rung without spending a local crash restart.
    sup.localCrashRestarts = 0;
    sup.tunnelReconnects = 0;
    sup.tunnelBackoffMs = 0;
    sup.tunnelNextRetryAt = 0;
    const before = Date.now();
    sup._scheduleTunnelReconnect();
    try {
      assert.equal(sup.localCrashRestarts, 0);
      assert.equal(sup.tunnelReconnects, 0);
      assert.equal(sup.tunnelBackoffMs, 5000);
      assert.ok(sup.tunnelNextRetryAt >= before + 4900 && sup.tunnelNextRetryAt <= Date.now() + 5100);
      assert.ok(sup.tunnelRetryTimer, "a reconnect timer is pending");
    } finally {
      clearTimeout(sup.tunnelRetryTimer);
      sup.tunnelRetryTimer = null;
      sup.tunnelNextRetryAt = 0;
      // Drain the queued no-op chain and remove temp files created by the log line.
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
});

test("offscreenBrowserWindow is opt-in, overrides throttling, and yields to headless or forceVisible", () => {
  const plain = normalizeConfig({ browserMode: "background" });
  assert.equal(plain.offscreenBrowserWindow, false);
  const plainPlan = new GemLatchSupervisor(plain).browserLaunchArgs();
  assert.equal(plainPlan.offscreen, false);
  assert.ok(plainPlan.args.includes("--start-minimized"));
  assert.ok(!plainPlan.args.includes("--window-position=-32000,-32000"));

  const offCfg = normalizeConfig({ browserMode: "background", offscreenBrowserWindow: true });
  assert.equal(offCfg.offscreenBrowserWindow, true);
  const offSup = new GemLatchSupervisor(offCfg);
  const plan = offSup.browserLaunchArgs();
  assert.equal(plan.offscreen, true);
  assert.equal(plan.mode, "background");
  assert.ok(plan.args.includes("--window-position=-32000,-32000"));
  assert.ok(!plan.args.includes("--start-minimized"), "offscreen must not also be minimized");
  for (const flag of ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion"]) {
    assert.ok(plan.args.includes(flag), "missing " + flag);
  }
  assert.equal(offSup.status().offscreenBrowserWindow, true);
  assert.equal(new GemLatchSupervisor(plain).status().offscreenBrowserWindow, false);

  const forced = offSup.browserLaunchArgs(true);
  assert.equal(forced.offscreen, false, "a human-facing card must bring a real on-screen window");
  assert.equal(forced.mode, "visible");
  assert.ok(!forced.args.includes("--window-position=-32000,-32000"));

  const headless = new GemLatchSupervisor(normalizeConfig({ browserMode: "headless", offscreenBrowserWindow: true })).browserLaunchArgs();
  assert.equal(headless.offscreen, false);
  assert.ok(headless.args.includes("--headless=new"));
  assert.ok(!headless.args.includes("--window-position=-32000,-32000"));
});

test("new installs default to truly headless while explicit headed modes still work", () => {
  // v1.0.14: omit browserMode means no desktop window at all, not minimized-but-headed.
  const implicit = normalizeConfig({});
  assert.equal(implicit.browserMode, "headless");
  assert.equal(implicit.autoApproveCards, false, "headless must not silently turn on autoApproval");
  assert.equal(implicit.autoApproveMode, "always");
  const defaultPlan = new GemLatchSupervisor(implicit).browserLaunchArgs();
  assert.equal(defaultPlan.mode, "headless");
  assert.equal(defaultPlan.offscreen, false);
  assert.ok(defaultPlan.args.includes("--headless=new"));
  assert.ok(defaultPlan.args.includes("--disable-blink-features=AutomationControlled"));
  for (const headed of ["--start-minimized", "--window-position=-32000,-32000"]) assert.ok(!defaultPlan.args.includes(headed), "default headless must not include " + headed);
  for (const missingMode of [{}, { browserMode: "nope" }, { browserMode: "" }, { browserMode: null }]) assert.equal(normalizeConfig(missingMode).browserMode, "headless");

  // Opt-in headed modes keep their previous flags; forceVisible still yields a real window.
  const bg = new GemLatchSupervisor(normalizeConfig({ browserMode: "background" }));
  const bgPlan = bg.browserLaunchArgs();
  assert.equal(bgPlan.mode, "background");
  assert.ok(bgPlan.args.includes("--start-minimized"));
  assert.ok(!bgPlan.args.includes("--headless=new"));
  const vis = new GemLatchSupervisor(normalizeConfig({ browserMode: "visible" }));
  assert.equal(vis.status().browserMode, "visible");
  const visPlan = vis.browserLaunchArgs();
  assert.equal(visPlan.mode, "visible");
  assert.ok(!visPlan.args.includes("--headless=new"));
  assert.ok(!visPlan.args.includes("--start-minimized"));
  const forced = bg.browserLaunchArgs(true);
  assert.equal(forced.mode, "visible");
  assert.ok(!forced.args.includes("--headless=new"));
});

test("delegate async jobs persist a spec, report running, and expose completed or failed results", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-jobs-"));
  try {
    const runtimeDir = path.join(dir, "runtime");
    const cfg = normalizeConfig({ runtimeDir, workspace: dir, gemlatchDir: dir });
    const id = createDelegateJobId(1700000000000, () => "AB-Cd12");
    assert.match(id, /^dgj_[a-z0-9]+_[a-z0-9]+$/);
    let call = null;
    const fakeChild = { pid: 43210, unref() {}, once() {} };
    const started = startDelegateJob(cfg, { prompt: "read only", mode: "new", timeoutSec: 30 }, {
      spawnImpl: (exe, args, opts) => { call = { exe, args, opts }; return fakeChild; },
      cwd: dir,
      scriptPath: "C:\\fake\\index.js",
      jobId: id,
    });
    assert.deepEqual(started, { jobId: id, status: "running" });
    assert.equal(call.exe, process.execPath);
    assert.deepEqual(call.args.slice(0, 2), ["C:\\fake\\index.js", "--gemlatch-job"]);
    const paths = delegateJobPaths(runtimeDir, id);
    assert.equal(call.args[2], paths.spec);
    assert.equal(call.opts.stdio, "ignore");
    assert.equal(call.opts.windowsHide, true);
    const spec = JSON.parse(fs.readFileSync(paths.spec, "utf8"));
    assert.equal(spec.jobId, id);
    assert.equal(spec.cwd, dir);
    assert.equal(spec.args.prompt, "read only");
    assert.equal(spec.args["async"], undefined, "the control flag is stripped before dispatch");
    assert.equal(spec.config.runtimeDir, runtimeDir);
    assert.equal(spec.config.offscreenBrowserWindow, false);
    assert.equal(fs.readFileSync(paths.pid, "utf8"), "43210");
    assert.deepEqual(getDelegateJobStatus(runtimeDir, id, { isAlive: () => true }), { jobId: id, status: "running" });

    const finishedAt = "2026-12-23T10:00:00.000Z";
    fs.writeFileSync(paths.result, JSON.stringify({ kind: "result", result: { ok: true, exitCode: 0, report: { summary: "done" } }, finishedAt }));
    const done = getDelegateJobStatus(runtimeDir, id, { isAlive: () => false });
    assert.equal(done.status, "completed");
    assert.equal(done.ok, true);
    assert.equal(done.finishedAt, finishedAt);
    assert.equal(done.result.report.summary, "done");

    const second = "dgj_second_abc123";
    const secondPaths = delegateJobPaths(runtimeDir, second);
    fs.mkdirSync(secondPaths.dir, { recursive: true });
    fs.writeFileSync(secondPaths.spec, "{}");
    fs.writeFileSync(secondPaths.pid, "555");
    assert.equal(getDelegateJobStatus(runtimeDir, second, { isAlive: () => true }).status, "running");
    const lost = getDelegateJobStatus(runtimeDir, second, { isAlive: () => false });
    assert.equal(lost.status, "failed");
    assert.match(lost.error, /without writing a result/);
    const recent = new Date(Date.parse(finishedAt) + 10 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(secondPaths.result, JSON.stringify({ kind: "runner_error", error: "boom", finishedAt: recent }));
    const broke = getDelegateJobStatus(runtimeDir, second, { isAlive: () => true });
    assert.equal(broke.status, "failed");
    assert.equal(broke.error, "boom");

    assert.equal(delegateJobPaths(runtimeDir, "../escape"), null);
    const invalid = getDelegateJobStatus(runtimeDir, "../escape");
    assert.equal(invalid.status, "unknown");
    assert.equal(invalid.error, "invalid-job-id");
    assert.equal(getDelegateJobStatus(runtimeDir, "dgj_missing_abc").error, "job-not-found");

    const removed = pruneDelegateJobs(runtimeDir, Date.parse(finishedAt) + 8 * 24 * 60 * 60 * 1000);
    assert.equal(removed, 3);
    for (const file of [paths.result, paths.spec, paths.pid]) assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(secondPaths.result), true, "other unfinished or recent jobs are untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startDelegateJob removes its spec when the background spawn throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-jobs-fail-"));
  try {
    const runtimeDir = path.join(dir, "runtime");
    const cfg = normalizeConfig({ runtimeDir, workspace: dir, gemlatchDir: dir });
    const id = "dgj_throw_abc123";
    assert.throws(() => startDelegateJob(cfg, { prompt: "x" }, { jobId: id, cwd: dir, spawnImpl: () => { throw new Error("spawn failed"); } }), /spawn failed/);
    assert.equal(fs.existsSync(delegateJobPaths(runtimeDir, id).spec), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1.0.12: explicit Gemini conversation selection and stale-pointer recovery
// ---------------------------------------------------------------------------

test("Gemini conversation URLs are strictly https on the Gemini origin and canonicalized", () => {
  assert.equal(normalizeGeminiConversationUrl("https://gemini.google.com/app/3d79f93f671689d1"), "https://gemini.google.com/app/3d79f93f671689d1");
  assert.equal(normalizeGeminiConversationUrl("  https://gemini.google.com/app/abc_123-XYZ/?hl=en#frag  "), "https://gemini.google.com/app/abc_123-XYZ");
  assert.equal(normalizeGeminiConversationUrl("https://gemini.google.com/u/0/app/abc_123-XYZ"), "https://gemini.google.com/app/abc_123-XYZ");
  assert.equal(normalizeGeminiConversationUrl("https://GEMINI.google.com/app/abc"), "https://gemini.google.com/app/abc");
  for (const bad of ["http://gemini.google.com/app/abc", "https://gemini.google.com.evil.test/app/abc", "https://evil.gemini.google.com/app/abc", "https://user:pass@gemini.google.com/app/abc", "https://gemini.google.com:444/app/abc", "https://gemini.google.com/app", "https://gemini.google.com/app/", "https://gemini.google.com/app/abc/extra", "https://gemini.google.com/share/abc", "https://gemini.google.com/u/x/app/abc", "https://gemini.google.com/app/abc%20def", "", "   ", null, undefined, 42, {}]) {
    assert.equal(normalizeGeminiConversationUrl(bad), null, "must reject " + String(bad));
  }
  assert.equal(conversationTitleLabel("  Dsh-gemlatch 插件功能优化方案 - Google Gemini "), "Dsh-gemlatch 插件功能优化方案");
  assert.equal(conversationTitleLabel("Foo – Gemini"), "Foo");
  assert.equal(normalizeConversationTitle("  Foo   BAR - Google Gemini "), "foo bar");
  assert.equal(conversationTitleLabel(null), "");
});

test("conversation title selection is exact, deduplicated by chat URL, and refuses ambiguity", () => {
  const targets = [
    { id: "h1", type: "page", url: "https://gemini.google.com/app/human1", title: "My Notes - Google Gemini" },
    { id: "other-origin", type: "page", url: "https://example.test/app/human1", title: "My Notes - Google Gemini" },
    { id: "blank", type: "page", url: "https://gemini.google.com/app", title: "Gemini" },
    { id: "h1-again", type: "page", url: "https://gemini.google.com/u/0/app/human1?x=1", title: "My Notes - Google Gemini" },
    { id: "a", type: "page", url: "https://gemini.google.com/app/a", title: "Same - Google Gemini" },
    { id: "b", type: "page", url: "https://gemini.google.com/app/b", title: "Same - Google Gemini" },
    { id: "worker", type: "service_worker", url: "https://gemini.google.com/app/worker", title: "My Notes - Google Gemini" },
  ];
  const open = listOpenConversations(targets);
  assert.deepEqual(open.map((t) => t.id), ["h1", "a", "b"]);
  const one = selectConversationByTitle(targets, "  my   NOTES ");
  assert.equal(one.ok, true);
  assert.equal(one.matchedBy, "title");
  assert.equal(one.id, "h1");
  assert.equal(one.title, "My Notes");
  assert.equal(one.url, "https://gemini.google.com/app/human1");
  const many = selectConversationByTitle(targets, "Same - Google Gemini");
  assert.equal(many.ok, false);
  assert.equal(many.code, "conversation_ambiguous");
  assert.deepEqual(many.candidates.map((c) => c.url), ["https://gemini.google.com/app/a", "https://gemini.google.com/app/b"]);
  const none = selectConversationByTitle(targets, "Missing chat");
  assert.equal(none.ok, false);
  assert.equal(none.code, "conversation_not_found");
  assert.equal(none.candidates.length, 3);
  assert.ok(none.candidates.every((c) => c.url.startsWith("https://gemini.google.com/app/")));
  assert.equal(selectConversationByTitle(targets, "   ").code, "invalid_conversation_title");
  assert.equal(selectConversationByTitle([], "whatever").code, "conversation_not_found");
});

test("conversation plans distinguish explicit URL, title lookup, saved chat_url and missing pointer", () => {
  const urlPlan = planConversationTarget({ conversation: "https://gemini.google.com/app/abc?x=1" });
  assert.deepEqual({ ok: urlPlan.ok, matchedBy: urlPlan.matchedBy, url: urlPlan.url }, { ok: true, matchedBy: "url", url: "https://gemini.google.com/app/abc" });
  const badUrl = planConversationTarget({ conversation: "https://evil.test/app/abc" });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, "invalid_conversation_url");
  const empty = planConversationTarget({ conversation: "   " });
  assert.equal(empty.code, "invalid_conversation");
  const title = planConversationTarget({ conversation: "My Notes", savedSession: { chat_url: "https://gemini.google.com/app/ignored" } });
  assert.deepEqual({ ok: title.ok, matchedBy: title.matchedBy, title: title.title, needsTitleMatch: title.needsTitleMatch }, { ok: true, matchedBy: "title", title: "My Notes", needsTitleMatch: true });
  const saved = planConversationTarget({ savedSession: { target_id: "STALE-DEAD-TAB", chat_url: "https://gemini.google.com" + "/u/0/app/saved-id?hl=en" } });
  assert.deepEqual({ ok: saved.ok, matchedBy: saved.matchedBy, url: saved.url }, { ok: true, matchedBy: "saved", url: "https://gemini.google.com/app/saved-id" });
  assert.equal(planConversationTarget({ savedSession: null }).code, "no_saved_conversation");
  assert.equal(planConversationTarget({ savedSession: { target_id: "tab", chat_url: "javascript:alert(1)" } }).code, "no_saved_conversation");
});

test("readSavedDelegateSession reads only the workspace pointer and ignores a bad JSON pointer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-session-read-"));
  try {
    assert.equal(readSavedDelegateSession({ workspace: dir }), null);
    fs.mkdirSync(path.join(dir, ".mcp-trash"), { recursive: true });
    const file = path.join(dir, ".mcp-trash", "delegate-session.json");
    fs.writeFileSync(file, "{not json");
    assert.equal(readSavedDelegateSession({ workspace: dir }), null);
    const session = { target_id: "old-tab", chat_url: "https://gemini.google.com/app/abc", ui_mode: "chat" };
    fs.writeFileSync(file, JSON.stringify(session));
    const found = readSavedDelegateSession({ workspace: dir });
    assert.equal(found.session.chat_url, session.chat_url);
    assert.equal(found.path.endsWith(path.join(".mcp-trash", "delegate-session.json")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureConversationTab reuses an exact open chat or opens a new tab without touching others", async () => {
  const wanted = "https://gemini.google.com/app/target-id";
  const existing = { id: "human-tab", type: "page", url: "https://gemini.google.com" + "/u/0/app/target-id?hl=en", title: "My Notes - Google Gemini" };
  let targets = [existing];
  const opened = [];
  const reuse = await ensureConversationTab({ url: wanted }, {
    port: "9222",
    listTargets: async () => targets,
    openTarget: async () => { throw new Error("must not open when the exact chat is already present"); },
  });
  assert.equal(reuse.ok, true);
  assert.equal(reuse.created, false);
  assert.equal(reuse.id, "human-tab");
  assert.equal(reuse.title, "My Notes");
  assert.equal(reuse.url, existing.url);
  targets = [];
  const open = await ensureConversationTab({ url: wanted }, {
    port: "9222",
    listTargets: async () => targets,
    openTarget: async (port, url) => {
      opened.push({ port, url });
      const fresh = { id: "gemini-new", type: "page", url, title: "My Notes - Google Gemini" };
      targets = [fresh];
      return fresh;
    },
  });
  assert.deepEqual(opened, [{ port: "9222", url: wanted }]);
  assert.equal(open.ok, true);
  assert.equal(open.created, true);
  assert.equal(open.url, wanted);
  assert.equal(open.title, "My Notes");
  const unavailable = await ensureConversationTab({ url: wanted }, { port: "9222", listTargets: async () => [], openTarget: async () => null });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "cdp_unavailable");
  assert.equal((await ensureConversationTab({ url: "http://bad" }, { port: "9222" })).code, "invalid_conversation_url");
});

test("buildDelegateArgs uses --tab-url only for explicit continue targets", () => {
  const cfg = { gatewayPort: 3007, cdpPort: 9222, mention: "Gemlatch", uiMode: "chat", webModel: "Neon" };
  const bare = buildDelegateArgs(cfg, { prompt: "hi", mode: "continue" }).args;
  assert.ok(bare.includes("--continue"));
  assert.equal(bare.includes("--tab-url"), false);
  const target = "https://gemini.google.com/app/target-id";
  const pinned = buildDelegateArgs(cfg, { prompt: "hi", mode: "continue", tabUrl: target }).args;
  assert.equal(pinned.includes("--new-chat"), false);
  assert.equal(pinned[pinned.indexOf("--tab-url") + 1], target);
  const fresh = buildDelegateArgs(cfg, { prompt: "hi", mode: "new", tabUrl: target }).args;
  assert.ok(fresh.includes("--new-chat"));
  assert.equal(fresh.includes("--tab-url"), false);
  const dangerous = buildDelegateArgs(cfg, { prompt: "hi", mode: "continue", tabUrl: "javascript:alert(1)" }).args;
  assert.equal(dangerous[dangerous.indexOf("--tab-url") + 1], "javascript:alert(1)", "buildDelegateArgs only serializes; resolve/ensureConversationTab is the strict gate before it");
});

test("dispatch preflight rejects conflicting or invalid destination before any external call", async () => {
  const cfg = { gatewayPort: 3007, cdpPort: 1, mention: "Gemlatch", workspace: os.tmpdir(), enableBrowserAutoLaunch: false };
  const conflict = await dispatchDelegate(cfg, null, { prompt: "hello", mode: "new", conversation: "https://gemini.google.com/app/abc" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.exitCode, 1);
  assert.equal(conflict.retried, false);
  assert.equal(conflict.report, undefined);
  assert.equal(conflict.policy.status, "conversation_target_error");
  assert.equal(conflict.error.code, "conflicting_conversation_mode");
  const invalid = await dispatchDelegate(cfg, null, { prompt: "hello", conversation: "http://evil.test/app/abc" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.exitCode, 1);
  assert.equal(invalid.error.code, "invalid_conversation_url");
  const empty = await dispatchDelegate(cfg, null, { prompt: "hello", conversation: "" });
  assert.equal(empty.error.code, "invalid_conversation");
});

test("an explicit legacy conversation retries without optional UI gates on the exact same tab", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-legacy-gate-"));
  const log = path.join(tmp, "calls.ndjson");
  const script = "const fs = require(\"node:fs\");\nconst args = process.argv.slice(2);\nfs.appendFileSync(process.env.GEMLATCH_TEST_LOG, JSON.stringify(args) + \"\\n\");\nif (args.includes(\"--ui-mode\")) {\n  const legacy = process.env.GEMLATCH_TEST_SCENARIO === \"legacy\";\n  const detail = legacy\n    ? \"cannot verify required --ui-mode 'chat' on --continue tab (saved session ui_mode: None); start a fresh tab with --new-chat\"\n    : \"cannot verify required --ui-mode 'chat' on --continue tab (saved session ui_mode: chat); start a fresh tab with --new-chat\";\n  console.log(JSON.stringify({ detail, exit_code: 13, ok: false, reason: \"gate_mismatch\" }));\n  process.exit(13);\n}\nconsole.log(JSON.stringify({ task_id: \"task_fake_legacy\", status: \"completed\", exit_code: 0, chat_url: \"https://gemini.google.com/app/legacy-id\", target_id: \"tab-legacy\", summary: \"LEGACY-FALLBACK-OK\" }));";
  fs.writeFileSync(path.join(tmp, "delegate"), script, "utf8");
  const legacyUrl = "https://gemini.google.com/app/legacy-id";
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/json/version") res.end(JSON.stringify({ Browser: "Edg/159.0.0.0" }));
    else if (req.url === "/json/list") res.end(JSON.stringify([{ id: "tab-legacy", type: "page", url: legacyUrl, title: "Legacy chat", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/tab-legacy" }]));
    else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const oldCwd = process.cwd();
  const oldLog = process.env.GEMLATCH_TEST_LOG;
  const oldScenario = process.env.GEMLATCH_TEST_SCENARIO;
  try {
    process.chdir(tmp);
    process.env.GEMLATCH_TEST_LOG = log;
    process.env.GEMLATCH_TEST_SCENARIO = "legacy";
    const cfg = { gemlatchExe: process.execPath, gatewayPort: 3007, cdpPort: server.address().port, mention: "Gemlatch", uiMode: "chat", webModel: "Neon", workspace: tmp, enableBrowserAutoLaunch: false, autoApproveCards: false };
    const ok = await dispatchDelegate(cfg, null, { prompt: "hi", conversation: legacyUrl, timeoutSec: 5 });
    assert.equal(ok.ok, true);
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.retried, true);
    assert.equal(ok.report.summary, "LEGACY-FALLBACK-OK");
    assert.equal(ok.conversation.matchedBy, "url");
    assert.equal(ok.conversation.createdTab, false);
    assert.equal(ok.conversation.legacyGateFallback, true);
    let calls = fs.readFileSync(log, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].includes("--ui-mode"), true);
    assert.equal(calls[0].includes("--web-model"), true);
    assert.equal(calls[1].includes("--ui-mode"), false);
    assert.equal(calls[1].includes("--web-model"), false);
    for (const args of calls) {
      assert.equal(args.includes("--continue"), true);
      assert.equal(args[args.indexOf("--tab-url") + 1], legacyUrl);
    }
    assert.equal(isLegacyConversationGate({ detail: "cannot verify required --ui-mode 'chat' on --continue tab (saved session ui_mode: None); start a fresh tab with --new-chat" }), true);
    assert.equal(isLegacyConversationGate({ detail: "cannot verify required --ui-mode 'chat' on --continue tab (saved session ui_mode: chat); start a fresh tab with --new-chat" }), false);
    assert.equal(isLegacyConversationGate({ detail: "cannot verify required --web-model 'Neon'" }), false);
    assert.equal(isLegacyConversationGate(null), false);
    fs.writeFileSync(log, "");
    process.env.GEMLATCH_TEST_SCENARIO = "real-mismatch";
    const blocked = await dispatchDelegate(cfg, null, { prompt: "hi", conversation: legacyUrl, timeoutSec: 5 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.exitCode, 13);
    assert.equal(blocked.retried, false);
    assert.equal(blocked.conversation.legacyGateFallback, undefined);
    calls = fs.readFileSync(log, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls.length, 1, "a genuine UI-mode mismatch must stay fail-closed with one call");
  } finally {
    process.chdir(oldCwd);
    if (oldLog === undefined) delete process.env.GEMLATCH_TEST_LOG; else process.env.GEMLATCH_TEST_LOG = oldLog;
    if (oldScenario === undefined) delete process.env.GEMLATCH_TEST_SCENARIO; else process.env.GEMLATCH_TEST_SCENARIO = oldScenario;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("parseMentionSelectionFailure extracts only redacted stage and candidate evidence", () => {
  const one = "Gemini Web could not confirm selection of @Gemlatch (stage=option_not_clicked, candidates=[Gemlatch cptlu])";
  assert.deepEqual(parseMentionSelectionFailure({ detail: one }), { mention: "Gemlatch", stage: "option_not_clicked", candidates: ["Gemlatch cptlu"] });
  assert.deepEqual(parseMentionSelectionFailure({ detail: "prefix: " + one + " suffix" }), { mention: "Gemlatch", stage: "option_not_clicked", candidates: ["Gemlatch cptlu"] });
  assert.deepEqual(parseMentionSelectionFailure({ detail: "could not confirm selection of @My App (stage=chip_not_confirmed, candidates=[ My App ,  Other  ,, ])" }), { mention: "My App", stage: "chip_not_confirmed", candidates: ["My App", "Other"] });
  assert.deepEqual(parseMentionSelectionFailure({ detail: "could not confirm selection of @Gemlatch (stage=menu_not_found)" }), { mention: "Gemlatch", stage: "menu_not_found", candidates: [] });
  assert.deepEqual(parseMentionSelectionFailure({ detail: "could not confirm selection of @Gemlatch (stage=option_not_clicked, candidates=[])" }), { mention: "Gemlatch", stage: "option_not_clicked", candidates: [] });
  for (const report of [null, undefined, {}, { detail: "" }, { detail: "CDP websocket refused" }, { detail: "Gemini Web could not confirm selection of @Gemlatch" }, { detail: 42 }, "text"]) {
    assert.equal(parseMentionSelectionFailure(report), null);
  }
  const many = Array.from({ length: 14 }, (_, i) => "Candidate " + i).join(", ");
  const capped = parseMentionSelectionFailure({ detail: "could not confirm selection of @Short (stage=option_not_clicked, candidates=[" + many + "])" });
  assert.equal(capped.candidates.length, MENTION_FAILURE_MAX_CANDIDATES);
  assert.equal(capped.candidates[9], "Candidate 9");
  const longMention = "A B ".repeat(50).trim();
  const longCandidate = "candidate " + "word ".repeat(30);
  const bounded = parseMentionSelectionFailure({ detail: "could not confirm selection of @" + longMention + " (stage=option_not_clicked, candidates=[  " + longCandidate + "  ])" });
  assert.equal(bounded.mention.length, MENTION_FAILURE_TEXT_LIMIT);
  assert.equal(bounded.candidates[0].length, MENTION_FAILURE_TEXT_LIMIT);
  assert.equal(bounded.candidates[0], longCandidate.replace(/\s+/g, " ").trim().slice(0, MENTION_FAILURE_TEXT_LIMIT));
  const privateValue = "Z".repeat(43);
  const hidden = parseMentionSelectionFailure({ detail: "could not confirm selection of @Gemlatch (stage=option_not_clicked, candidates=[Gemlatch https://private.example/mcp/" + privateValue + ", " + privateValue + "])" });
  assert.equal(JSON.stringify(hidden).includes(privateValue), false);
  assert.equal(JSON.stringify(hidden).includes("private.example"), false);
  assert.match(hidden.candidates.join(" "), /redacted/);
});

async function withMentionDispatchHarness(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-mention-failure-"));
  const log = path.join(tmp, "calls.ndjson");
  const script = [
    "const fs = require(\"node:fs\");",
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(process.env.GEMLATCH_TEST_LOG, JSON.stringify(args) + \"\\n\");",
    "const mode = process.env.GEMLATCH_TEST_SCENARIO;",
    "const count = fs.readFileSync(process.env.GEMLATCH_TEST_LOG, \"utf8\").trim().split(/\\r?\\n/).filter(Boolean).length;",
    "function fail(detail) { console.log(JSON.stringify({ detail, exit_code: 12, ok: false, reason: \"cdp_unavailable\" })); process.exit(12); }",
    "function ok() { console.log(JSON.stringify({ task_id: \"task_fake_mention\", status: \"completed\", exit_code: 0, summary: \"MENTION-RETRY-OK\" })); process.exit(0); }",
    "if (mode === \"option\") fail(\"Gemini Web could not confirm selection of @Gemlatch (stage=option_not_clicked, candidates=[Gemlatch cptlu])\");",
    "if (mode === \"menu-persist\") fail(\"Gemini Web could not confirm selection of @Gemlatch (stage=menu_not_found)\");",
    "if (mode === \"menu-success\") { if (count === 1) fail(\"Gemini Web could not confirm selection of @Gemlatch (stage=menu_not_found)\"); ok(); }",
    "if (mode === \"chip-persist\") fail(\"Gemini Web could not confirm selection of @Gemlatch (stage=chip_not_confirmed, candidates=[Gemlatch cptlu])\");",
    "if (mode === \"cdp\") { if (count === 1) fail(\"CDP websocket connection refused\"); ok(); }",
    "process.exit(1);",
  ].join("\n");
  fs.writeFileSync(path.join(tmp, "delegate"), script, "utf8");
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/json/version") res.end(JSON.stringify({ Browser: "Edg/159.0.0.0" }));
    else if (req.url === "/json/list") res.end("[]");
    else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const oldCwd = process.cwd();
  const oldLog = process.env.GEMLATCH_TEST_LOG;
  const oldScenario = process.env.GEMLATCH_TEST_SCENARIO;
  let ensureCalls = 0;
  let waitCalls = 0;
  const supervisor = {
    ensureBrowserCdp: async () => { ensureCalls += 1; return "already-open"; },
    waitGeminiReady: async () => { waitCalls += 1; return true; },
  };
  const cfg = { gemlatchExe: process.execPath, gatewayPort: 3007, cdpPort: server.address().port, mention: "Gemlatch", uiMode: "chat", webModel: "Neon", workspace: tmp, enableBrowserAutoLaunch: false, autoApproveCards: false };
  try {
    process.chdir(tmp);
    await fn({
      reset: (scenario) => { fs.writeFileSync(log, ""); process.env.GEMLATCH_TEST_LOG = log; process.env.GEMLATCH_TEST_SCENARIO = scenario; ensureCalls = 0; waitCalls = 0; },
      dispatch: () => dispatchDelegate(cfg, supervisor, { prompt: "hi", timeoutSec: 5 }),
      calls: () => fs.readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)),
      ensureCalls: () => ensureCalls,
      waitCalls: () => waitCalls,
    });
  } finally {
    process.chdir(oldCwd);
    if (oldLog === undefined) delete process.env.GEMLATCH_TEST_LOG; else process.env.GEMLATCH_TEST_LOG = oldLog;
    if (oldScenario === undefined) delete process.env.GEMLATCH_TEST_SCENARIO; else process.env.GEMLATCH_TEST_SCENARIO = oldScenario;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("option_not_clicked fails once as mention_not_found without relaunching or retrying CDP", async () => {
  await withMentionDispatchHarness(async (h) => {
    h.reset("option");
    const out = await h.dispatch();
    assert.equal(out.ok, false);
    assert.equal(out.exitCode, 12);
    assert.equal(out.retried, false);
    assert.equal(out.policy.status, "mention_not_found");
    assert.equal(out.policy.retryable, false);
    assert.equal(out.policy.action, "check_gemini_connector");
    assert.deepEqual(out.mentionFailure, { mention: "Gemlatch", stage: "option_not_clicked", candidates: ["Gemlatch cptlu"] });
    assert.match(out.policy.hint, /CDP is working/);
    assert.match(out.policy.hint, /@ menu opened/);
    assert.match(out.policy.hint, /Gemlatch cptlu/);
    assert.match(out.policy.hint, /Do not blindly change mention/);
    assert.match(out.policy.hint, /old or disabled connector/);
    assert.match(out.policy.hint, /gemini\.google\.com\/devmode/);
    assert.match(out.policy.hint, /More options -> Use now/);
    assert.equal(out.policy.hint.includes("launch browser CDP"), false);
    assert.equal(h.calls().length, 1);
    assert.equal(h.ensureCalls(), 0);
    // The one wait is the pre-existing cold-start readiness check before the CLI runs.
    assert.equal(h.waitCalls(), 1);
    assert.match(out.report.detail, /option_not_clicked/);
    assert.equal(out.stderr, undefined);
  });
});

test("menu_not_found and chip_not_confirmed retry once, then report mention_selection_failed", async () => {
  await withMentionDispatchHarness(async (h) => {
    h.reset("menu-success");
    const recovered = await h.dispatch();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.exitCode, 0);
    assert.equal(recovered.retried, true);
    assert.equal(recovered.policy.status, "completed");
    assert.equal(recovered.mentionFailure, undefined);
    assert.equal(h.calls().length, 2);
    assert.equal(h.ensureCalls(), 1);
    // One cold-start wait plus one readiness wait before the bounded retry.
    assert.equal(h.waitCalls(), 2);

    h.reset("menu-persist");
    const menu = await h.dispatch();
    assert.equal(menu.ok, false);
    assert.equal(menu.exitCode, 12);
    assert.equal(menu.retried, true);
    assert.equal(menu.policy.status, "mention_selection_failed");
    assert.equal(menu.policy.retryable, false);
    assert.equal(menu.policy.action, "inspect_gemini_page");
    assert.deepEqual(menu.mentionFailure, { mention: "Gemlatch", stage: "menu_not_found", candidates: [] });
    assert.match(menu.policy.hint, /stage=menu_not_found/);
    assert.match(menu.policy.hint, /devmode/);
    assert.match(menu.policy.hint, /Do not blindly change mention/);
    assert.equal(h.calls().length, 2);
    assert.equal(h.ensureCalls(), 1);
    assert.equal(h.waitCalls(), 2);

    h.reset("chip-persist");
    const chip = await h.dispatch();
    assert.equal(chip.exitCode, 12);
    assert.equal(chip.retried, true);
    assert.equal(chip.policy.status, "mention_selection_failed");
    assert.equal(chip.policy.retryable, false);
    assert.equal(chip.policy.action, "inspect_gemini_page");
    assert.deepEqual(chip.mentionFailure, { mention: "Gemlatch", stage: "chip_not_confirmed", candidates: ["Gemlatch cptlu"] });
    assert.match(chip.policy.hint, /Gemlatch cptlu/);
    assert.equal(h.calls().length, 2);
    assert.equal(h.ensureCalls(), 1);
    assert.equal(h.waitCalls(), 2);
  });
});

test("a genuine CDP outage keeps its original relaunch, retry and cdp_unavailable policy", async () => {
  await withMentionDispatchHarness(async (h) => {
    h.reset("cdp");
    const recovered = await h.dispatch();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.retried, true);
    assert.equal(recovered.policy.status, "completed");
    assert.equal(recovered.mentionFailure, undefined);
    assert.equal(h.calls().length, 2);
    assert.equal(h.ensureCalls(), 1);
    assert.equal(h.waitCalls(), 2);
  });
});


test("doWarmup includes delegate tools when live gateway /health reports delegate=true despite allowlist default", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-warmup-live-"));
  const cleanups = [];
  const tools = {};
  const gw = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: "0.8.0", tools: 18, delegate: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  try {
    const gwPort = gw.address().port;
    const allowlistPath = path.join(tmp, "allowlist.toml");
    fs.writeFileSync(allowlistPath, "enable_delegate = false\n[presets.git_readonly]\nread_only = true\nprogram = \"git\"\n");
    const raw = {
      autoStart: false, gemlatchDir: tmp, workspace: tmp, allowlistPath, gatewayPort: gwPort,
      enableTunnel: false, enableBrowserAutoLaunch: false, watchdogEnabled: false,
      logDir: path.join(tmp, "logs"), runtimeDir: path.join(tmp, "runtime"),
    };
    applyPlugin({
      effect(fn) { const d = fn(); if (typeof d === "function") cleanups.push(d); },
      tools: { register(def) { tools[def.name] = def; return () => {}; } },
      get() { return undefined; },
    }, raw);
    const res = await tools.gemlatch_setup.execute({ action: "warmup", run: false });
    assert.equal(res.ran, false);
    assert.ok(res.expected.includes("get_pending_task"));
    assert.ok(res.expected.includes("report_task_done"));
    assert.ok(res.expected.includes("scoped_exec"));
  } finally {
    for (const d of cleanups.reverse()) { try { await d(); } catch {} }
    await new Promise((resolve) => gw.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("supervisor rotates oversized suite log only when no managed child process is open", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-suitelog-rot-"));
  try {
    const cfg = normalizeConfig({ gemlatchDir: tmp, workspace: tmp, logDir: path.join(tmp, "logs"), runtimeDir: path.join(tmp, "runtime") });
    const sup = new GemLatchSupervisor(cfg);
    fs.mkdirSync(cfg.logDir, { recursive: true });
    fs.writeFileSync(sup.logPath, "x".repeat(2048));
    sup.gateway = { pid: 99999 };
    assert.equal(sup._rotateLogIfOversized(1024), false, "must not rotate while gateway holds log fd");
    sup.gateway = null;
    assert.equal(sup._rotateLogIfOversized(1024), true);
    assert.equal(fs.existsSync(sup.logPath), false);
    assert.equal(fs.statSync(sup.logPath + ".1").size, 2048);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("getSetupGuide renders a valid Tailscale endpoint template instead of https:///mcp/<key>", () => {
  const tsCfg = normalizeConfig({ tunnelProvider: "tailscale", tailscalePort: 8443, hostname: "" });
  const guide = getSetupGuide(tsCfg, "devmode_sync");
  const joined = guide.manualSteps.join("\n");
  assert.doesNotMatch(joined, /https:\/\/\/mcp\//);
  assert.match(joined, /\.ts\.net:8443\/mcp\/<key>/);
});

 test("doctor keeps WARN for non-English unknown mode and passes a ready English unified-picker page", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-doctor-unknown-"));
  const probeServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const closed = async (server) => new Promise((resolve) => server.close(resolve));
  try {
    fs.writeFileSync(path.join(dir, "gemlatch.exe"), "probe-placeholder");
    fs.writeFileSync(path.join(dir, "allowlist.toml"), "enable_delegate = false\n");
    const keyFile = path.join(dir, "secret.key"); fs.writeFileSync(keyFile, "A".repeat(43));
    await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const unusedProxy = http.createServer(); const unusedGateway = http.createServer();
    await new Promise((resolve) => unusedProxy.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => unusedGateway.listen(0, "127.0.0.1", resolve));
    const proxyPort = unusedProxy.address().port; const gatewayPort = unusedGateway.address().port;
    await closed(unusedProxy); await closed(unusedGateway);
    const calls = [];
    const cfg = normalizeConfig({ gemlatchDir: dir, workspace: dir, gemlatchExe: path.join(dir, "gemlatch.exe"), allowlistPath: path.join(dir, "allowlist.toml"), keyFile, enableTunnel: false, autoStart: false, enableBrowserAutoLaunch: false, watchdogEnabled: false, browserMode: "headless", cdpPort: probeServer.address().port, proxyPort, gatewayPort, logDir: path.join(dir, "logs"), runtimeDir: path.join(dir, "runtime") });
    const doc = await runDoctor(cfg, { includePublic: false, includeCdp: true, execCmd: async (_exe, args) => { calls.push(args); if (Array.isArray(args) && args[0] === "task") return { stdout: JSON.stringify({ ok: true, probe: { logged_in: true, input_ready: true, ui_mode: "unknown", web_model: "Neon keyboard_arrow_down", page_lang: "zh-CN" } }), stderr: "" }; return { stdout: "0", stderr: "" }; } });
    const ck = doc.checks.find((c) => c.id === "8_cdp_gemini");
    assert.ok(ck); assert.equal(ck.status, "WARN"); assert.match(ck.detail, /ui_mode=unknown, web_model=Neon, page_lang=zh-CN/); assert.match(ck.hint, /English \(US\)/); assert.match(ck.hint, /exit 13/);
    assert.equal(calls.filter((a) => a[0] === "task" && a.includes("probe-cdp")).length, 1);
    assert.equal(doc.summary.warn >= 1, true); assert.equal(doc.summary.fail, doc.checks.filter((c) => c.status === "FAIL").length);
    const callsEn = [];
    const docEn = await runDoctor(cfg, { includePublic: false, includeCdp: true, execCmd: async (_exe, args) => { callsEn.push(args); if (Array.isArray(args) && args[0] === "task") return { stdout: JSON.stringify({ ok: true, probe: { logged_in: true, input_ready: true, ui_mode: null, web_model: "Neon keyboard_arrow_down", page_lang: "en", ready_state: "complete" } }), stderr: "" }; return { stdout: "0", stderr: "" }; } });
    const ckEn = docEn.checks.find((c) => c.id === "8_cdp_gemini");
    assert.ok(ckEn); assert.equal(ckEn.status, "PASS");
    assert.match(ckEn.detail, /logged_in=true, input_ready=true, ui_mode=not-exposed, web_model=Neon, page_lang=en/);
    assert.equal(ckEn.hint || "", "");
    assert.equal(callsEn.filter((a) => a[0] === "task" && a.includes("probe-cdp")).length, 1);
    assert.equal(docEn.summary.warn, doc.summary.warn - 1);
    assert.equal(docEn.summary.pass, doc.summary.pass + 1);
  } finally { probeServer.closeAllConnections?.(); if (probeServer.listening) await closed(probeServer); fs.rmSync(dir, { recursive: true, force: true }); }
 });

 test("getSetupGuide never offers a loopback MCP endpoint when the tunnel is disabled", () => {
  const off = normalizeConfig({ enableTunnel: false, tunnelProvider: "auto", hostname: "legacy.example.com" });
  const guide = getSetupGuide(off, "devmode_sync");
  const joined = guide.manualSteps.join("\n");
  assert.doesNotMatch(joined, /127\.0\.0\.1|localhost|https:\/\/\/mcp|\/mcp\/<key>/);
  assert.match(joined, /disabled/); assert.match(joined, /HTTPS/); assert.match(joined, /Tailscale Funnel/);
 });

 test("both watchdog restart paths rotate the oversized suite log before a child can reopen it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-watchdog-log-"));
  const realSetInterval = globalThis.setInterval; const realClearInterval = globalThis.clearInterval; const realSetTimeout = globalThis.setTimeout; const realClearTimeout = globalThis.clearTimeout;
  let sup = null;
  try {
    const cfg = normalizeConfig({ gemlatchDir: dir, workspace: dir, enableTunnel: true, tunnelProvider: "tailscale", tailscaleExe: "Z:\\no-tailscale.exe", logDir: path.join(dir, "logs"), runtimeDir: path.join(dir, "runtime"), watchdogEnabled: true, watchdogIntervalMs: 10000, watchdogMaxRestarts: 5 });
    sup = new GemLatchSupervisor(cfg);
    fs.mkdirSync(cfg.logDir, { recursive: true });
    const big = Buffer.alloc(LOG_ROTATE_MAX_BYTES + 1, 120);
    fs.writeFileSync(sup.logPath, big);
    let tick = null; globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; }; globalThis.clearInterval = () => {};
    sup.startWatchdog(); assert.equal(typeof tick, "function");
    sup.startedAt = new Date().toISOString(); sup._portOpen = async () => false; sup.writeState = () => {};
    let observed = null;
    sup.startGateway = async () => { observed = { main: fs.existsSync(sup.logPath), backup: fs.existsSync(sup.logPath + ".1") }; return "started"; };
    tick(); await sup.opChain;
    assert.deepEqual(observed, { main: false, backup: true }, "the gateway crash restart rotates before spawning");
    assert.equal(fs.statSync(sup.logPath + ".1").size >= big.length, true);
    sup.stopWatchdog(); // clears the real tunnel-retry timer scheduled by the gateway tick above
    fs.rmSync(sup.logPath + ".1", { force: true }); fs.writeFileSync(sup.logPath, big);
    let scheduled = null; globalThis.setTimeout = (fn, ms) => { scheduled = { fn, ms }; return { unref() {} }; }; globalThis.clearTimeout = () => {};
    sup.opChain = Promise.resolve(); sup.tunnelReconnects = 0; sup.gateway = null; sup.tunnel = null; sup.tailscaleFunnel = null; sup.external.clear();
    sup._scheduleTunnelReconnect(); assert.equal(scheduled.ms, 5000);
    let tunnelObserved = null;
    sup.startTunnel = async () => { tunnelObserved = { main: fs.existsSync(sup.logPath), backup: fs.existsSync(sup.logPath + ".1") }; return "started"; };
    sup.log = () => {};
    scheduled.fn(); await sup.opChain;
    assert.deepEqual(tunnelObserved, { main: false, backup: true }, "the tunnel reconnect rotates before spawning");
    assert.equal(sup.tunnelReconnects, 1); assert.equal(sup.localCrashRestarts, 1, "the earlier gateway restart count is untouched");
  } finally {
    if (sup) { try { sup.stopWatchdog(); } catch {} }
    globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout;
    fs.rmSync(dir, { recursive: true, force: true });
  }
 });
