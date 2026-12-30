import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Config, apply as applyPlugin } from "../index.js";
import { normalizeConfig } from "../lib/config.mjs";
import {
  PLUGIN_VERSION, SETTINGS_GROUPS, SETTINGS_FIELDS, SETTINGS_FIELD_KEYS, DEFAULT_CONFIG_VALUES, EFFECT_SCOPE_LABELS,
  settingsSchema, settingsField, computeConfigRevision, editableConfigValues, validateConfigPatch, analyzeConfigImpact,
  nonDefaultFields, publicEndpointChange,
} from "../lib/settings-service.mjs";
import {
  aggregateOverall, HEALTH_CARD_ORDER, HEALTH_TITLES, buildSetupHealth, buildGatewayHealth, buildProxyHealth,
  buildTunnelHealth, buildBrowserHealth, buildGeminiHealth, buildKeyHealth, buildApprovalWatchdogHealth,
  summarizeApprovalAudit, loadRedactionSecrets, redactHealthText, redactHealthValue, createHealthAggregator, parseHealthDetail,
} from "../lib/health-aggregator.mjs";
import { API_PREFIX, MAX_CONFIG_BODY_BYTES, registerGemlatchRoutes, isSameOriginWrite } from "../lib/web-routes.mjs";
import { normalizeProbeWebModel, evaluateGeminiProbe } from "../lib/doctor.mjs";

function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
const NOW = Date.parse("2026-12-24T01:00:00.000Z");
const BASE_CONFIG = normalizeConfig({ workspace: process.cwd(), hostname: "gemlatch.example.com", uiMode: "chat", webModel: "Neon" });
const READY_INSPECT = { stage: "ready", workspaceExists: true, cloudflareAuthorized: true, cloudflaredConfigMatches: true, missing: [] };
const GATEWAY = { status: "ok", version: "0.8.0", tools: 18, delegate: true, shell_exec: false, active_task_id: null };
const PROXY_STATS = { port: 3006, targetPort: 3007, preserveAnnotations: true, requestsTotal: 7, toolCallsTotal: 3, toolsListRewrites: 0, activeSseStreams: 0, lastError: "", mismatchKeys: 0, recentMismatchKeys: [], lastToolName: "report_task_done", lastAnnotatedCount: 7, lastReadOnlyCount: 5 };

function passingChecks(geminiDetail = "logged_in=true, input_ready=true, ui_mode=chat, web_model=Neon") {
  return [
    ["1_files", "PASS", "all files"], ["2_gateway_health", "PASS", "v0.8.0, tools=18, delegate=true"],
    ["3_proxy_stats", "PASS", "listening"], ["4_proxy_security", "PASS", "boundary"], ["5_proxy_annotations", "PASS", "annotations"],
    ["6_tunnel_process", "PASS", "one tunnel"], ["7_public_probe", "PASS", "HEAD=200 GET health=403"], ["8_cdp_gemini", "PASS", geminiDetail],
    ["9_no_rogue_approver", "PASS", "posture"], ["10_config_consistency", "PASS", "consistent"], ["11_key_consistency", "PASS", "no mismatch"],
  ].map(([id, status, detail]) => ({ id, status, detail }));
}
function healthyStatus(extra = {}) {
  return { proxy: "proxy:owned", gateway: "gateway:owned", tunnel: "tunnel:owned", tunnelProtocolEffective: "http2", tunnelReconnects: 0, tunnelReconnectBackoffMs: 0, tunnelNextRetryAt: null, tunnelWarning: "", watchdogActive: true, localCrashRestarts: 0, lastError: "", ...extra };
}
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test("settings metadata covers all 38 real DSH config fields, defaults, ranges and six groups", () => {
  assert.equal(PLUGIN_VERSION, "1.1.4");
  assert.equal(SETTINGS_FIELDS.length, 38);
  assert.equal(new Set(SETTINGS_FIELD_KEYS).size, 38);
  assert.deepEqual([...SETTINGS_FIELD_KEYS].sort(), Object.keys(Config.dict).sort());
  for (const desc of SETTINGS_FIELDS) {
    const meta = Config.dict[desc.key].meta;
    assert.equal(meta.volatile, true, desc.key + " must stay volatile");
    assert.deepEqual(desc.default, meta.default, desc.key + " default alignment");
    assert.ok(SETTINGS_GROUPS.some((g) => g.id === desc.group), desc.key + " group");
    assert.ok(desc.help.length > 10, desc.key + " needs explanatory help");
    assert.ok(EFFECT_SCOPE_LABELS[desc.effectScope], desc.key + " effect scope label");
    if (desc.control === "number") { assert.equal(desc.min, meta.min); assert.equal(desc.max, meta.max); assert.ok(meta.max > meta.min); }
    if (desc.control === "select") assert.ok(desc.options.some((o) => o.value === desc.default));
  }
  const counts = Object.fromEntries(SETTINGS_GROUPS.map((g) => [g.id, SETTINGS_FIELDS.filter((f) => f.group === g.id).length]));
  assert.deepEqual(counts, { core: 5, browser: 6, approval: 2, network: 10, watchdog: 3, expert: 12 });
  assert.equal(SETTINGS_GROUPS.find((g) => g.id === "expert").defaultCollapsed, true);
  assert.equal(DEFAULT_CONFIG_VALUES.browserMode, "headless");
  assert.equal(DEFAULT_CONFIG_VALUES.autoApproveCards, false);
  assert.equal(DEFAULT_CONFIG_VALUES.watchdogIntervalMs, 15000);
  assert.deepEqual(DEFAULT_CONFIG_VALUES, editableConfigValues({}));
  assert.deepEqual(settingsSchema().fields.map((f) => f.key), SETTINGS_FIELD_KEYS);
  assert.ok(settingsField("autoApproveCards").risk.includes("shell_exec"));
  assert.equal(settingsField("not_a_field"), null);
});

test("config validation normalizes a valid patch and returns field-level errors without partial acceptance", () => {
  const tmp = tmpDir("gemlatch-settings-validation-");
  try {
    const base = normalizeConfig({ workspace: tmp, hostname: "old.example.com" });
    const good = validateConfigPatch(base, { hostname: "https://API.Example.com/some-path", watchdogIntervalMs: 20000, autoApproveMode: "once", downloadMirrorBase: "  https://mirror.example/{url}  ", browserExe: "" });
    assert.equal(good.ok, true, JSON.stringify(good.fieldErrors));
    assert.equal(good.patch.hostname, "api.example.com");
    assert.equal(good.patch.watchdogIntervalMs, 20000);
    assert.equal(good.patch.autoApproveMode, "once");
    assert.equal(good.patch.downloadMirrorBase, "https://mirror.example/{url}");
    assert.equal(good.patch.browserExe, "");
    assert.ok(good.warnings.some((w) => w.field === "browserExe" && w.code === "browser_autodetect"));
    const bad = validateConfigPatch(base, {
      magicSetting: true, autoStart: "yes", watchdogIntervalMs: 100.5, proxyPort: "3006", uiMode: "not-a-mode", hostname: "https://bad host/x",
      tunnelId: "not-a-uuid", tunnelName: "bad name", downloadMirrorBase: "ftp://mirror.example", gemlatchExe: "line1\nline2",
    });
    assert.equal(bad.ok, false);
    for (const key of ["magicSetting", "autoStart", "watchdogIntervalMs", "proxyPort", "uiMode", "hostname", "tunnelId", "tunnelName", "downloadMirrorBase", "gemlatchExe"]) {
      assert.ok(bad.fieldErrors[key], "expected error for " + key);
    }
    const empty = validateConfigPatch(base, {});
    assert.equal(empty.ok, false);
    assert.ok(empty.fieldErrors._form);
    const notObject = validateConfigPatch(base, ["autoStart"]);
    assert.equal(notObject.ok, false);
    assert.ok(notObject.fieldErrors._form);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("validation enforces cross-field port, SSE and tunnel-name rules and reports blocking vs non-blocking warnings", () => {
  const tmp = tmpDir("gemlatch-settings-cross-");
  try {
    const base = normalizeConfig({ workspace: tmp, hostname: "gemlatch.example.com" });
    const conflicts = validateConfigPatch(base, { gatewayPort: 3006, cdpPort: 3006, ssePingMs: 40000, sseCloseMs: 30000, tunnelName: "" });
    assert.equal(conflicts.ok, false);
    for (const key of ["proxyPort", "gatewayPort", "cdpPort", "ssePingMs", "sseCloseMs", "tunnelName"]) assert.ok(conflicts.fieldErrors[key], "missing error " + key);
    const gone = path.join(tmp, "does-not-exist");
    const warning = validateConfigPatch(base, { workspace: gone, autoApproveCards: true, hostname: "", tunnelProvider: "cloudflare", enableTunnel: true });
    assert.equal(warning.ok, true, JSON.stringify(warning.fieldErrors));
    assert.equal(warning.patch.workspace, gone);
    for (const code of ["workspace_missing", "auto_approve_enabled", "tunnel_hostname_missing"]) assert.ok(warning.warnings.some((w) => w.code === code), "missing warning " + code);
    const dirNotDir = path.join(tmp, "plain.txt"); fs.writeFileSync(dirNotDir, "x");
    assert.ok(validateConfigPatch(base, { workspace: dirNotDir }).warnings.some((w) => w.code === "workspace_not_directory"));
    assert.ok(validateConfigPatch(base, { browserExe: gone }).warnings.some((w) => w.code === "browser_exe_missing"));
    assert.ok(validateConfigPatch(base, {}).ok === false, "empty patch stays rejected");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("config revisions cover whitelisted ordered values and impact scopes drive restart decisions", () => {
  const defaults = editableConfigValues({});
  const rev = computeConfigRevision(defaults);
  assert.match(rev, /^sha256-[0-9a-f]{16}$/);
  assert.equal(computeConfigRevision({ ...defaults, ignoredExtra: "x" }), rev);
  assert.equal(computeConfigRevision({ z: 1 }), rev, "missing fields use defaults");
  assert.equal(computeConfigRevision(Object.fromEntries([...Object.entries(defaults)].reverse())), rev);
  assert.notEqual(computeConfigRevision({ ...defaults, mention: "Other" }), rev);
  assert.deepEqual(nonDefaultFields(defaults), []);
  assert.ok(nonDefaultFields({ ...defaults, mention: "Other", browserMode: "visible" }).includes("browserMode"));
  const next = analyzeConfigImpact(defaults, { ...defaults, mention: "Other" });
  assert.deepEqual(next, { changedKeys: ["mention"], effectScopes: ["next_delegate"], needsStackRestart: false, needsProvision: false, needsBrowserRestart: false });
  const stack = analyzeConfigImpact(defaults, { ...defaults, watchdogIntervalMs: 20000 });
  assert.equal(stack.needsStackRestart, true); assert.equal(stack.needsProvision, false); assert.equal(stack.needsBrowserRestart, false);
  const provision = analyzeConfigImpact(defaults, { ...defaults, hostname: "example.test" });
  assert.equal(provision.needsStackRestart, true); assert.equal(provision.needsProvision, true);
  const browser = analyzeConfigImpact(defaults, { ...defaults, browserMode: "visible", cdpPort: 9333 });
  assert.equal(browser.needsStackRestart, false); assert.equal(browser.needsBrowserRestart, true);
  const mixed = analyzeConfigImpact(defaults, { ...defaults, browserMode: "visible", watchdogEnabled: false });
  assert.equal(mixed.needsStackRestart, true); assert.equal(mixed.needsBrowserRestart, true);
  assert.deepEqual(mixed.changedKeys, ["browserMode", "watchdogEnabled"]);
});

test("overall aggregation never reports all-ok while cards are unknown and prioritizes fail", () => {
  assert.equal(aggregateOverall([{ status: "ok" }, { status: "ok" }]), "ok");
  assert.equal(aggregateOverall([{ status: "idle" }, { status: "idle" }]), "idle");
  assert.equal(aggregateOverall([{ status: "unknown" }, { status: "unknown" }]), "unknown");
  assert.equal(aggregateOverall([{ status: "ok" }, { status: "unknown" }]), "degraded");
  assert.equal(aggregateOverall([{ status: "ok" }, { status: "degraded" }]), "degraded");
  assert.equal(aggregateOverall([{ status: "ok" }, { status: "fail" }, { status: "degraded" }]), "fail");
  assert.equal(aggregateOverall([]), "unknown");
  assert.deepEqual(HEALTH_CARD_ORDER, ["setup_stage", "gateway", "proxy", "tunnel", "browser_cdp", "gemini_web", "key_consistency", "approval_watchdog"]);
  assert.equal(Object.keys(HEALTH_TITLES).length, 8);
  assert.deepEqual(parseHealthDetail("logged_in=true, input_ready=true, ui_mode=chat, web_model=Neon"), { logged_in: "true", input_ready: "true", ui_mode: "chat", web_model: "Neon" });
});

test("setup, gateway and proxy mappings distinguish ready, external, owned-but-unreachable and failed probes", () => {
  let item = buildSetupHealth(READY_INSPECT, [], NOW);
  assert.equal(item.status, "ok");
  item = buildSetupHealth({ stage: "assets", missing: ["gemlatch.exe"] }, [], NOW);
  assert.equal(item.status, "fail"); assert.match(item.hint, /gemlatch_setup action=auto/);
  item = buildSetupHealth({ stage: "assets" }, [{ asset: "gemlatch.zip", phase: "downloading", percent: 42, bytes: 42, totalBytes: 100 }], NOW);
  assert.equal(item.status, "degraded"); assert.match(item.summary, /gemlatch\.zip 42%/); assert.equal(item.metrics.activeDownloads.length, 1);
  assert.equal(buildSetupHealth(null, [], NOW, "EACCES").status, "unknown");
  const gw = GATEWAY;
  item = buildGatewayHealth("gateway:owned", { ok: true, value: gw }, BASE_CONFIG, NOW, null);
  assert.equal(item.status, "ok"); assert.match(item.summary, /v0\.8\.0 · 18 个工具/);
  assert.equal(buildGatewayHealth("gateway:external", { ok: true, value: gw }, BASE_CONFIG, NOW, null).status, "degraded");
  assert.equal(buildGatewayHealth("gateway:owned", { ok: false, error: "connect ECONNREFUSED" }, BASE_CONFIG, NOW, null).status, "fail");
  assert.equal(buildGatewayHealth("gateway:down", { ok: false, error: "ECONNREFUSED" }, BASE_CONFIG, NOW, null).status, "fail");
  assert.equal(buildGatewayHealth("gateway:down", { ok: false, error: "ECONNREFUSED" }, { ...BASE_CONFIG, autoStart: false }, NOW, null).status, "idle");
  assert.equal(buildGatewayHealth("gateway:owned", { ok: true, value: { ...gw, delegate: false } }, BASE_CONFIG, NOW, null).status, "fail");
  assert.equal(buildGatewayHealth("gateway:owned", { ok: true, value: { ...gw, version: "0.6.5" } }, BASE_CONFIG, NOW, null).status, "degraded");
  const health = (value) => ({ ok: true, value });
  item = buildProxyHealth("proxy:owned", health(PROXY_STATS), NOW, []);
  assert.equal(item.status, "ok"); assert.match(item.summary, /保留工具注解/);
  assert.equal(buildProxyHealth("proxy:external", health(PROXY_STATS), NOW, []).status, "degraded");
  assert.equal(buildProxyHealth("proxy:owned", health({ ...PROXY_STATS, preserveAnnotations: false }), NOW, []).status, "fail");
  assert.equal(buildProxyHealth("proxy:owned", health({ ...PROXY_STATS, lastError: "upstream reset" }), NOW, []).status, "degraded");
  assert.equal(buildProxyHealth("proxy:owned", { ok: false, error: "closed" }, NOW, []).status, "fail");
  assert.equal(buildProxyHealth("proxy:down", { ok: false, error: "closed" }, NOW, []).status, "fail");
  assert.equal(buildProxyHealth("proxy:owned", health(PROXY_STATS), NOW, [{ id: "5_proxy_annotations", status: "FAIL" }]).status, "degraded");
});

test("tunnel, browser and Gemini mappings cover idle, warnings, public failure and real page-config drift", () => {
  const st = { tunnel: "tunnel:owned", tunnelProtocolEffective: "http2", tunnelReconnects: 1, tunnelReconnectBackoffMs: 0, tunnelNextRetryAt: null, tunnelWarning: "" };
  let item = buildTunnelHealth(st, BASE_CONFIG, NOW, null, null);
  assert.equal(item.status, "ok"); assert.match(item.summary, /在线 · 生效协议 http2 · 重连 1 次/); assert.match(item.summary, /尚未公网探活/);
  assert.equal(item.metrics.publicProbe, "not_run");
  assert.equal(buildTunnelHealth({ ...st, tunnelWarning: "fallback warning" }, BASE_CONFIG, NOW, null, null).status, "degraded");
  item = buildTunnelHealth(st, BASE_CONFIG, NOW, null, { status: "PASS", detail: "HEAD=200 GET health=403" });
  assert.equal(item.status, "ok"); assert.match(item.summary, /公网探活通过/);
  item = buildTunnelHealth(st, BASE_CONFIG, NOW, null, { status: "FAIL", detail: "env proxy timeout" });
  assert.equal(item.status, "degraded"); assert.match(item.hint, /公网探活失败/);
  assert.equal(buildTunnelHealth(st, BASE_CONFIG, NOW, null, { status: "SKIP", detail: "skipped" }).metrics.publicProbe, "SKIP");
  item = buildTunnelHealth({ ...st, tunnel: "tunnel:down", tunnelReconnectBackoffMs: 10000, tunnelNextRetryAt: "2026-12-24T01:00:10.000Z" }, BASE_CONFIG, NOW, null, null);
  assert.equal(item.status, "degraded"); assert.match(item.summary, /等待自动重连/); assert.match(item.hint, /不消耗本地崩溃重启配额/);
  assert.equal(buildTunnelHealth({ ...st, tunnel: "tunnel:down" }, { ...BASE_CONFIG, enableTunnel: false }, NOW, null, null).status, "idle");
  assert.equal(buildTunnelHealth({ ...st, tunnel: "tunnel:external" }, BASE_CONFIG, NOW, null, null).status, "degraded");
  assert.equal(buildTunnelHealth({ ...st, tunnel: "tunnel:down" }, BASE_CONFIG, NOW, null, null).status, "fail");
  assert.equal(buildTunnelHealth({ ...st, tunnel: "tunnel:down" }, { ...BASE_CONFIG, autoStart: false }, NOW, null, null).status, "idle");
  item = buildBrowserHealth({ ok: true, value: { browser: "Edg/159.0.4402.72", headless: false, webSocketDebuggerUrl: "ws://secret" } }, BASE_CONFIG, NOW);
  assert.equal(item.status, "ok"); assert.match(item.summary, /配置模式 headless · 端口 2222|配置模式 headless/); assert.equal(item.metrics.browser, "Edg/159.0.4402.72");
  assert.equal(JSON.stringify(item).includes("ws://secret"), false);
  assert.equal(buildBrowserHealth({ ok: true, value: null }, { ...BASE_CONFIG, enableBrowserAutoLaunch: false }, NOW).status, "idle");
  assert.equal(buildBrowserHealth({ ok: false, error: "ECONNREFUSED" }, BASE_CONFIG, NOW).status, "fail");
  const checks = (status, detail) => ({ checks: [{ id: "8_cdp_gemini", status, detail }] });
  item = buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=chat, web_model=Neon"), false, NOW, "");
  assert.equal(item.status, "ok"); assert.match(item.summary, /已登录 · 输入区就绪 · chat \/ Neon/);
  item = buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=task, web_model=Neon"), false, NOW, "");
  assert.equal(item.status, "degraded"); assert.match(item.summary, /不一致/); assert.match(item.hint, /uiMode/);
  item = buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=chat, web_model=Other"), false, NOW, "");
  assert.equal(item.status, "degraded");
  item = buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=unknown, web_model=Neon"), false, NOW, "");
  assert.equal(item.status, "degraded", "unknown actual fields must never be treated as normal");
  assert.match(item.summary, /ui_mode 未识别/);
  assert.doesNotMatch(item.summary, /chat \/ Neon/);
  assert.match(item.hint, /页面是否已完成加载/);
  item = buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=not-exposed, web_model=Neon, page_lang=en"), false, NOW, "");
  assert.equal(item.status, "ok", "the unified picker build has no legacy uiMode to verify; login, input and model are all confirmed");
  assert.match(item.summary, /已登录 · 输入区就绪 · 模型 Neon（旧版 Chat\/Task 开关不存在，uiMode 不适用）/);
  assert.equal(item.metrics.pageUiMode, "not-exposed");
  assert.equal(item.metrics.uiModeApplicable, false);
  assert.equal(item.metrics.configuredUiMode, "chat");
  assert.match(item.hint, /旧版 Chat\/Task 开关不存在时 uiMode 不参与校验/);
  assert.doesNotMatch(item.summary, /chat \/ Neon/);
  assert.equal(buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=chat, web_model=unknown"), false, NOW, "").status, "degraded");
  assert.equal(buildGeminiHealth(BASE_CONFIG, true, checks("WARN", "logged_in=false, input_ready=false"), false, NOW, "").status, "degraded");
  item = buildGeminiHealth(BASE_CONFIG, true, checks("WARN", "logged_in=true, input_ready=true, ui_mode=unknown, web_model=Neon, page_lang=en"), false, NOW, "");
  assert.equal(item.status, "degraded", "a WARN Doctor verdict from an unobserved mode never becomes healthy");
  assert.match(item.summary, /已登录且输入区就绪/); assert.match(item.summary, /未通过（WARN）/);
  assert.doesNotMatch(item.summary, /可能未登录或输入区未就绪/);
  assert.equal(buildGeminiHealth(BASE_CONFIG, false, checks("WARN", "logged_in=false"), false, NOW, "").status, "unknown");
  item = buildGeminiHealth(BASE_CONFIG, true, null, false, NOW, "");
  assert.equal(item.status, "unknown"); assert.match(item.hint, /刷新状态/);
  item = buildGeminiHealth(BASE_CONFIG, true, checks("PASS", "logged_in=true, input_ready=true, ui_mode=chat, web_model=Neon"), true, NOW + 100000, "");
  assert.equal(item.status, "unknown"); assert.equal(item.stale, true);
});

test("key consistency, approval posture and watchdog mapping expose safe metrics and real degradations", () => {
  let item = buildKeyHealth("proxy:owned", { ok: true, value: { recentMismatchKeys: [] } }, NOW);
  assert.equal(item.status, "ok");
  const rawCandidate = { keyPrefix: "m5KWH7", keyLen: 43, keySha256: "cff1c450f1e2abcdef0123456789abcdef", count: 3, lastSeen: "2026-12-24T00:59:00.000Z", rawKey: "SHOULD_NOT_LEAK" };
  item = buildKeyHealth("proxy:owned", { ok: true, value: { recentMismatchKeys: [rawCandidate] } }, NOW);
  assert.equal(item.status, "fail"); assert.equal(item.metrics.candidates[0].keyPrefix, "m5KWH7"); assert.equal(item.metrics.candidates[0].keySha256, "cff1c450f1e2");
  assert.equal(JSON.stringify(item).includes("SHOULD_NOT_LEAK"), false); assert.equal(JSON.stringify(item).includes(rawCandidate.keySha256), false);
  assert.match(item.hint, /adopt_key/);
  assert.equal(buildKeyHealth("proxy:down", { ok: false }, NOW).status, "unknown");
  const audit = { clicks24h: 3, mostRecentAt: "2026-12-24T00:59:00.000Z", readable: true };
  let cfg = { ...BASE_CONFIG, autoApproveCards: false, autoApproveMode: "always", watchdogEnabled: true, watchdogIntervalMs: 15000, watchdogMaxRestarts: 5 };
  const wd = { watchdogActive: true, localCrashRestarts: 0, tunnelReconnects: 2, tunnelReconnectBackoffMs: 0, tunnelNextRetryAt: null, lastError: "" };
  item = buildApprovalWatchdogHealth(cfg, wd, null, audit, NOW);
  assert.equal(item.status, "ok"); assert.match(item.summary, /自动点卡关闭/); assert.match(item.summary, /看门狗运行中/); assert.equal(item.metrics.approvalPosture, "manual_only"); assert.equal(item.metrics.auditClicks24h, 3); assert.equal(item.metrics.tunnelReconnects, 2);
  cfg = { ...cfg, autoApproveCards: true, autoApproveMode: "once", watchdogMaxRestarts: 3 };
  item = buildApprovalWatchdogHealth(cfg, { ...wd, localCrashRestarts: 1 }, { checks: [{ id: "9_no_rogue_approver", status: "PASS" }] }, audit, NOW);
  assert.equal(item.status, "degraded"); assert.match(item.hint, /自动重启本地进程 1 次/); assert.match(item.summary, /自动点卡开启（once）/); assert.equal(item.metrics.approvalPosture, "restricted_auto");
  item = buildApprovalWatchdogHealth(cfg, { ...wd, localCrashRestarts: 0 }, { checks: [{ id: "9_no_rogue_approver", status: "WARN", detail: "external approve-agent detected" }] }, audit, NOW);
  assert.equal(item.status, "degraded"); assert.match(item.hint, /外部自动审批进程/);
  assert.equal(buildApprovalWatchdogHealth({ ...cfg, watchdogEnabled: false }, { ...wd, watchdogActive: false }, null, audit, NOW).status, "idle");
  assert.equal(buildApprovalWatchdogHealth(cfg, { ...wd, watchdogActive: false }, null, audit, NOW).status, "degraded");
  assert.equal(buildApprovalWatchdogHealth(cfg, { ...wd, localCrashRestarts: 3 }, null, audit, NOW).status, "degraded");
  assert.equal(buildApprovalWatchdogHealth({ ...cfg, autoApproveCards: false }, wd, null, audit, NOW).metrics.approvalPosture, "manual_only");
});

test("health redaction removes the actual key, bearer values and JSON credential fields from nested output", () => {
  const tmp = tmpDir("gemlatch-health-redact-");
  try {
    const key = "K".repeat(18) + "_" + "q".repeat(24);
    const keyFile = path.join(tmp, "secret.key"); fs.writeFileSync(keyFile, key + "\n");
    const secrets = loadRedactionSecrets({ keyFile });
    assert.deepEqual(secrets, [key]);
    const input = { summary: "GET https://gemlatch.example.com/mcp/" + key + " with Bearer abcdefghijklmnop and " + key, nested: [{ note: "Authorization: Bearer abcdefghijklmnop" }, '{"token":"top-secret-value"}'] };
    const before = JSON.stringify(input);
    const safe = redactHealthValue(input, secrets);
    const text = JSON.stringify(safe);
    assert.equal(text.includes(key), false); assert.equal(text.includes("abcdefghijklmnop"), false); assert.equal(text.includes("top-secret-value"), false);
    assert.match(text, /\/mcp\/<redacted-key>/); assert.match(text, /<redacted-key>/); assert.match(text, /Bearer <redacted>/);
    assert.equal(JSON.stringify(input), before, "redaction must not mutate the caller's object");
    assert.equal(redactHealthText("nothing secret", secrets), "nothing secret");
    assert.deepEqual(loadRedactionSecrets({ keyFile: path.join(tmp, "missing") }), []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("approval audit summary is bounded to recent valid entries including one rotated backup", () => {
  const tmp = tmpDir("gemlatch-audit-tail-");
  try {
    const now = Date.parse("2026-12-24T00:00:00.000Z");
    const logDir = path.join(tmp, "logs"); fs.mkdirSync(logDir);
    const line = (t, i) => JSON.stringify({ t: new Date(t).toISOString(), i, toolName: "report_task_done" }) + "\n";
    fs.writeFileSync(path.join(logDir, "approval-audit.jsonl"), line(now - 3600000, "recent-main") + line(now - 25 * 3600000, "old-main") + "not json\n");
    fs.writeFileSync(path.join(logDir, "approval-audit.jsonl.1"), line(now - 2 * 3600000, "recent-rotated") + line(now + 20 * 60000, "future-ignored") + line(now + 1 * 3600000, "future-ignored-2"));
    const s = summarizeApprovalAudit(logDir, now);
    assert.equal(s.clicks24h, 2); assert.equal(s.filesRead, 2); assert.equal(s.readable, true); assert.equal(s.mostRecentAt, new Date(now - 3600000).toISOString());
    assert.equal(s.windowMs, 24 * 3600000);
    const missing = summarizeApprovalAudit(path.join(tmp, "missing-dir"), now);
    assert.equal(missing.clicks24h, 0); assert.equal(missing.readable, true);
    assert.equal(summarizeApprovalAudit("", now).readable, false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("health aggregator keeps fast polling honest, caches deep probes by TTL, public by cooldown and invalidates on config change", async () => {
  const tmp = tmpDir("gemlatch-health-life-");
  try {
    let now = NOW;
    const cfg = normalizeConfig({ workspace: process.cwd(), gemlatchDir: tmp, logDir: path.join(tmp, "logs"), hostname: "gemlatch.example.com", uiMode: "chat", webModel: "Neon" });
    const calls = { doctor: [], fetch: [], inspect: 0, cdp: 0 };
    const agg = createHealthAggregator({
      clock: () => now, getConfig: () => cfg, supervisor: { status: () => healthyStatus() },
      inspect: async () => { calls.inspect++; return READY_INSPECT; },
      getDownloads: () => [],
      getCdp: async () => { calls.cdp++; return { browser: "Edg/159.0.4402.72", webSocketDebuggerUrl: "ws://127.0.0.1:9222/secret" }; },
      fetchJson: async (port, pathname) => { calls.fetch.push([port, pathname]); if (pathname === "/health") return GATEWAY; if (pathname === "/_proxy/stats") return PROXY_STATS; throw new Error("unexpected probe " + pathname); },
      runDoctor: async (received, options) => { calls.doctor.push({ received, options }); return { ok: true, summary: { pass: 11 }, checks: passingChecks() }; },
      deepTtlMs: 60000, publicTtlMs: 300000, publicCooldownMs: 5000, fastTimeoutMs: 500, deepTimeoutMs: 1000,
    });
    const fast0 = await agg.collect("fast");
    assert.deepEqual(fast0.items.map((i) => i.id), HEALTH_CARD_ORDER);
    assert.equal(calls.doctor.length, 0, "fast polling must not start doctor probes");
    assert.equal(fast0.mode, "fast"); assert.equal(fast0.items.find((i) => i.id === "gemini_web").status, "unknown"); assert.equal(fast0.overall, "degraded");
    for (const id of ["setup_stage", "gateway", "proxy", "tunnel", "browser_cdp", "key_consistency", "approval_watchdog"]) assert.equal(fast0.items.find((i) => i.id === id).status, "ok", id);
    assert.equal(JSON.stringify(fast0).includes("ws://127.0.0.1:9222/secret"), false);
    assert.equal(fast0.items.find((i) => i.id === "browser_cdp").metrics.configuredMode, "headless");
    const deep = await agg.collect("deep");
    assert.equal(calls.doctor.length, 1); assert.deepEqual(calls.doctor[0].options, { includePublic: false, includeCdp: true });
    assert.equal(calls.doctor[0].received.workspace, process.cwd());
    assert.equal(deep.mode, "deep"); assert.equal(deep.overall, "ok"); assert.equal(deep.items.find((i) => i.id === "gemini_web").status, "ok"); assert.equal(deep.deepCheckedAt, new Date(NOW).toISOString());
    const fastCached = await agg.collect("fast");
    assert.equal(calls.doctor.length, 1); assert.equal(fastCached.mode, "fast"); assert.equal(fastCached.overall, "ok"); assert.equal(fastCached.deepCheckedAt, new Date(NOW).toISOString());
    now = NOW + 61000;
    const stale = await agg.collect("fast");
    assert.equal(calls.doctor.length, 1); assert.equal(stale.overall, "degraded"); assert.equal(stale.stale, true);
    const geminiStale = stale.items.find((i) => i.id === "gemini_web"); assert.equal(geminiStale.status, "unknown"); assert.equal(geminiStale.stale, true); assert.equal(stale.deepCheckedAt, new Date(NOW).toISOString());
    const freshDeep = await agg.collect("deep");
    assert.equal(calls.doctor.length, 2); assert.equal(freshDeep.overall, "ok"); assert.equal(freshDeep.deepCheckedAt, new Date(now).toISOString());
    const public1 = await agg.collect("public");
    assert.equal(calls.doctor.length, 3); assert.deepEqual(calls.doctor[2].options, { includePublic: true, includeCdp: true });
    assert.equal(public1.mode, "public"); assert.equal(public1.overall, "ok"); assert.equal(public1.items.find((i) => i.id === "tunnel").metrics.publicProbe, "PASS"); assert.ok(public1.publicCheckedAt);
    const publicCooldown = await agg.collect("public");
    assert.equal(calls.doctor.length, 3, "public cooldown suppresses an immediate duplicate user probe"); assert.equal(publicCooldown.mode, "public"); assert.equal(publicCooldown.overall, "ok");
    now += 6000;
    await agg.collect("public");
    assert.equal(calls.doctor.length, 4, "explicit public probe runs again once cooldown elapses");
    assert.equal(calls.doctor[3].options.includePublic, true);
    agg.invalidate(); now += 1;
    const afterInvalidate = await agg.collect("fast");
    assert.equal(calls.doctor.length, 4); assert.equal(afterInvalidate.items.find((i) => i.id === "gemini_web").status, "unknown"); assert.equal(afterInvalidate.deepCheckedAt, null); assert.equal(afterInvalidate.overall, "degraded"); assert.equal(afterInvalidate.publicCheckedAt, null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("health aggregator isolates a hanging doctor and failing probes with bounded time and safe reasons", async () => {
  const tmp = tmpDir("gemlatch-health-degrade-");
  try {
    const key = "Q".repeat(43);
    const cfg = normalizeConfig({ workspace: process.cwd(), gemlatchDir: tmp, logDir: path.join(tmp, "logs"), hostname: "gemlatch.example.com", uiMode: "chat", webModel: "Neon", browserMode: "headless" });
    fs.writeFileSync(cfg.keyFile, key);
    const mismatch = { keyPrefix: "oldKEY", keyLen: 43, keySha256: "1234567890ab", count: 2, lastSeen: "2026-12-24T00:59:00.000Z", rawKey: key };
    let doctorFinished = false;
    const agg = createHealthAggregator({
      clock: () => NOW, getConfig: () => cfg,
      supervisor: { status: () => ({ ...healthyStatus(), gateway: "gateway:owned", proxy: "proxy:owned", tunnel: "tunnel:down", lastError: "tunnel is down for " + key }) },
      inspect: async () => { throw new Error("EACCES reading config for " + key); },
      getDownloads: () => [],
      getCdp: async () => null,
      fetchJson: async (port, pathname) => { if (pathname === "/health") return new Promise(() => {}); if (pathname === "/_proxy/stats") return { ...PROXY_STATS, mismatchKeys: 1, recentMismatchKeys: [mismatch] }; throw new Error("unexpected"); },
      runDoctor: async () => { await new Promise(() => {}); doctorFinished = true; return { checks: [] }; },
      fastTimeoutMs: 45, deepTimeoutMs: 50, publicTimeoutMs: 60, deepTtlMs: 60000,
    });
    const started = Date.now();
    const h = await agg.collect("deep");
    assert.ok(Date.now() - started < 1500, "bounded timeouts should finish promptly");
    assert.equal(doctorFinished, false);
    assert.equal(h.overall, "fail"); assert.equal(h.mode, "deep");
    const byId = Object.fromEntries(h.items.map((i) => [i.id, i]));
    assert.equal(byId.setup_stage.status, "unknown"); assert.match(byId.setup_stage.hint, /读取失败/);
    assert.equal(byId.gateway.status, "fail"); assert.match(byId.gateway.hint, /timed out|超时|探测/);
    assert.equal(byId.proxy.status, "ok", "the proxy itself still preserves annotations; the mismatched key has its own failing card");
    assert.equal(byId.tunnel.status, "fail");
    assert.equal(byId.browser_cdp.status, "fail");
    assert.equal(byId.gemini_web.status, "unknown"); assert.match(byId.gemini_web.hint, /timed out/);
    assert.equal(byId.key_consistency.status, "fail"); assert.equal(byId.key_consistency.metrics.candidates[0].keyPrefix, "oldKEY"); assert.equal(byId.key_consistency.metrics.candidates[0].rawKey, undefined);
    assert.equal(byId.approval_watchdog.status, "degraded");
    const rawText = JSON.stringify(h); assert.equal(rawText.includes(key), false, "current secret must be redacted even inside error details"); assert.match(rawText, /<redacted-key>/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("health aggregator single-flights concurrent identical deep probes and ignores an invalidated in-flight result", async () => {
  const tmp = tmpDir("gemlatch-health-flight-");
  try {
    const cfg = normalizeConfig({ workspace: process.cwd(), gemlatchDir: tmp, logDir: path.join(tmp, "logs"), hostname: "gemlatch.example.com", uiMode: "chat" });
    let release; let calls = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    const agg = createHealthAggregator({
      clock: () => NOW + calls * 1000, getConfig: () => cfg, supervisor: { status: () => healthyStatus() }, inspect: async () => READY_INSPECT, getDownloads: () => [], getCdp: async () => ({ browser: "Edg/159" }),
      fetchJson: async (port, pathname) => pathname === "/health" ? GATEWAY : PROXY_STATS,
      runDoctor: async () => { calls++; await gate; return { checks: passingChecks() }; }, deepTtlMs: 60000, deepTimeoutMs: 3000,
    });
    const p1 = agg.collect("deep"); const p2 = agg.collect("deep");
    await delay(20); assert.equal(calls, 1, "only one doctor probe may be in flight for the same tier");
    release();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(calls, 1); assert.equal(a.items.find((i) => i.id === "gemini_web").status, "ok"); assert.equal(b.items.find((i) => i.id === "gemini_web").status, "ok");
    // A rejected single-flight must not poison the next attempt.
    let failOnce = true; let c2 = 0;
    const agg2 = createHealthAggregator({ clock: () => NOW, config: cfg, supervisor: { status: () => healthyStatus() }, inspect: async () => READY_INSPECT, getDownloads: () => [], getCdp: async () => ({ browser: "Edg/159" }), fetchJson: async (p, n) => n === "/health" ? GATEWAY : PROXY_STATS, runDoctor: async () => { c2++; if (failOnce) { failOnce = false; throw new Error("doctor exploded asynchronously"); } return { checks: passingChecks() }; }, deepTtlMs: 60000 });
    const failed = await agg2.collect("deep"); assert.equal(c2, 1); assert.equal(failed.items.find((i) => i.id === "gemini_web").status, "unknown"); assert.match(failed.items.find((i) => i.id === "gemini_web").hint, /doctor exploded/);
    const recovered = await agg2.collect("deep"); assert.equal(c2, 2); assert.equal(recovered.items.find((i) => i.id === "gemini_web").status, "ok");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

function fakeWebServer() {
  const routes = new Map();
  return {
    routes,
    register(route) {
      assert.equal(route.auth, "required");
      if (routes.has(route.path)) throw new Error("duplicate route " + route.path);
      routes.set(route.path, route); return () => routes.delete(route.path);
    },
  };
}
function httpRequest(port, options = {}) {
  return new Promise((resolve, reject) => {
    const method = options.method || "GET"; const body = options.body === undefined ? undefined : String(options.body);
    const headers = { ...(options.headers || {}) };
    if (body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-length")) headers["Content-Length"] = String(Buffer.byteLength(body));
    const req = http.request({ host: "127.0.0.1", port, path: options.path || "/", method, headers }, (res) => { const chunks = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") })); });
    req.on("error", reject); if (body !== undefined) req.write(body); req.end();
  });
}
async function serveRoutes(webServer) {
  const server = http.createServer((req, res) => {
    let pathname = "/"; try { pathname = new URL(req.url || "/", "http://127.0.0.1").pathname; } catch {}
    const route = webServer.routes.get(pathname);
    if (!route) { res.writeHead(404, { "Content-Type": "text/plain" }); res.end("route not found"); return; }
    Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); try { res.end("handler error"); } catch {} });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: async () => { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); } };
}

test("authenticated settings routes enforce methods, same-origin writes, JSON type, size, parsing and disposal", async () => {
  const web = fakeWebServer(); const saves = []; const healthModes = []; let nextSave = { ok: true, revision: "r-new" };
  const api = { getState: async () => ({ ok: true, revision: "r1", config: { mention: "Gemlatch" }, secret: "never" }), getHealth: async (mode) => { healthModes.push(mode); return { ok: true, mode, health: { overall: "unknown", items: [] } }; }, saveConfig: async (input) => { saves.push(input); return nextSave; } };
  const dispose = registerGemlatchRoutes(web, api); const srv = await serveRoutes(web);
  try {
    assert.deepEqual([...web.routes.keys()].sort(), [API_PREFIX + "/config", API_PREFIX + "/health", API_PREFIX + "/state"].sort());
    for (const route of web.routes.values()) { assert.equal(route.kind, "exact"); assert.equal(route.auth, "required"); }
    let r = await httpRequest(srv.port, { path: API_PREFIX + "/state" });
    assert.equal(r.status, 200); assert.equal(r.headers["cache-control"], "no-store, max-age=0"); assert.equal(r.headers["x-content-type-options"], "nosniff"); assert.match(r.headers["content-type"], /^application\/json/); assert.match(r.headers["content-security-policy"] || "", /default-src 'none'/); assert.equal(JSON.parse(r.text).revision, "r1");
    r = await httpRequest(srv.port, { method: "HEAD", path: API_PREFIX + "/state" }); assert.equal(r.status, 200); assert.equal(r.text, ""); assert.ok(Number(r.headers["content-length"]) > 0);
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/state", headers: { "Content-Type": "application/json" }, body: "{}" }); assert.equal(r.status, 405); assert.equal(r.headers.allow, "GET, HEAD");
    for (const [query, expected] of [["deep", "deep"], ["public", "public"], ["evil", "fast"], ["", "fast"]]) { r = await httpRequest(srv.port, { path: API_PREFIX + "/health" + (query ? "?mode=" + query : "") }); assert.equal(r.status, 200); assert.equal(JSON.parse(r.text).mode, expected); }
    assert.deepEqual(healthModes, ["deep", "public", "fast", "fast"]);
    r = await httpRequest(srv.port, { path: API_PREFIX + "/config" }); assert.equal(r.status, 405); assert.equal(r.headers.allow, "POST");
    const origin = "http://127.0.0.1:" + srv.port;
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ patch: {}, revision: "r1" }) }); assert.equal(r.status, 415);
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ patch: {}, revision: "r1" }) }); assert.equal(r.status, 403); assert.equal(JSON.parse(r.text).code, "csrf_rejected");
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, body: JSON.stringify({ patch: {}, revision: "r1" }) }); assert.equal(r.status, 403);
    assert.equal(saves.length, 0, "rejected requests must never reach saveConfig");
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" }, body: "{not-json" }); assert.equal(r.status, 400); assert.equal(JSON.parse(r.text).code, "invalid_json");
    const tooBig = JSON.stringify({ patch: { mention: "x".repeat(MAX_CONFIG_BODY_BYTES + 10) }, revision: "r1" });
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: origin }, body: tooBig }); assert.equal(r.status, 413); assert.equal(JSON.parse(r.text).code, "payload_too_large"); assert.equal(saves.length, 0);
    for (const bad of [{ revision: "r1" }, { patch: [], revision: "r1" }, { patch: {}, revision: "r1", restart: "yes" }, { patch: {}, revision: 123 }]) { r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(bad) }); assert.equal(r.status, 400, JSON.stringify(bad)); }
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json; charset=utf-8", Origin: origin, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ patch: { watchdogIntervalMs: 21000 }, revision: "r1" }) });
    assert.equal(r.status, 200); assert.equal(saves.length, 1); assert.deepEqual(saves[0], { patch: { watchdogIntervalMs: 21000 }, revision: "r1", forceOverwrite: false, restart: true, source: "settings_page" });
    nextSave = { ok: false, code: "validation_error", httpStatus: 400, fieldErrors: { proxyPort: "bad" }, warnings: [] };
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ patch: { proxyPort: "bad" }, revision: "r1", restart: false }) }); assert.equal(r.status, 400); assert.equal(JSON.parse(r.text).fieldErrors.proxyPort, "bad"); assert.equal(saves.at(-1).restart, false);
    nextSave = { ok: false, code: "revision_conflict", httpStatus: 409, currentRevision: "r9" };
    r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ patch: { mention: "x" }, revision: "r1", forceOverwrite: true }) }); assert.equal(r.status, 409); assert.equal(JSON.parse(r.text).currentRevision, "r9"); assert.equal(saves.at(-1).forceOverwrite, true);
    nextSave = { ok: false, code: "config_editor_unavailable", httpStatus: 503 }; r = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ patch: { mention: "x" }, revision: "r1" }) }); assert.equal(r.status, 503);
    dispose(); dispose(); assert.equal(web.routes.size, 0);
    r = await httpRequest(srv.port, { path: API_PREFIX + "/state" }); assert.equal(r.status, 404);
    assert.equal(isSameOriginWrite({ headers: { host: "127.0.0.1:3080" } }), true);
    assert.equal(isSameOriginWrite({ headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" } }), true);
    assert.equal(isSameOriginWrite({ headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080", "sec-fetch-site": "cross-site" } }), false);
    assert.equal(isSameOriginWrite({ headers: { origin: "null", host: "127.0.0.1:3080" } }), false);
    assert.equal(isSameOriginWrite({ headers: {} }), false);
  } finally { dispose(); await srv.close(); }
});

test("real plugin apply serves settings state, validates, persists through configEditor, detects conflicts and reports apply scope", async () => {
  const tmp = tmpDir("gemlatch-settings-apply-");
  const cleanups = []; const tools = {}; const web = fakeWebServer(); const key = "Z".repeat(20) + "_" + "x".repeat(22);
  const raw = { autoStart: false, gemlatchDir: tmp, workspace: tmp, hostname: "", enableTunnel: false, enableBrowserAutoLaunch: false, watchdogEnabled: false, browserMode: "headless", autoApproveCards: false, mention: "Gemlatch", logDir: path.join(tmp, "logs"), runtimeDir: path.join(tmp, "runtime") };
  fs.writeFileSync(path.join(tmp, "secret.key"), key);
  const skillsProviders = [];
  const skillsService = { registerProvider(create) { const provider = create({ signal: new AbortController().signal, invalidate() {} }); skillsProviders.push(provider); return () => { const i = skillsProviders.indexOf(provider); if (i >= 0) skillsProviders.splice(i, 1); }; } };
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; },
    tools: { register(def) { tools[def.name] = def; return () => { delete tools[def.name]; }; } },
    get(name) { if (name === "configEditor") return { edit(entry, updater) { const next = updater({ ...raw }); for (const k of Object.keys(raw)) delete raw[k]; Object.assign(raw, JSON.parse(JSON.stringify(next))); return Promise.resolve(); } }; return undefined; },
    fiber: { entry: { id: "test" } },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.length === 1 && deps[0] === "webServer") { callback({ effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; }, webServer: web }); return; }
      if (Array.isArray(deps) && deps.length === 1 && deps[0] === "skills") { callback({ effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; }, skills: skillsService }); return; }
      assert.fail("unexpected optional service request " + JSON.stringify(deps));
    },
  };
  applyPlugin(ctx, raw); const srv = await serveRoutes(web);
  try {
    assert.equal(typeof tools.gemlatch_setup.execute, "function");
    const url = API_PREFIX + "/state";
    let r = await httpRequest(srv.port, { path: url }); assert.equal(r.status, 200);
    let state = JSON.parse(r.text);
    assert.equal(state.ok, true); assert.equal(state.version, "1.1.4"); assert.equal(state.writable, true); assert.equal(state.schemaMeta.fields.length, 38);
    assert.equal(state.config.watchdogIntervalMs, 15000); assert.equal(state.config.browserMode, "headless"); assert.equal(state.applyState.status, "idle");
    assert.equal(state.health.items.length, 8); assert.equal(state.health.items.find((i) => i.id === "gemini_web").status, "unknown"); assert.notEqual(state.health.overall, "ok");
    assert.equal(state.onboarding.needsSetup, true, "fresh incomplete config is invited to use the guide"); assert.equal(state.onboarding.skillAvailable, true); assert.equal(state.onboarding.skillName, "gemlatch-setup"); assert.equal(state.onboarding.provider, "none", "the fixture disables the tunnel"); assert.match(state.onboarding.summary, /尚未/);
    assert.equal(skillsProviders.length, 1); const skillCandidates = await skillsProviders[0].list({}); assert.equal(skillCandidates[0].name, "gemlatch-setup"); assert.equal(skillCandidates[0].source, "bundled"); assert.match((await skillsProviders[0].get(skillCandidates[0], {})).content, /GemLatch 初次配置向导/);
    assert.equal(r.text.includes(key), false, "state response must never include secret.key contents");
    assert.equal(state.config.keyFile, "", "expert override remains empty (auto-derived)");
    assert.equal(state.effective.keyFile, path.join(tmp, "secret.key"), "only the effective path is exposed, never its content");
    const originalRevision = state.revision;
    assert.equal(originalRevision, computeConfigRevision(editableConfigValues(raw)));
    const post = async (body) => { const out = await httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + srv.port }, body: JSON.stringify(body) }); return { ...out, json: JSON.parse(out.text) }; };
    r = await post({ patch: { watchdogIntervalMs: 100 }, revision: originalRevision, restart: false });
    assert.equal(r.status, 400); assert.equal(r.json.code, "validation_error"); assert.ok(r.json.fieldErrors.watchdogIntervalMs); assert.equal(raw.watchdogIntervalMs, undefined, "invalid save must not touch stored config");
    r = await post({ patch: { watchdogIntervalMs: 20000 }, revision: originalRevision, restart: false });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.saved.watchdogIntervalMs, 20000); assert.equal(r.json.restarted, false); assert.equal(r.json.applyState.status, "pending_restart"); assert.equal(r.json.savedState, "saved_pending_restart"); assert.equal(r.json.impact.needsStackRestart, true); assert.equal(raw.watchdogIntervalMs, 20000);
    assert.notEqual(r.json.revision, originalRevision); assert.equal(r.json.applyState.pendingKeys.includes("watchdogIntervalMs"), true);
    const revision2 = r.json.revision;
    r = await httpRequest(srv.port, { path: url }); state = JSON.parse(r.text); assert.equal(state.config.watchdogIntervalMs, 20000); assert.equal(state.revision, revision2); assert.equal(state.applyState.status, "pending_restart");
    r = await post({ patch: { watchdogIntervalMs: 21000 }, revision: originalRevision, restart: false });
    assert.equal(r.status, 409); assert.equal(r.json.code, "revision_conflict"); assert.equal(r.json.currentRevision, revision2); assert.equal(raw.watchdogIntervalMs, 20000, "stale revision must not overwrite");
    r = await post({ patch: { watchdogIntervalMs: 21000 }, revision: originalRevision, forceOverwrite: true, restart: false });
    assert.equal(r.status, 200); assert.equal(raw.watchdogIntervalMs, 21000);
    const revision3 = r.json.revision;
    r = await post({ patch: { mention: "Gemlatch2" }, revision: revision3, restart: false });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.applyState.status, "applied"); assert.equal(r.json.savedState, "saved_applied"); assert.equal(r.json.applyState.pendingRestart, false); assert.equal(raw.mention, "Gemlatch2");
    r = await post({ patch: { browserMode: "visible" }, revision: r.json.revision, restart: false });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.needsBrowserRestart, true); assert.equal(r.json.applyState.status, "pending_restart"); assert.equal(r.json.applyState.needsBrowserRestart, true); assert.equal(r.json.savedState, "saved_needs_browser_restart"); assert.equal(raw.browserMode, "visible");
    r = await post({ patch: { mention: "third-party-state" } }); assert.equal(r.status, 428); assert.equal(r.json.code, "revision_required"); assert.equal(raw.mention, "Gemlatch2");
    // The legacy MCP configure tool shares persistence/validation and still accepts its non-immutable source.
    const legacy = await tools.gemlatch_setup.execute({ action: "configure", patch: { autoApproveMode: "once" }, restart: false });
    assert.equal(legacy.ok, true); assert.equal(legacy.saved.autoApproveMode, "once"); assert.equal(raw.autoApproveMode, "once"); assert.equal(legacy.savedState, "saved_applied");
    r = await httpRequest(srv.port, { path: url }); state = JSON.parse(r.text); assert.equal(state.config.autoApproveMode, "once"); assert.equal(state.config.mention, "Gemlatch2");
    assert.equal(r.text.includes(key), false);
  } finally {
    for (const dispose of cleanups.reverse()) { try { await dispose(); } catch {} }
    await srv.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseHealthDetail strips Material Icon ligatures and preserves spaced model names", () => {
  assert.equal(normalizeProbeWebModel("Neon keyboard_arrow_down"), "Neon");
  assert.equal(normalizeProbeWebModel("2.5 Pro expand_more"), "2.5 Pro");
  assert.deepEqual(
    parseHealthDetail("logged_in=true, input_ready=true, ui_mode=unknown, web_model=Neon keyboard_arrow_down, page_lang=zh-CN"),
    { logged_in: "true", input_ready: "true", ui_mode: "unknown", web_model: "Neon", page_lang: "zh-CN" }
  );
  assert.deepEqual(
    parseHealthDetail("logged_in=true, input_ready=true, ui_mode=task, web_model=2.5 Pro"),
    { logged_in: "true", input_ready: "true", ui_mode: "task", web_model: "2.5 Pro" }
  );
});

test("buildGeminiHealth warns on non-English page with unknown ui_mode instead of faking configured uiMode", () => {
  const checks = (detail) => ({ checks: [{ id: "8_cdp_gemini", status: "PASS", detail }] });
  const zhUnknown = buildGeminiHealth(
    BASE_CONFIG,
    true,
    checks("logged_in=true, input_ready=true, ui_mode=unknown, web_model=Neon keyboard_arrow_down, page_lang=zh-CN"),
    false,
    NOW,
    ""
  );
  assert.equal(zhUnknown.status, "degraded");
  assert.equal(zhUnknown.metrics.pageLang, "zh-CN");
  assert.equal(zhUnknown.metrics.pageWebModel, "Neon");
  assert.match(zhUnknown.hint, /English \(US\)/);
  assert.match(zhUnknown.hint, /exit 13/);

  const enNotExposed = buildGeminiHealth(
    BASE_CONFIG,
    true,
    checks("logged_in=true, input_ready=true, ui_mode=not-exposed, web_model=Neon, page_lang=en-US"),
    false,
    NOW,
    ""
  );
  assert.equal(enNotExposed.status, "ok");
  assert.equal(enNotExposed.metrics.pageUiMode, "not-exposed");
  assert.equal(enNotExposed.metrics.uiModeApplicable, false);
  assert.match(enNotExposed.summary, /uiMode 不适用/);
  assert.doesNotMatch(enNotExposed.summary, /chat \/ Neon/);
  assert.doesNotMatch(enNotExposed.hint, /English \(US\)/);
  assert.match(enNotExposed.hint, /旧版 Chat\/Task 开关/);
  const enUnknown = buildGeminiHealth(
    BASE_CONFIG,
    true,
    checks("logged_in=true, input_ready=true, ui_mode=unknown, web_model=Neon, page_lang=en-US"),
    false,
    NOW,
    ""
  );
  assert.equal(enUnknown.status, "degraded", "an unexplained unknown from a PASS doctor check stays fail-closed");
  assert.match(enUnknown.summary, /ui_mode 未识别/);
  const modelUnknown = buildGeminiHealth(BASE_CONFIG, true, checks("logged_in=true, input_ready=true, ui_mode=chat, web_model=unknown, page_lang=en-US"), false, NOW, "");
  assert.equal(modelUnknown.status, "degraded");
  assert.match(modelUnknown.summary, /模型未识别/);
  assert.match(modelUnknown.hint, /模型/);
});

test("saving through settings API without stack restart marks snapshot applied so the 2s watcher does not bounce the stack", { timeout: 6000 }, async () => {
  const tmp = tmpDir("gemlatch-v110-no-bounce-");
  const cleanups = [];
  const web = fakeWebServer();
  const raw = {
    autoStart: false,
    gemlatchDir: tmp,
    workspace: tmp,
    hostname: "",
    enableTunnel: false,
    enableBrowserAutoLaunch: false,
    watchdogEnabled: false,
    autoApproveCards: false,
    logDir: path.join(tmp, "logs"),
    runtimeDir: path.join(tmp, "runtime"),
  };
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; },
    tools: { register() { return () => {}; } },
    get(name) {
      if (name === "configEditor") {
        return {
          edit(_entry, updater) {
            const next = updater({ ...raw });
            for (const k of Object.keys(raw)) delete raw[k];
            Object.assign(raw, JSON.parse(JSON.stringify(next)));
            return Promise.resolve();
          },
        };
      }
      return undefined;
    },
    fiber: { entry: { id: "test" } },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps[0] === "webServer") {
        callback({ effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; }, webServer: web });
      }
    },
  };
  applyPlugin(ctx, raw);
  const srv = await serveRoutes(web);
  try {
    const stRes = await httpRequest(srv.port, { path: API_PREFIX + "/state" });
    const rev = JSON.parse(stRes.text).revision;
    const saveRes = await httpRequest(srv.port, {
      method: "POST",
      path: API_PREFIX + "/config",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + srv.port },
      body: JSON.stringify({ patch: { autoApproveCards: true }, revision: rev, restart: false }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(JSON.parse(saveRes.text).savedState, "saved_applied");
    await delay(2300);
    const logFile = path.join(raw.logDir, "gemlatch-suite.log");
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    assert.doesNotMatch(logText, /settings-changed/, "2s watcher must not fire after a settings-page save");
  } finally {
    for (const dispose of cleanups.reverse()) { try { await dispose(); } catch {} }
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doctor probe verdicts separate a retired mode switch from real page or model mismatches", () => {
  const cfg = { uiMode: "chat", webModel: "Neon" };
  const good = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "chat", web_model: "Neon keyboard_arrow_down", page_lang: "en-US" }, cfg);
  assert.equal(good.status, "PASS");
  assert.match(good.detail, /ui_mode=chat, web_model=Neon,/);
  assert.equal(good.hint, null);
  for (const rawUi of [null, "unknown"]) {
    const retired = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: rawUi, web_model: "Neon", page_lang: "en" }, cfg);
    assert.equal(retired.status, "PASS", "a ready English page with only the unified model picker has no legacy uiMode to verify");
    assert.match(retired.detail, /ui_mode=not-exposed, web_model=Neon, page_lang=en/);
    assert.equal(retired.hint, null);
    assert.doesNotMatch(retired.detail, /ui_mode=(?:chat|task)/, "the retired switch must never be reported as a guessed mode");
  }
  const modeDrift = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "task", web_model: "Neon", page_lang: "en" }, cfg);
  assert.equal(modeDrift.status, "WARN"); assert.match(modeDrift.detail, /ui_mode=task, web_model=Neon/); assert.match(modeDrift.hint, /ui_mode='task'/); assert.match(modeDrift.hint, /configured to 'chat'/);
  const modelDrift = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "chat", web_model: "Other", page_lang: "en" }, cfg);
  assert.equal(modelDrift.status, "WARN"); assert.match(modelDrift.detail, /web_model=Other/); assert.match(modelDrift.hint, /web_model='Other'/); assert.match(modelDrift.hint, /configured to 'Neon'/);
  const zh = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "unknown", web_model: "Neon", page_lang: "zh-CN" }, cfg);
  assert.equal(zh.status, "WARN"); assert.match(zh.detail, /ui_mode=unknown/); assert.match(zh.hint, /English \(US\)/); assert.match(zh.hint, /exit 13/);
  const enNoModel = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "unknown", web_model: "unknown", page_lang: "en-US" }, cfg);
  assert.equal(enNoModel.status, "WARN"); assert.match(enNoModel.detail, /ui_mode=unknown, web_model=unknown/); assert.match(enNoModel.hint, /after it finishes loading/); assert.match(enNoModel.hint, /webModel/);
  const model = evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "chat", web_model: "unknown", page_lang: "en-US" }, cfg);
  assert.equal(model.status, "WARN"); assert.match(model.detail, /web_model=unknown/); assert.match(model.hint, /webModel/);
  assert.equal(evaluateGeminiProbe({ logged_in: true, input_ready: true, ui_mode: "none", web_model: "unknown", page_lang: "en-US" }, cfg).status, "WARN");
  const signedOut = evaluateGeminiProbe({ logged_in: false, input_ready: true, ui_mode: "chat", web_model: "Neon", page_lang: "en-US" }, cfg);
  assert.equal(signedOut.status, "WARN"); assert.match(signedOut.detail, /logged_in=false/); assert.match(signedOut.hint, /signed-in/);
  const signedOutRetired = evaluateGeminiProbe({ logged_in: false, input_ready: true, ui_mode: null, web_model: "Neon", page_lang: "en" }, cfg);
  assert.equal(signedOutRetired.status, "WARN"); assert.match(signedOutRetired.detail, /ui_mode=unknown/); assert.doesNotMatch(signedOutRetired.detail, /not-exposed/);
  assert.equal(evaluateGeminiProbe({ logged_in: true, input_ready: false, ui_mode: "chat", web_model: "Neon" }, cfg).status, "WARN", "a ready UI alone cannot replace a usable input area");
  assert.equal(evaluateGeminiProbe({ logged_in: true, input_ready: false, ui_mode: null, web_model: "Neon", page_lang: "en" }, cfg).status, "WARN", "not-exposed still requires a ready input area");
 });

test("public endpoint hint ignores ignored Cloudflare fields and disabling but reports real origin changes", () => {
  const raw = { tunnelProvider: "tailscale", enableTunnel: true, hostname: "legacy.example.com", tailscalePort: 443, workspace: process.cwd() };
  const hints = { tailscaleDnsName: "box.tail123.ts.net" };
  const ts = normalizeConfig(raw);
  assert.equal(ts.effectiveTunnelProvider, "tailscale");
  assert.equal(publicEndpointChange(ts, normalizeConfig({ ...raw, hostname: "renamed.example.com" }), hints), false);
  assert.equal(publicEndpointChange(ts, normalizeConfig({ ...raw, tailscalePort: 8443 }), hints), true);
  const off = normalizeConfig({ ...raw, enableTunnel: false });
  assert.equal(off.effectiveTunnelProvider, "none");
  assert.equal(publicEndpointChange(ts, off, hints), false, "disabling the tunnel does not ask to edit a stale Gemini URL");
  assert.equal(publicEndpointChange(off, ts, hints), true, "enabling a tunnel introduces the first public origin");
  const cf = normalizeConfig({ ...raw, tunnelProvider: "cloudflare", hostname: "cf.example.com" });
  assert.equal(publicEndpointChange(ts, cf, hints), true);
  assert.equal(publicEndpointChange(cf, normalizeConfig({ ...raw, tunnelProvider: "cloudflare", hostname: "cf2.example.com" }), hints), true);
  assert.equal(publicEndpointChange(ts, normalizeConfig({ ...raw, uiMode: "chat" }), {}), false, "same unresolved provider is not evidence of a change");
 });

test("non-restarting saves confirm only touched fields so concurrent edits and post-persist failures still reach the watcher", { timeout: 20000 }, async () => {
  const tmp = tmpDir("gemlatch-v112-save-race-");
  const cleanups = []; let mode = "concurrent";
  const web = fakeWebServer();
  const raw = { autoStart: false, gemlatchDir: tmp, workspace: tmp, hostname: "", enableTunnel: false, enableBrowserAutoLaunch: false, watchdogEnabled: false, autoApproveCards: false, proxyPort: 44906, gatewayPort: 44907, cdpPort: 44922, logDir: path.join(tmp, "logs"), runtimeDir: path.join(tmp, "runtime") };
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; },
    tools: { register() { return () => {}; } },
    get(name) {
      if (name === "configEditor") return { edit(_entry, updater) {
        const next = updater({ ...raw });
        for (const k of Object.keys(raw)) delete raw[k];
        Object.assign(raw, JSON.parse(JSON.stringify(next)));
        if (mode === "concurrent") {
          setTimeout(() => { raw.mention = "ConcurrentEdit"; }, 25);
        } else if (mode === "failOnce") {
          const value = raw.workspace; let failNext = true;
          Object.defineProperty(raw, "workspace", { enumerable: true, configurable: true, get() { if (failNext) { failNext = false; throw new Error("injected post-persist volatile read failure"); } return value; }, set() {} });
        }
        return Promise.resolve();
      } };
      return undefined;
    },
    fiber: { entry: { id: "test" } },
    inject(deps, callback) { if (Array.isArray(deps) && deps[0] === "webServer") callback({ effect(fn) { const dispose = fn(); if (typeof dispose === "function") cleanups.push(dispose); return dispose; }, webServer: web }); },
  };
  applyPlugin(ctx, raw);
  const srv = await serveRoutes(web);
  const post = (patch, revision) => httpRequest(srv.port, { method: "POST", path: API_PREFIX + "/config", headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:" + srv.port }, body: JSON.stringify({ patch, revision, restart: false }) });
  const logText = () => { const f = path.join(raw.logDir, "gemlatch-suite.log"); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : ""; };
  try {
    let rev = JSON.parse((await httpRequest(srv.port, { path: API_PREFIX + "/state" })).text).revision;
    let res = await post({ autoApproveCards: true }, rev);
    assert.equal(res.status, 200); assert.equal(JSON.parse(res.text).savedState, "saved_applied");
    assert.equal(raw.autoApproveCards, true); assert.equal(raw.mention, "ConcurrentEdit", "the edit landed during the save window");
    await delay(2300);
    assert.match(logText(), /settings-changed/, "an unrelated concurrent edit must still be observed and applied by the watcher");
    assert.equal(raw.autoApproveCards, true); assert.equal(raw.mention, "ConcurrentEdit");
    const countBeforeFailure = (logText().match(/settings-changed/g) || []).length;
    rev = JSON.parse((await httpRequest(srv.port, { path: API_PREFIX + "/state" })).text).revision;
    mode = "failOnce";
    res = await post({ autoApproveCards: false }, rev);
    const body = JSON.parse(res.text);
    assert.equal(res.status, 200); assert.equal(body.ok, true); assert.equal(body.savedState, "saved_stack_failed");
    assert.equal(body.applyState.status, "failed"); assert.match(body.applyState.lastError, /injected post-persist volatile read failure/);
    assert.equal(raw.autoApproveCards, false, "the patch was persisted before the injected failure");
    await delay(2300);
    assert.ok((logText().match(/settings-changed/g) || []).length > countBeforeFailure, "a failed apply must not stamp the snapshot; the watcher retries it");
  } finally {
    for (const dispose of cleanups.reverse()) { try { await dispose(); } catch {} }
    await srv.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
 });
