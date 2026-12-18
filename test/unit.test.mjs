import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig, normalizeHostname, isValidHostname, detectBrowserPath, detectGemlatchDir, detectCloudflaredConfig } from "../lib/config.mjs";
import http from "node:http";
import crypto from "node:crypto";
import { buildCloudflaredConfig, cloudflaredConfigMatches, downloadFile, cloudflaredRouteDnsArgs, ensureLocalAssets, inspectSetup } from "../lib/bootstrap.mjs";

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
