import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig, normalizeHostname, isValidHostname, detectBrowserPath, detectGemlatchDir, detectCloudflaredConfig } from "../lib/config.mjs";
import { buildCloudflaredConfig, cloudflaredConfigMatches } from "../lib/bootstrap.mjs";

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
