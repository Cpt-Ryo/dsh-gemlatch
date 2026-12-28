import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig, resolveTunnelProvider, resolvePublicOrigin, MANAGED_CONFIG_MARKER, detectTailscalePath, TAILSCALE_PORTS, TUNNEL_PROVIDERS } from "../lib/config.mjs";
import { PLUGIN_VERSION, SETTINGS_FIELDS, DEFAULT_CONFIG_VALUES, validateConfigPatch, analyzeConfigImpact } from "../lib/settings-service.mjs";
import * as ts from "../lib/tailscale.mjs";
import { missingLocalAssets, inspectSetup } from "../lib/bootstrap.mjs";
import { buildSetupHealth, buildTunnelHealth } from "../lib/health-aggregator.mjs";
import { runDoctor } from "../lib/doctor.mjs";
import { GemLatchSupervisor } from "../lib/supervisor.mjs";
import { isLocalDirectRequest } from "../lib/proxy.mjs";

const HOST = "demo.tail.ts.net";
const EXE = "C:\\fake-tailscale\\tailscale.exe";
const TARGET = "http://127.0.0.1:3006";
const KEY = "A".repeat(43);
function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function isolated(dir, extra = {}) { return normalizeConfig({ gemlatchDir: dir, workspace: dir, ...extra }); }
function ok(stdout = "") { return { ok: true, code: 0, stdout, stderr: "", timedOut: false, errorCode: "", error: "" }; }
function fail(stderr, over = {}) { return { ok: false, code: 1, stdout: "", stderr, timedOut: false, errorCode: "", error: "", ...over }; }
function running(over = {}) {
  return {
    BackendState: "Running", AuthURL: "",
    Self: { HostName: "demo", DNSName: HOST + ".", UserID: 42, KeyExpiry: "never" },
    CurrentTailnet: { Name: "private-account@example.test", MagicDNSSuffix: "tail.ts.net", MagicDNSEnabled: true },
    Peer: { "nodekey:private": { DNSName: "someone-else.tail.ts.net.", User: { LoginName: "private@example.test" } } },
    ...over,
  };
}
function mapping(port, target, host = HOST) {
  const key = host + ":" + port;
  return { TCP: { [String(port)]: { HTTPS: true } }, Web: { [key]: { Handlers: { "/": { Proxy: target } } } }, AllowFunnel: { [key]: true } };
}
function harness(options = {}) {
  const cfg = isolated(options.dir || "C:\\fake-runtime-root", {
    enableTunnel: true, tunnelProvider: "tailscale", tailscaleExe: EXE, runtimeDir: options.runtimeDir || "C:\\fake-runtime-root\\.runtime", proxyPort: 3006, tailscalePort: 443,
  });
  const markerPath = ts.tailscaleMarkerPath(cfg);
  const files = new Map();
  if (options.marker !== undefined) files.set(markerPath, { data: typeof options.marker === "string" ? options.marker : JSON.stringify(options.marker), mode: 0o600 });
  const h = { cfg, markerPath, files, calls: [], state: { status: options.status === undefined ? running() : options.status, funnel: options.funnel ? structuredClone(options.funnel) : {} }, statusOverride: options.statusOverride, startResult: options.startResult, offResult: options.offResult };
  h.mutations = () => h.calls.filter((c) => c[0] === "funnel" && c[1] !== "status");
  h.readFile = async (file) => { const e = files.get(file); if (!e) { const err = new Error("ENOENT: " + file); err.code = "ENOENT"; throw err; } return e.data; };
  h.writeFile = async (file, data, opts) => { files.set(file, { data: String(data), mode: opts && typeof opts.mode === "number" ? opts.mode : null }); };
  h.chmod = async (file, mode) => { const e = files.get(file); if (e) e.mode = mode; };
  h.renameFile = async (from, to) => { const e = files.get(from); if (!e) throw new Error("rename source missing"); files.set(to, e); files.delete(from); };
  h.mkdir = async () => {};
  h.removeFile = async (file) => { files.delete(file); };
  h.runCli = async (exe, args, opts) => {
    h.calls.push(args.slice());
    assert.equal(exe, EXE, "only the configured CLI is invoked");
    if (args[0] === "status" && args[1] === "--json") {
      if (h.statusOverride) return typeof h.statusOverride === "function" ? h.statusOverride() : h.statusOverride;
      return ok(JSON.stringify(h.state.status));
    }
    if (args[0] === "funnel" && args[1] === "status" && args[2] === "--json") return ok(JSON.stringify(h.state.funnel));
    if (args[0] === "funnel" && args[1].startsWith("--bg")) {
      if (h.startResult) return h.startResult;
      const port = Number(args[2].split("=")[1]);
      h.state.funnel = mapping(port, args[3]);
      return ok("Funnel started");
    }
    if (args[0] === "funnel" && args[1].startsWith("--https=") && args[2] === "off") {
      if (h.offResult) return h.offResult;
      h.state.funnel = {};
      return ok("Funnel stopped");
    }
    return fail("unexpected CLI invocation " + args.join(" "));
  };
  h.deps = { runCli: h.runCli, readFile: h.readFile, writeFile: h.writeFile, renameFile: h.renameFile, mkdir: h.mkdir, removeFile: h.removeFile, chmod: h.chmod, now: () => new Date("2026-12-24T17:00:00.000Z") };
  return h;
}

test("fresh installs resolve to Tailscale, legacy Cloudflare is preserved, explicit and disabled choices win", () => {
  const dir = tmpDir("gemlatch-ts-config-");
  try {
    assert.deepEqual(TUNNEL_PROVIDERS, ["auto", "tailscale", "cloudflare"]);
    assert.deepEqual(TAILSCALE_PORTS, [443, 8443, 10000]);
    let c = isolated(dir);
    assert.equal(c.tunnelProvider, "auto"); assert.equal(c.effectiveTunnelProvider, "tailscale"); assert.equal(c.providerSource, "auto-default-tailscale"); assert.equal(c.tailscalePort, 443); assert.equal(c.hostname, "");
    c = isolated(dir, { hostname: "legacy.example.com" });
    assert.equal(c.effectiveTunnelProvider, "cloudflare"); assert.equal(c.providerSource, "auto-legacy-cloudflare");
    c = isolated(dir, { tunnelId: "6661590f-1460-49de-a668-4fd0f48a0d6e" });
    assert.equal(c.effectiveTunnelProvider, "cloudflare");
    c = isolated(dir, { tunnelProvider: "cloudflare" }); assert.equal(c.effectiveTunnelProvider, "cloudflare"); assert.equal(c.providerSource, "explicit");
    c = isolated(dir, { tunnelProvider: "tailscale", hostname: "legacy.example.com", tunnelId: "6661590f-1460-49de-a668-4fd0f48a0d6e" });
    assert.equal(c.effectiveTunnelProvider, "tailscale"); assert.equal(c.providerSource, "explicit"); assert.equal(c.hostname, "legacy.example.com");
    c = isolated(dir, { tunnelProvider: "tailscale", tailscaleHostname: "HOST.Tail.ts.net.", tailscalePort: 8443 });
    assert.equal(c.tailscaleHostname, "host.tail.ts.net"); assert.equal(c.tailscalePort, 8443);
    c = isolated(dir, { tunnelProvider: "tailscale", tailscalePort: 1234 }); assert.equal(c.tailscalePort, 443);
    c = isolated(dir, { enableTunnel: false, tunnelProvider: "tailscale" }); assert.equal(c.effectiveTunnelProvider, "none"); assert.equal(c.providerSource, "disabled");
    assert.deepEqual(resolveTunnelProvider({ tunnelProvider: "bogus" }, {}), { provider: "tailscale", source: "auto-default-tailscale" });
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "tailscale", tailscalePort: 443 }, { tailscaleDnsName: HOST + "." }), "https://" + HOST);
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "tailscale", tailscalePort: 10000 }, { tailscaleDnsName: HOST }), "https://" + HOST + ":10000");
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "tailscale", tailscaleHostname: "override.tail.ts.net", tailscalePort: 8443 }, { tailscaleDnsName: HOST }), "https://override.tail.ts.net:8443");
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "tailscale", tailscalePort: 443 }, {}), "", "missing DNS must fail closed");
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "tailscale", tailscaleHostname: EXE, tailscalePort: 443 }, {}), "");
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "cloudflare", hostname: "legacy.example.com" }), "https://legacy.example.com");
    assert.equal(resolvePublicOrigin({ effectiveTunnelProvider: "none", proxyPort: 3006 }), "http://127.0.0.1:3006");
    fs.writeFileSync(path.join(dir, "cloudflared.yml"), MANAGED_CONFIG_MARKER + "\nhostname: managed.example.com\n");
    c = isolated(dir); assert.equal(c.effectiveTunnelProvider, "cloudflare");
    assert.equal(detectTailscalePath("", { ProgramFiles: dir, "ProgramFiles(x86)": dir, LOCALAPPDATA: dir, PATH: "" }), "");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("settings expose 38 fields with provider-scoped visibility, validation and restart impact", () => {
  assert.equal(PLUGIN_VERSION, "1.1.2"); assert.equal(SETTINGS_FIELDS.length, 38);
  for (const k of ["tunnelProvider", "tailscalePort", "tailscaleExe", "tailscaleHostname"]) assert.ok(SETTINGS_FIELDS.some((f) => f.key === k), k);
  const scoped = Object.fromEntries(SETTINGS_FIELDS.filter((f) => f.visibleWhen).map((f) => [f.key, f.visibleWhen.effectiveProvider]));
  for (const k of ["hostname", "tunnelName", "tunnelId", "tunnelProtocol", "cloudflaredExe", "cloudflaredConfig"]) assert.deepEqual(scoped[k], ["cloudflare"], k);
  for (const k of ["tailscalePort", "tailscaleExe", "tailscaleHostname"]) assert.deepEqual(scoped[k], ["tailscale"], k);
  assert.equal(DEFAULT_CONFIG_VALUES.tunnelProvider, "auto"); assert.equal(DEFAULT_CONFIG_VALUES.tailscalePort, 443);
  const d = DEFAULT_CONFIG_VALUES;
  assert.equal(validateConfigPatch(d, { tunnelProvider: "tailscale", tailscalePort: 8443, tailscaleHostname: HOST, enableTunnel: true }).ok, true);
  assert.ok(validateConfigPatch(d, { tunnelProvider: "cloudflare", hostname: "" }).warnings.some((w) => w.code === "tunnel_hostname_missing"));
  const tsWarn = validateConfigPatch(d, { tunnelProvider: "tailscale", hostname: "" });
  assert.equal(tsWarn.ok, true); assert.equal(tsWarn.warnings.some((w) => w.code === "tunnel_hostname_missing"), false);
  const urlForm = validateConfigPatch(d, { tailscaleHostname: "https://" + HOST + "/ignored" }); assert.equal(urlForm.ok, true); assert.equal(urlForm.patch.tailscaleHostname, HOST, "a pasted canonical URL is normalized to the bare host");
  for (const value of ["bad host", "example.com", "foo.ts.net.evil.test"]) { const bad = validateConfigPatch(d, { tailscaleHostname: value }); assert.equal(bad.ok, false, value); assert.ok(bad.fieldErrors.tailscaleHostname, value); }
  for (const value of [1234, 80, "443; rm", 0]) assert.equal(validateConfigPatch(d, { tailscalePort: value }).ok, false, String(value));
  const impact = analyzeConfigImpact(d, { ...d, tunnelProvider: "tailscale" });
  assert.equal(impact.needsProvision, true); assert.equal(impact.needsStackRestart, true); assert.equal(impact.needsBrowserRestart, false);
  const exeImpact = analyzeConfigImpact(d, { ...d, tailscaleExe: "D:\\Tailscale\\tailscale.exe" });
  assert.equal(exeImpact.needsStackRestart, true); assert.equal(exeImpact.needsProvision, false);
});

test("Tailscale parsers retain only whitelisted network facts and classify ordinary states", () => {
  const s = ts.parseTailscaleStatus(JSON.stringify(running()));
  assert.equal(s.ok, true); assert.equal(s.backendState, "Running"); assert.equal(s.dnsName, HOST); assert.equal(s.hostName, "demo");
  assert.equal(JSON.stringify(s).includes("private-account"), false); assert.equal(JSON.stringify(s).includes("nodekey"), false);
  assert.equal(ts.parseTailscaleStatus("not json").ok, false);
  assert.equal(ts.classifyTailscaleError("failed to connect to local tailscaled"), "daemon_down");
  assert.equal(ts.classifyTailscaleError("Access is denied."), "elevation_required");
  assert.equal(ts.classifyTailscaleError("Tailscale is not logged in. Visit https://login.tailscale.com/a/abc"), "needs_login");
  assert.equal(ts.classifyTailscaleError("Funnel not enabled. Visit https://login.tailscale.com/f/funnel?node=abc to enable."), "approval_required");
  assert.equal(ts.extractApprovalUrl("Visit https://login.tailscale.com/f/funnel?node=abc)."), "https://login.tailscale.com/f/funnel?node=abc");
  assert.equal(ts.extractApprovalUrl("https://login.tailscale.com.evil/f/x and https://evil.test/login.tailscale.com/f/y"), "");
  assert.equal(ts.extractLoginUrl("Go to https://login.tailscale.com/a/abc for login"), "https://login.tailscale.com/a/abc");
  assert.equal(ts.normalizeDnsName(" Demo.Tail.ts.net. "), HOST);
  assert.equal(ts.normalizeTailscalePort("8443"), 8443); assert.equal(ts.normalizeTailscalePort(22), 443);
  const parsed = ts.parseTailscaleFunnelStatus(JSON.stringify(mapping(443, TARGET)));
  assert.equal(parsed.ok, true); assert.equal(parsed.byTarget[HOST + ":443"].targetUrl, TARGET);
});

test("read-only inspection distinguishes missing CLI, sign-in, approval, external mapping and readiness", async () => {
  let h = harness();
  let x = await ts.inspectTailscale(h.cfg, { runCli: async () => fail("spawn ENOENT", { errorCode: "ENOENT" }), readFile: h.readFile });
  assert.equal(x.state, "missing"); assert.equal(x.ready, false); assert.equal(x.funnelActive, false);
  h = harness({ statusOverride: fail("Tailscale is not logged in. Visit https://login.tailscale.com/a/abc") });
  x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.state, "login"); assert.match(x.authUrl, /^https:\/\/login\.tailscale\.com\//);
  h = harness({ statusOverride: fail("failed to connect to local tailscaled") });
  x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.state, "daemon_down"); assert.equal(x.errorKind, "daemon_down");
  h = harness({ statusOverride: fail("Access is denied.") });
  x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.state, "elevation_required");
  h = harness({ statusOverride: fail("Funnel not enabled. Visit https://login.tailscale.com/f/funnel?node=abc to enable.") });
  x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.state, "funnel_approval"); assert.equal(x.approvalUrl, "https://login.tailscale.com/f/funnel?node=abc");
  h = harness({ funnel: mapping(443, TARGET) });
  x = await ts.inspectTailscale(h.cfg, h.deps);
  assert.equal(x.state, "ready"); assert.equal(x.ready, true); assert.equal(x.funnelActive, true); assert.equal(x.ownership, "external"); assert.equal(h.mutations().length, 0); assert.equal(h.files.size, 0);
  h = harness({ funnel: mapping(443, "http://127.0.0.1:9999") });
  x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.state, "conflict"); assert.equal(x.conflict, true); assert.equal(x.funnelActive, false);
  h = harness({ funnel: mapping(443, TARGET), marker: { owner: ts.TAILSCALE_OWNER, dnsName: HOST, httpsPort: 443, targetUrl: TARGET, createdByPlugin: true, createdAt: "2026-12-24T17:00:00.000Z" } });
  x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.ownership, "owned"); assert.equal(x.funnelActive, true); assert.equal(h.mutations().length, 0);
});

test("owned Funnel lifecycle uses exact commands, a six-field marker and scoped revoke", async () => {
  const h = harness();
  let out = await ts.startTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.status, "started"); assert.equal(out.ok, true); assert.equal(out.ownership, "owned"); assert.equal(out.funnelActive, true);
  assert.deepEqual(h.mutations(), [["funnel", "--bg", "--https=443", TARGET]]);
  const marker = JSON.parse(h.files.get(h.markerPath).data);
  assert.deepEqual(Object.keys(marker).sort(), ["createdAt", "createdByPlugin", "dnsName", "httpsPort", "owner", "targetUrl"]);
  assert.equal(marker.owner, "dsh-gemlatch"); assert.equal(marker.createdByPlugin, true); assert.equal(marker.httpsPort, 443); assert.equal(marker.targetUrl, TARGET); assert.equal(h.files.get(h.markerPath).mode, 0o600);
  const callsBefore = h.mutations().length;
  out = await ts.startTailscaleFunnelDetailed(h.cfg, h.deps); assert.equal(out.status, "already-owned"); assert.equal(h.mutations().length, callsBefore, "already-owned must not mutate again");
  out = await ts.stopTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.status, "stopped"); assert.equal(out.revoked, true); assert.equal(out.markerRemoved, true);
  assert.equal(h.mutations().at(-1).join(" "), "funnel --https=443 off"); assert.equal(h.files.has(h.markerPath), false); assert.deepEqual(h.state.funnel, {});
  const flattened = h.calls.flat().join(" ");
  for (const forbidden of ["reset", "down", "up", "login", "cert", "install", "--accept-dns"]) assert.equal(flattened.includes(forbidden), false, forbidden);
  assert.ok(h.calls.every((c) => c[0] === "status" || c[0] === "funnel"), "never touches another subsystem");
});

test("external, conflicting and replaced mappings are never claimed or revoked", async () => {
  let h = harness({ funnel: mapping(443, TARGET) });
  let out = await ts.startTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.status, "external"); assert.equal(out.ownership, "external"); assert.equal(h.mutations().length, 0); assert.equal(h.files.size, 0);
  out = await ts.stopTailscaleFunnelDetailed(h.cfg, h.deps); assert.equal(out.status, "not-owned"); assert.equal(h.mutations().length, 0);
  h = harness({ funnel: mapping(443, "http://127.0.0.1:18888") });
  out = await ts.startTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.status, "conflict"); assert.equal(out.conflict, true); assert.equal(out.ok, false); assert.equal(h.mutations().length, 0); assert.equal(h.files.size, 0);
  const oldMarker = { owner: ts.TAILSCALE_OWNER, dnsName: HOST, httpsPort: 443, targetUrl: TARGET, createdByPlugin: true, createdAt: "2026-12-24T17:00:00.000Z" };
  h = harness({ funnel: mapping(443, "http://127.0.0.1:18888"), marker: oldMarker });
  let x = await ts.inspectTailscale(h.cfg, h.deps); assert.equal(x.state, "conflict"); assert.equal(x.ownership, "down");
  out = await ts.stopTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.status, "not-owned"); assert.equal(h.mutations().length, 0, "do not turn off a mapping that is no longer ours"); assert.equal(h.files.has(h.markerPath), false);
  h = harness({ funnel: mapping(443, TARGET), marker: { ...oldMarker, createdByPlugin: false } });
  out = await ts.stopTailscaleFunnelDetailed(h.cfg, h.deps); assert.equal(out.status, "not-owned"); assert.equal(h.mutations().length, 0); assert.equal(h.files.has(h.markerPath), true);
});

test("failed start and failed revoke never lose ownership proof or silently revoke another target", async () => {
  let h = harness(); h.startResult = fail("permission denied");
  let out = await ts.startTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.ok, false); assert.equal(out.state, "elevation_required"); assert.equal(h.files.has(h.markerPath), false); assert.equal(h.mutations().length, 1);
  const marker = { owner: ts.TAILSCALE_OWNER, dnsName: HOST, httpsPort: 443, targetUrl: TARGET, createdByPlugin: true, createdAt: "2026-12-24T17:00:00.000Z" };
  h = harness({ funnel: mapping(443, TARGET), marker }); h.offResult = fail("Access is denied.");
  out = await ts.stopTailscaleFunnelDetailed(h.cfg, h.deps);
  assert.equal(out.ok, false); assert.equal(out.status, "failed"); assert.equal(out.revoked, false); assert.equal(h.files.has(h.markerPath), true, "marker retained for retry");
  assert.deepEqual(h.mutations(), [["funnel", "--https=443", "off"]]);
});

test("fresh Tailscale install planning asks only for its own assets and reports missing CLI without Cloudflare downloads", async () => {
  const dir = tmpDir("gemlatch-ts-setup-");
  try {
    fs.writeFileSync(path.join(dir, "gemlatch.exe"), "fake"); fs.writeFileSync(path.join(dir, "allowlist.toml"), "enable_delegate = false\n"); fs.writeFileSync(path.join(dir, "secret.key"), KEY);
    const missingExe = "Z:\\gemlatch-no-such-tailscale\\tailscale.exe";
    const c = normalizeConfig({ gemlatchDir: dir, workspace: dir, enableTunnel: true, tunnelProvider: "tailscale", hostname: "legacy.example.com", tunnelId: "6661590f-1460-49de-a668-4fd0f48a0d6e", tailscaleExe: missingExe });
    assert.equal(c.effectiveTunnelProvider, "tailscale"); assert.equal(c.cloudflaredExe, path.join(dir, "cloudflared.exe")); assert.equal(fs.existsSync(c.cloudflaredExe), false);
    assert.deepEqual(missingLocalAssets(c), [], "missing cloudflared.exe is irrelevant for a Tailscale-only install");
    const cf = normalizeConfig({ gemlatchDir: dir, workspace: dir, enableTunnel: true, tunnelProvider: "cloudflare", hostname: "example.com", cloudflaredExe: path.join(dir, "cloudflared.exe") });
    assert.ok(missingLocalAssets(cf).includes("cloudflared.exe"));
    const setup = await inspectSetup(c);
    assert.equal(setup.provider, "tailscale"); assert.equal(setup.stage, "tailscale_missing"); assert.equal(setup.tailscaleState, "missing"); assert.equal(setup.missing.length, 0);
    assert.equal(setup.hasEndpoint, false, "no public URL is invented while DNS/Funnel is unavailable"); assert.equal(setup.tailscaleExe, missingExe);
    assert.equal(JSON.stringify(setup).includes(KEY), false, "setup summary never contains the key");
    assert.equal(buildSetupHealth(setup, [], 1700000000000).status, "fail");
    const cfSetup = await inspectSetup(cf); assert.equal(cfSetup.stage, "assets"); assert.ok(cfSetup.missing.includes("cloudflared.exe"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("health cards show Tailscale ownership, public-probe degradation and actionable setup hints", () => {
  const dir = tmpDir("gemlatch-ts-health-");
  try {
    const c = isolated(dir, { enableTunnel: true, tunnelProvider: "tailscale", tailscaleHostname: HOST, tailscaleExe: EXE });
    const now = 1700000000000;
    const base = new GemLatchSupervisor(c).status();
    assert.equal(base.tunnelProvider, "tailscale"); assert.equal(base.tunnel, "tunnel:down"); assert.equal(base.tunnelOwnership, "down");
    const active = { ...base, tunnel: "tunnel:owned", tunnelOwnership: "owned", tailscaleDnsName: HOST, tailscaleFunnelActive: true, tailscaleState: "ready", tunnelReconnects: 2, tailscalePort: 443 };
    let item = buildTunnelHealth(active, c, now, null, null);
    assert.equal(item.id, "tunnel"); assert.equal(item.status, "ok"); assert.match(item.summary, /Tailscale/); assert.match(item.summary, /2/); assert.equal(item.metrics.provider, "tailscale"); assert.equal(item.metrics.ownership, "owned");
    assert.equal(buildTunnelHealth(active, c, now, null, { status: "PASS", detail: "ok" }).status, "ok");
    item = buildTunnelHealth(active, c, now, null, { status: "FAIL", detail: "public timeout" });
    assert.equal(item.status, "degraded"); assert.match(item.hint, /公网探活失败/);
    const waiting = { ...active, tunnel: "tunnel:down", tunnelOwnership: "down", tailscaleFunnelActive: false, tunnelReconnectBackoffMs: 10000, tunnelNextRetryAt: 1700000010000 };
    item = buildTunnelHealth(waiting, c, now, null, null); assert.equal(item.status, "degraded"); assert.match(item.summary, /退避/); assert.equal(item.metrics.reconnectBackoffMs, 10000);
    item = buildTunnelHealth({ ...base, tailscaleState: "missing" }, c, now, null, null); assert.equal(item.status, "fail"); assert.match(item.hint, /官方 Tailscale/);
    const external = { ...active, tunnel: "tunnel:external", tunnelOwnership: "external" };
    item = buildTunnelHealth(external, c, now, null, null); assert.equal(item.status, "degraded"); assert.match(item.hint, /不会.*撤销/);
    const inspect = { stage: "tailscale_funnel_approval", provider: "tailscale", approvalUrl: "https://login.tailscale.com/f/funnel?node=abc", missing: [] };
    item = buildSetupHealth(inspect, [], now); assert.equal(item.status, "fail"); assert.equal(item.metrics.approvalUrl, inspect.approvalUrl); assert.match(item.hint, /官方/);
    inspect.approvalUrl = "https://evil.test/steal";
    item = buildSetupHealth(inspect, [], now); assert.equal(item.metrics.approvalUrl, "", "untrusted approval links are removed");
    for (const stage of ["tailscale_missing", "tailscale_login", "tailscale_daemon_down", "tailscale_elevation_required", "tailscale_conflict"]) { item = buildSetupHealth({ ...inspect, stage, approvalUrl: "" }, [], now); assert.equal(item.status, "fail", stage); assert.ok(item.hint.length > 5, stage); }
    assert.equal(buildSetupHealth({ ...inspect, stage: "ready", approvalUrl: "" }, [], now).status, "ok");
    const cf = isolated(dir, { enableTunnel: true, tunnelProvider: "cloudflare", hostname: "legacy.example.com", tailscaleExe: EXE });
    item = buildTunnelHealth({ ...base, tunnel: "tunnel:owned", tunnelOwnership: "owned", tunnelProvider: "cloudflare" }, cf, now, null, null);
    assert.equal(item.status, "ok", "legacy Cloudflare health still works"); assert.equal(item.metrics.provider, "cloudflare");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("provider-aware proxy guard rejects forwarded or foreign Host but admits direct loopback", () => {
  const req = (headers, remote = "127.0.0.1") => ({ headers, socket: { remoteAddress: remote } });
  assert.equal(isLocalDirectRequest(req({ host: "127.0.0.1:3006" })), true);
  assert.equal(isLocalDirectRequest(req({ host: "localhost:3006" })), true);
  assert.equal(isLocalDirectRequest(req({ host: "127.0.0.1:3006", "x-forwarded-for": "203.0.113.5" })), false);
  assert.equal(isLocalDirectRequest(req({ host: "127.0.0.1:3006", "tailscale-user-login": "person@example.test" })), false);
  assert.equal(isLocalDirectRequest(req({ host: "127.0.0.1:3006", "cf-connecting-ip": "203.0.113.5" })), false);
  assert.equal(isLocalDirectRequest(req({ host: HOST }, "203.0.113.5")), false);
});

test("doctor stays at eleven checks and a Tailscale-selected install reports the missing client as failure without probing Cloudflare", async () => {
  const dir = tmpDir("gemlatch-ts-doctor-");
  try {
    fs.writeFileSync(path.join(dir, "gemlatch.exe"), "fake"); fs.writeFileSync(path.join(dir, "allowlist.toml"), "enable_delegate = false\n"); fs.writeFileSync(path.join(dir, "secret.key"), KEY);
    const c = normalizeConfig({ gemlatchDir: dir, workspace: dir, enableTunnel: true, tunnelProvider: "tailscale", tailscaleExe: "Z:\\gemlatch-no-such-tailscale\\tailscale.exe", autoStart: false, enableBrowserAutoLaunch: false, watchdogEnabled: false, proxyPort: 47821, gatewayPort: 47822, cdpPort: 47823, logDir: path.join(dir, "logs"), runtimeDir: path.join(dir, "runtime"), hostname: "legacy.example.com" });
    const result = await runDoctor(c, { includePublic: false, includeCdp: false });
    assert.equal(result.checks.length, 11); assert.equal(result.ok, false);
    const by = Object.fromEntries(result.checks.map((x) => [x.id, x]));
    assert.equal(by["1_files"].status, "FAIL"); assert.match(by["1_files"].detail, /tailscaleExe\(unresolved/); assert.equal(by["1_files"].detail.includes("cloudflaredExe"), false);
    assert.equal(by["6_tunnel_process"].status, "FAIL"); assert.match(by["6_tunnel_process"].detail, /provider=tailscale/); assert.match(by["6_tunnel_process"].detail, /state=missing/);
    assert.equal(by["7_public_probe"].status, "SKIP");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("supervisor reports provider ownership and separates reconnect counters from local crash budget", () => {
  const dir = tmpDir("gemlatch-ts-supervisor-"); const timer = setTimeout(() => {}, 10000);
  try {
    fs.writeFileSync(path.join(dir, "secret.key"), KEY);
    const c = isolated(dir, { enableTunnel: true, tunnelProvider: "tailscale", tailscaleExe: EXE, watchdogEnabled: true });
    const s = new GemLatchSupervisor(c);
    s.startedAt = "2026-12-24T17:00:00.000Z"; s.localCrashRestarts = 3; s.tunnelReconnects = 2; s.watchdogTimer = timer;
    s.tailscaleInspect = { state: "ready", backendState: "Running", funnelActive: false, errorKind: "", approvalUrl: "" };
    assert.equal(s._tunnelMissingForWatchdog(), true, "owned Funnel absent is a reconnect condition");
    s.tailscaleFunnel = { ownership: "owned", dnsName: HOST, httpsPort: 443, targetUrl: TARGET, funnelActive: true, attachedAt: "2026-12-24T17:00:00.000Z" };
    s.tailscaleDnsName = HOST; assert.equal(s._tunnelMissingForWatchdog(), false);
    const st = s.status();
    assert.equal(st.tunnel, "tunnel:owned"); assert.equal(st.tunnelOwnership, "owned"); assert.equal(st.tunnelProvider, "tailscale");
    assert.equal(st.tailscaleState, "ready"); assert.equal(st.tailscaleFunnelActive, true); assert.equal(st.tailscaleDnsName, HOST); assert.equal(st.tailscalePort, 443); assert.equal(st.tailscaleBackendState, "Running");
    assert.equal(st.localCrashRestarts, 3); assert.equal(st.tunnelReconnects, 2); assert.equal(st.watchdogActive, true);
    assert.ok(st.endpointMasked.includes(HOST)); assert.equal(st.endpointMasked.includes(KEY), false); assert.match(st.endpointMasked, /\.\.\.\(43B\)$/);
    s.tailscaleFunnel = { ownership: "external", dnsName: HOST, httpsPort: 443, targetUrl: TARGET, funnelActive: true, attachedAt: "2026-12-24T17:00:00.000Z" };
    assert.equal(s.status().tunnel, "tunnel:external"); assert.equal(s.status().tunnelOwnership, "external"); assert.equal(s._tunnelMissingForWatchdog(), false);
    s.tailscaleFunnel = null; assert.equal(s._tunnelMissingForWatchdog(), true); assert.equal(s.localCrashRestarts, 3); assert.equal(s.tunnelReconnects, 2);
    const off = new GemLatchSupervisor(isolated(dir, { enableTunnel: false }));
    assert.equal(off.status().tunnelProvider, "none"); assert.equal(off.status().tunnel, "tunnel:disabled");
  } finally { clearTimeout(timer); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Tailscale inspection cache reuses fresh results, expires on TTL, and fences invalidated in-flight work", async () => {
  let now = 1000; let loads = 0; const waiting = [];
  const cache = ts.createTailscaleInspectionCache({ ttlMs: 5000, now: () => now });
  const load = () => { loads += 1; return new Promise((resolve) => waiting.push(resolve)); };
  const first = cache.run("profile-a", load); const shared = cache.run("profile-a", load);
  assert.equal(loads, 1, "concurrent misses for the same key share one probe");
  waiting[0]({ state: "ready" });
  const [a, b] = await Promise.all([first, shared]);
  assert.equal(a.state, "ready"); assert.equal(b.state, "ready"); assert.notEqual(a, b, "callers get independent shallow copies");
  assert.equal((await cache.run("profile-a", load)).state, "ready"); assert.equal(loads, 1, "fresh cache avoids another CLI call");
  now += 4999; await cache.run("profile-a", load); assert.equal(loads, 1);
  now += 1; const expired = cache.run("profile-a", load); assert.equal(loads, 2, "TTL boundary starts a new read");
  cache.invalidate();
  const fresh = cache.run("profile-a", load); assert.equal(loads, 3, "invalidating also stops joining an older in-flight probe");
  waiting[1]({ state: "old-inflight" }); assert.equal((await expired).state, "old-inflight", "the original caller still receives its own result");
  waiting[2]({ state: "fresh-after-invalidate" }); assert.equal((await fresh).state, "fresh-after-invalidate");
  assert.equal((await cache.run("profile-a", load)).state, "fresh-after-invalidate", "the old generation must not repopulate after the new one"); assert.equal(loads, 3);
  const other = cache.run("profile-b", load); waiting[3]({ state: "other" }); assert.equal((await other).state, "other"); assert.equal(loads, 4, "keys are isolated");
});

test("Tailscale start and stop wrappers invalidate the cache on entry and again in finally", () => {
  const text = fs.readFileSync(new URL("../lib/tailscale.mjs", import.meta.url), "utf8");
  for (const name of ["startTailscaleFunnelDetailed", "stopTailscaleFunnelDetailed"]) {
    const start = text.indexOf("export async function " + name + "(");
    assert.ok(start >= 0);
    const block = text.slice(start, text.indexOf("\n}\n", start) + 3);
    assert.match(block, /invalidateTailscaleInspectCache\(\);/);
    assert.match(block, /try \{\s*return await [A-Za-z]+Uncached\(config, deps\);\s*\} finally \{[\s\S]*invalidateTailscaleInspectCache\(\);/);
  }
});
