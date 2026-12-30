import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { inspectSetup, getDownloadStatus, PINNED } from "./bootstrap.mjs";
import { runDoctor, normalizeProbeWebModel, GEMINI_UI_MODE_NOT_EXPOSED } from "./doctor.mjs";
import { getCdpVersion, listCdpTargets } from "./cdp.mjs";
import { countGeminiTabs, getTabHygieneState } from "./tab-hygiene.mjs";

export const HEALTH_STATUSES = ["ok", "degraded", "fail", "idle", "unknown"];
export const HEALTH_LABELS = { ok: "正常", degraded: "降级", fail: "异常", idle: "未运行", unknown: "未知" };
export const HEALTH_TITLES = {
  setup_stage: "初始配置与运行资产", gateway: "GemLatch 网关", proxy: "本机代理", tunnel: "隧道",
  browser_cdp: "专用浏览器 CDP", gemini_web: "Gemini 网页端", key_consistency: "密钥一致性", approval_watchdog: "自动审批与看门狗",
};
export const HEALTH_CARD_ORDER = Object.keys(HEALTH_TITLES);
const AUDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const AUDIT_TAIL_BYTES = 128 * 1024;

export function isoAt(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }

/** Overall is fail if anything failed; unknown audits never masquerade as all-ok. */
export function aggregateOverall(items) {
  const list = Array.isArray(items) ? items : [];
  const statuses = list.map((it) => it && it.status);
  if (statuses.includes("fail")) return "fail";
  if (statuses.includes("degraded")) return "degraded";
  if (statuses.length > 0 && statuses.every((s) => s === "ok")) return "ok";
  if (statuses.length > 0 && statuses.every((s) => s === "idle")) return "idle";
  if (statuses.length > 0 && statuses.every((s) => s === "unknown")) return "unknown";
  if (statuses.includes("unknown")) return "degraded";
  return statuses.includes("ok") ? "ok" : "unknown";
}

export function healthItem(id, status, summary, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  return {
    id, title: HEALTH_TITLES[id] || id, status: HEALTH_STATUSES.includes(status) ? status : "unknown",
    summary: String(summary || ""), hint: String(opts.hint || ""), checkedAt: isoAt(now), stale: opts.stale === true,
    metrics: opts.metrics && typeof opts.metrics === "object" ? opts.metrics : {},
  };
}

export function parseHealthDetail(detail) {
  const out = {};
  const text = String(detail || "");
  for (const part of text.split(",")) {
    const m = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)=(.+?)\s*$/.exec(part);
    if (m) out[m[1]] = m[2].trim();
  }
  if (out.web_model) {
    const cleaned = normalizeProbeWebModel(out.web_model);
    if (cleaned) out.web_model = cleaned;
  }
  return out;
}

function ownership(label) {
  const s = String(label || "");
  const i = s.indexOf(":");
  return i >= 0 ? s.slice(i + 1) : "down";
}

function checkById(result, id) {
  if (!result || !Array.isArray(result.checks)) return null;
  return result.checks.find((c) => c && c.id === id) || null;
}

function shortError(text, limit = 180) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > limit ? s.slice(0, limit) + "…" : s;
}

/** Build a redactor from the current secret without ever serializing it. */
export function loadRedactionSecrets(config) {
  const out = [];
  try {
    const file = config && config.keyFile;
    if (file) {
      const key = fs.readFileSync(file, "utf8").trim();
      if (key.length >= 16) out.push(key);
    }
  } catch {}
  return out;
}

export function redactHealthText(text, secrets = []) {
  let s = String(text == null ? "" : text);
  for (const secret of secrets) {
    if (secret && secret.length >= 12) s = s.split(secret).join("<redacted-key>");
  }
  s = s.replace(/\/mcp\/[A-Za-z0-9_-]{16,}/g, "/mcp/<redacted-key>");
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]{8,}/gi, "$1<redacted>");
  s = s.replace(/("(?:secret|token|password|authorization|key)"\s*:\s*")[^"]+(")/gi, "$1<redacted>$2");
  return s;
}

export function redactHealthValue(value, secrets = []) {
  if (typeof value === "string") return redactHealthText(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactHealthValue(v, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactHealthValue(v, secrets);
    return out;
  }
  return value;
}

/** Bounded localhost JSON GET. Only the fixed loopback host is used. */
export function fetchLocalJson(port, pathname, timeoutMs = 800, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const req = http.get({ host: "127.0.0.1", port, path: pathname, agent: false, headers: { accept: "application/json", connection: "close" } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); finish(reject, new Error("HTTP " + res.statusCode + " on localhost:" + port + pathname)); return; }
      let total = 0; const chunks = [];
      res.on("data", (chunk) => { total += chunk.length; if (total > maxBytes) { req.destroy(new Error("response too large")); return; } chunks.push(chunk); });
      res.on("end", () => { if (settled) return; try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { finish(reject, new Error("invalid JSON from localhost:" + port + pathname)); } });
      res.on("error", (err) => finish(reject, err));
    });
    req.setTimeout(Math.max(20, timeoutMs), () => req.destroy(new Error("request timed out")));
    req.on("error", (err) => finish(reject, err));
  });
}

function probeResult(fn, timeoutMs, label) {
  return new Promise((resolve) => {
    let settled = false; let timer = null;
    const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    timer = setTimeout(() => finish({ ok: false, error: label + " timed out" }), Math.max(10, timeoutMs));
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve().then(fn).then((value) => finish({ ok: true, value }), (err) => finish({ ok: false, error: shortError(err && err.message ? err.message : err) }));
  });
}

function readTail(file, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(Math.max(0, size - start));
    if (buf.length) fs.readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString("utf8"), truncated: start > 0 };
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { error: shortError(err && err.message ? err.message : err) };
  } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}

/** Read only the bounded tail of the audit log; no session or credential files are touched. */
export function summarizeApprovalAudit(logDir, nowMs = Date.now(), windowMs = AUDIT_WINDOW_MS) {
  const file = logDir ? path.join(logDir, "approval-audit.jsonl") : "";
  let clicks = 0; let mostRecentAt = null; let readable = true; let error = ""; let filesRead = 0;
  if (!file) return { clicks24h: 0, mostRecentAt: null, readable: false, error: "日志目录未知", filesRead: 0, windowMs };
  for (const candidate of [file, file + ".1"]) {
    const tail = readTail(candidate, AUDIT_TAIL_BYTES);
    if (!tail) continue;
    if (tail.error) { readable = false; error = tail.error; continue; }
    filesRead++;
    for (const line of tail.text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const t = Date.parse(entry && (entry.t || entry.timestamp || entry.at));
        if (!Number.isFinite(t)) continue;
        if (t >= nowMs - windowMs && t <= nowMs + 5 * 60 * 1000) {
          clicks++;
          if (mostRecentAt === null || t > Date.parse(mostRecentAt)) mostRecentAt = isoAt(t);
        }
      } catch {}
    }
  }
  return { clicks24h: clicks, mostRecentAt, readable, error, filesRead, windowMs };
}

function activeDownloadRows(list) {
  return (Array.isArray(list) ? list : []).filter((d) => d && (d.phase === "starting" || d.phase === "downloading")).map((d) => ({
    asset: String(d.asset || ""), phase: d.phase, percent: Number.isFinite(d.percent) ? d.percent : null,
    bytes: Number.isFinite(d.bytes) ? d.bytes : null, totalBytes: Number.isFinite(d.totalBytes) ? d.totalBytes : null,
    bytesPerSec: Number.isFinite(d.bytesPerSec) ? d.bytesPerSec : null, etaSec: Number.isFinite(d.etaSec) ? d.etaSec : null, attempt: d.attempt || null,
  }));
}

export function buildSetupHealth(inspect, downloads, now, probeError = "") {
  const stage = inspect && typeof inspect.stage === "string" ? inspect.stage : "unknown";
  const active = activeDownloadRows(downloads);
  const approvalRaw = String((inspect && inspect.approvalUrl) || "");
  const approvalUrl = /^https:\/\/login\.tailscale\.com\//i.test(approvalRaw) ? approvalRaw : "";
  const metrics = { stage, provider: (inspect && inspect.provider) || "", providerSource: (inspect && inspect.providerSource) || "", approvalUrl, workspaceExists: Boolean(inspect && inspect.workspaceExists), cloudflareAuthorized: Boolean(inspect && inspect.cloudflareAuthorized), cloudflaredConfigMatches: Boolean(inspect && inspect.cloudflaredConfigMatches), missingCount: inspect && Array.isArray(inspect.missing) ? inspect.missing.length : null, activeDownloads: active };
  if (active.length > 0) return healthItem("setup_stage", "degraded", "正在准备运行资产：" + active.map((d) => d.asset + (d.percent != null ? " " + d.percent.toFixed(0) + "%" : "")).join("、"), { now, hint: "下载会在后台继续；本页只读展示进度，就绪后再观察各组件。", metrics });
  const hints = { assets: "在 GemLatch 工具运行 gemlatch_setup action=auto，下载并校验运行资产。", set_workspace: "先在下方填写已存在的授权工作区目录；保存后按需应用。", set_hostname: "在「核心接入」填写公网域名并保存；选择 Cloudflare 时必填。", cloudflare_login: "需要在本机完成 cloudflared tunnel login 授权；本页不显示或代替登录凭据。", cloudflare_provision: "完成 Cloudflare 隧道创建/配置；可在 GemLatch 引导中运行 gemlatch_setup action=auto。", tailscale_missing: "未找到官方 Tailscale 客户端。请安装并登录 Tailscale，启用 MagicDNS 与 HTTPS；本页不会自动安装或登录。", tailscale_daemon_down: "Tailscale 后台服务未运行。请打开官方 Tailscale 客户端并确认已登录，再重启托管栈。", tailscale_login: "Tailscale 尚未登录。请在官方客户端完成 SSO 登录，本页不会代替你登录。", tailscale_funnel_approval: "Tailscale Funnel 等待网页审批。请打开 metrics.approvalUrl（只允许 login.tailscale.com）的官方链接完成批准，然后重启托管栈。", tailscale_elevation_required: "Windows 上配置 Funnel 需要管理员控制台。请在管理员权限下运行 Tailscale Funnel 命令，本页不会提权。", tailscale_conflict: "所选 Tailscale 端口已有不同的 Serve/Funnel 映射。请换一个允许的端口或由你手动处理冲突；插件不会覆盖他人的映射。" };
  if (stage === "ready") return healthItem("setup_stage", "ok", "初始配置与运行资产已就绪", { now, metrics });
  if (hints[stage]) return healthItem("setup_stage", "fail", "初始配置尚未完成：当前阶段 " + stage, { now, hint: hints[stage], metrics });
  return healthItem("setup_stage", "unknown", "无法读取初始配置状态", { now, hint: probeError ? "读取失败：" + shortError(probeError) : "检查 GemLatch 数据目录是否存在且当前用户可读。", metrics });
}

export function buildGatewayHealth(status, probe, config, now, deepCheck) {
  const owned = ownership(status);
  const gw = probe && probe.ok ? probe.value : null;
  const baseMetrics = { ownership: owned, port: config.gatewayPort };
  if (gw) Object.assign(baseMetrics, { version: gw.version || "", tools: Number.isFinite(gw.tools) ? gw.tools : null, delegate: gw.delegate === true, shellExec: gw.shell_exec === true, activeTaskId: gw.active_task_id || null });
  if (deepCheck) baseMetrics.deepCheck = deepCheck.status;
  const hintStart = "在 GemLatch 工具运行 gemlatch_stack action=start；本页的健康检测不会自动启动服务。";
  if (owned === "external") return healthItem("gateway", "degraded", gw ? "端口被不受本插件托管的外部网关占用（v" + gw.version + "）" : "检测到外部网关进程，未能读取健康信息", { now, hint: "外部进程不受本插件看门狗管理；如需纳入托管，请先停止外部网关再重启托管栈。", metrics: baseMetrics });
  if (!gw) {
    if (owned === "owned") return healthItem("gateway", "fail", "托管标记存在，但 /health 探测失败", { now, hint: probe && probe.error ? "探测错误：" + shortError(probe.error) + "。可尝试重启托管栈。" : "可尝试重启托管栈。", metrics: baseMetrics });
    if (config.autoStart === false) return healthItem("gateway", "idle", "网关当前未运行（autoStart 已关闭）", { now, hint: hintStart, metrics: baseMetrics });
    return healthItem("gateway", "fail", "网关未运行或 /health 不可达", { now, hint: probe && probe.error ? "端口 " + config.gatewayPort + "：" + shortError(probe.error) + "。运行 gemlatch_stack action=start 后重试。" : hintStart, metrics: baseMetrics });
  }
  if (gw.status !== "ok") return healthItem("gateway", "fail", "网关返回非 ok 状态", { now, hint: "检查运行日志并重启托管栈。", metrics: baseMetrics });
  if (gw.delegate !== true) return healthItem("gateway", "fail", "网关在线，但 delegate 模式未启用", { now, hint: "重启托管栈，让 gemlatch.exe 以 --enable-delegate 启动。", metrics: baseMetrics });
  let statusValue = "ok"; let hint = ""; let suffix = "";
  if (owned !== "owned") { statusValue = "degraded"; suffix = "（所有权未确认）"; hint = "网关健康，但托管所有权未知；如非本插件启动，重启托管栈确认。"; }
  if (PINNED.gemlatchVersion && gw.version && "v" + gw.version !== PINNED.gemlatchVersion) { statusValue = "degraded"; hint = "网关版本 v" + gw.version + " 与插件锁定版本 " + PINNED.gemlatchVersion + " 不一致；升级插件或托管二进制后重启托管栈。"; }
  if (deepCheck && deepCheck.status === "FAIL" && statusValue === "ok") { statusValue = "degraded"; hint = "快速 /health 正常，但深度检查报异常：" + shortError(deepCheck.detail || "请展开指标或运行 gemlatch_doctor 查看。"); }
  return healthItem("gateway", statusValue, "v" + gw.version + " · " + gw.tools + " 个工具 · delegate 已启用" + suffix, { now, hint, metrics: baseMetrics });
}

export function buildProxyHealth(status, probe, now, deepChecks) {
  const owned = ownership(status);
  const st = probe && probe.ok ? probe.value : null;
  const metrics = { ownership: owned, preserveAnnotations: Boolean(st && st.preserveAnnotations), requestsTotal: st && Number.isFinite(st.requestsTotal) ? st.requestsTotal : null, toolCallsTotal: st && Number.isFinite(st.toolCallsTotal) ? st.toolCallsTotal : null, activeSseStreams: st && Number.isFinite(st.activeSseStreams) ? st.activeSseStreams : null, lastToolName: st && st.lastToolName ? st.lastToolName : null, errors: st && st.lastError ? st.lastError : "" };
  for (const c of deepChecks || []) if (c) metrics["deep_" + c.id] = c.status;
  if (owned === "external") return healthItem("proxy", "degraded", st ? "外部代理在端口 " + st.port + " 响应，未由本插件托管" : "检测到外部代理进程，但统计接口不可用", { now, hint: "外部进程不受托管和看门狗管理；如需完整健康统计，请改由本插件托管。", metrics });
  if (!st) {
    if (owned === "owned") return healthItem("proxy", "fail", "代理所有权标记存在，但 /_proxy/stats 不可达", { now, hint: probe && probe.error ? "探测错误：" + shortError(probe.error) + "。尝试重启托管栈。" : "尝试重启托管栈。", metrics });
    return healthItem("proxy", "fail", "本机代理未运行或 /_proxy/stats 不可达", { now, hint: probe && probe.error ? "探测错误：" + shortError(probe.error) + "。运行 gemlatch_stack action=start，或检查端口是否被其他程序占用。" : "运行 gemlatch_stack action=start。", metrics });
  }
  Object.assign(metrics, { port: st.port || null, targetPort: st.targetPort || null, toolsListRewrites: st.toolsListRewrites || 0, lastToolsCount: st.lastToolsCount == null ? null : st.lastToolsCount, lastAnnotatedCount: st.lastAnnotatedCount == null ? null : st.lastAnnotatedCount, mismatchKeys: st.mismatchKeys || 0 });
  if (st.preserveAnnotations !== true) return healthItem("proxy", "fail", "代理在线，但工具注解（readOnlyHint 等）未被保留", { now, hint: "重启托管栈并确认运行的是 dsh-gemlatch 的代理；旧版或外部代理可能剥离注解。", metrics });
  if (owned !== "owned") return healthItem("proxy", "degraded", "代理保留工具注解，但所有权未确认", { now, hint: "如果不是本插件启动的，请停止外部代理再重启托管栈。", metrics });
  const failedDeep = (deepChecks || []).find((c) => c && (c.id === "4_proxy_security" || c.id === "5_proxy_annotations") && c.status !== "PASS");
  if (failedDeep) return healthItem("proxy", "degraded", "代理在运行，但深度安全/注解检查未通过（" + failedDeep.id + " " + failedDeep.status + "）", { now, hint: "运行 gemlatch_doctor 查看详情；可使用 gemlatch_stack action=restart 重建本机代理。", metrics });
  if (st.lastError) return healthItem("proxy", "degraded", "代理在运行，但最近记录到代理错误", { now, hint: "检查代理日志；如仅是单次上游错误可观察是否持续。", metrics });
  return healthItem("proxy", "ok", "保留工具注解 · 已处理 " + (metrics.requestsTotal == null ? "?" : metrics.requestsTotal) + " 个请求 · " + (metrics.toolCallsTotal == null ? "?" : metrics.toolCallsTotal) + " 次工具调用", { now, metrics });
}

export function buildTunnelHealth(status, config, now, deepCheck, publicCheck) {
  const provider = config.enableTunnel !== true ? "none" : (config.effectiveTunnelProvider || status.tunnelProvider || (config.hostname || config.tunnelId ? "cloudflare" : "tailscale"));
  const ownershipLabel = status.tunnelOwnership || ownership(status.tunnel);
  const host = provider === "tailscale" ? String(status.tailscaleDnsName || config.tailscaleHostname || "") : String(config.hostname || "");
  const port = provider === "tailscale" ? Number(config.tailscalePort || 443) : 443;
  const publicHost = host ? host + (port !== 443 ? ":" + port : "") : "";
  const providerSource = status.providerSource || config.providerSource || "";
  const tailscalePort = Number(config.tailscalePort || status.tailscalePort || 443);
  const funnelActive = status.tailscaleFunnelActive === true;
  const backendState = status.tailscaleBackendState || "";
  const metrics = { enabled: config.enableTunnel === true, provider, providerSource, ownership: ownershipLabel, publicHost, publicProbe: publicCheck ? publicCheck.status : "not_run", deepCheck: deepCheck ? deepCheck.status : "not_run", reconnects: Number.isFinite(status.tunnelReconnects) ? status.tunnelReconnects : 0, tailscalePort, funnelActive, backendState, requestedProtocol: config.tunnelProtocol || "auto", effectiveProtocol: status.tunnelProtocolEffective || "", reconnectBackoffMs: Number.isFinite(status.tunnelReconnectBackoffMs) ? status.tunnelReconnectBackoffMs : 0, nextRetryAt: status.tunnelNextRetryAt || null, warning: provider === "cloudflare" ? (status.tunnelWarning || "") : "" };
  if (provider === "cloudflare") { metrics.hostname = config.hostname || ""; }
  if (config.enableTunnel !== true) return healthItem("tunnel", "idle", "隧道已禁用（仅本机代理）", { now, hint: "Gemini 网页端将无法经公网访问；如需远程使用，在「隧道、端口与下载」启用并应用。", metrics });
  if (provider === "tailscale") {
    const fresh = publicCheck && (publicCheck.status === "PASS" || publicCheck.status === "FAIL");
    const finishTailscale = (st, summary, hint = "", suffix = "") => {
      if (publicCheck && publicCheck.status === "FAIL") { st = "degraded"; hint = "本地 Tailscale Funnel 在线，但公网探活失败：" + shortError(publicCheck.detail || "请检查 MagicDNS、HTTPS 证书、Funnel 审批或本机代理设置。"); suffix = "（公网探活未通过）"; }
      if (fresh && publicCheck.status === "PASS") { if (st === "ok") suffix = " · 公网探活通过"; }
      if (!fresh) suffix += " · 尚未公网探活";
      if (deepCheck && deepCheck.status === "FAIL" && st === "ok") { st = "degraded"; hint = "快速状态显示在线，但深度检查未通过：" + shortError(deepCheck.detail || "请查看 doctor 的 6_tunnel_process。"); }
      return healthItem("tunnel", st, summary + suffix, { now, hint, metrics });
    };
    if (ownershipLabel === "external" || status.tunnel === "tunnel:external") return healthItem("tunnel", "degraded", "检测到外部 Tailscale Funnel/Serve 映射，未由本插件创建", { now, hint: "外部映射不会被停栈撤销或计入插件重连；如需由插件托管，请先在 Tailscale 中改为符合端口与目标的映射，或由管理员移除冲突配置后重启托管栈。", metrics });
    if (ownershipLabel === "owned" && funnelActive) {
      return finishTailscale("ok", "Tailscale 在线 · Funnel HTTPS " + tailscalePort + " · 重连 " + metrics.reconnects + " 次", "", "");
    }
    if (metrics.reconnectBackoffMs > 0 || metrics.nextRetryAt) return healthItem("tunnel", "degraded", "Tailscale Funnel 中断，正按退避计划等待自动重连", { now, hint: "退避 " + metrics.reconnectBackoffMs + " ms；恢复后自动重试，不消耗本地崩溃重启配额。", metrics });
    if (config.autoStart === false) return healthItem("tunnel", "idle", "Tailscale Funnel 已启用但自动启动关闭，当前未运行", { now, hint: "在 GemLatch 工具运行 gemlatch_stack action=start，或启用 autoStart。", metrics });
    const state = status.tailscaleState || "unknown";
    const hintState = state.startsWith("tailscale_") ? state : "tailscale_" + state;
    const stateHints = { tailscale_missing: "未找到官方 Tailscale 客户端。请安装并登录（启用 MagicDNS 与 HTTPS），随后重启托管栈；本页不会自动安装。", tailscale_daemon_down: "Tailscale 后台服务未运行。请打开官方客户端并确认状态为 Running。", tailscale_login: "Tailscale 尚未登录。请在官方客户端完成 SSO 登录后重启托管栈。", tailscale_funnel_approval: "Tailscale Funnel 等待你完成网页审批。请仅打开官方 login.tailscale.com 链接，管理员批准后重启托管栈。", tailscale_elevation_required: "Windows 上配置 Funnel 需要管理员控制台；本页不会自动提权。", tailscale_conflict: "所选端口已有不同的 Tailscale Serve/Funnel 映射；插件不会覆盖它，请改选端口或手动处理冲突。" };
    const label = state === "ready" ? "插件尚未接管当前映射" : state;
    return healthItem("tunnel", "fail", "Tailscale Funnel 未就绪：" + label, { now, hint: stateHints[hintState] || "检查 Tailscale 登录、MagicDNS/HTTPS、Funnel 审批和管理员权限；然后重启托管栈并查看 gemlatch_doctor。", metrics });
  }
  if (status.tunnel === "tunnel:external") return healthItem("tunnel", "degraded", "检测到外部 cloudflared 进程，未由本插件托管", { now, hint: "外部隧道不受托管与重连计数管理；如需完整状态，请停止外部进程后重启托管栈。", metrics });
  const waiting = metrics.reconnectBackoffMs > 0 || Boolean(metrics.nextRetryAt);
  const publicFresh = publicCheck && (publicCheck.status === "PASS" || publicCheck.status === "FAIL");
  if (status.tunnel === "tunnel:owned" || status.tunnel === "tunnel:external") {
    let st = "ok"; let hint = ""; let suffix = "";
    if (metrics.warning) { st = "degraded"; hint = "隧道存在告警：" + shortError(metrics.warning) + "。可检查 cloudflared 日志或重启托管栈。"; suffix = "（有告警）"; }
    if (publicFresh && publicCheck.status === "FAIL") { st = "degraded"; hint = "本地隧道进程在线，但公网探活失败：" + shortError(publicCheck.detail || "请检查域名、DNS、Cloudflare 授权或本机代理设置。"); suffix = "（公网探活未通过）"; }
    if (publicFresh && publicCheck.status === "PASS" && st === "ok") suffix = " · 公网探活通过";
    if (!publicFresh) suffix += " · 尚未公网探活";
    return healthItem("tunnel", st, "在线 · 生效协议 " + (status.tunnelProtocolEffective || config.tunnelProtocol || "auto") + " · 重连 " + metrics.reconnects + " 次" + suffix, { now, hint, metrics });
  }
  if (waiting) return healthItem("tunnel", "degraded", "隧道连接中断，正按退避计划等待自动重连", { now, hint: "退避 " + metrics.reconnectBackoffMs + " ms；网络恢复后自动重连，不消耗本地崩溃重启配额，无需手动修改配置。", metrics });
  if (config.autoStart === false) return healthItem("tunnel", "idle", "隧道已启用但自动启动关闭，当前未运行", { now, hint: "在 GemLatch 工具运行 gemlatch_stack action=start，或启用 autoStart。", metrics });
  const hint = !config.hostname ? "尚未填写公网域名；先在「核心接入」配置 hostname。" : "运行 gemlatch_stack action=start；如持续失败，在 GemLatch 工具查看 gemlatch_doctor 的 6_tunnel_process 提示。";
  return healthItem("tunnel", "fail", "未发现由本插件托管的在线 cloudflared 隧道", { now, hint, metrics });
}

export function buildBrowserHealth(probe, config, now, tabsInfo = null) {
  const cdp = probe && probe.ok ? probe.value : null;
  const metrics = { cdpPort: config.cdpPort, configuredMode: config.browserMode, autoLaunch: config.enableBrowserAutoLaunch !== false, browser: cdp && cdp.browser ? cdp.browser : "" };
  const tabs = Array.isArray(tabsInfo) ? countGeminiTabs(tabsInfo) : null;
  if (tabs) { metrics.openTabs = tabs.page; metrics.openGeminiTabs = tabs.gemini; }
  const lastSweep = getTabHygieneState();
  if (lastSweep) { metrics.lastSweepAt = lastSweep.checkedAt || null; metrics.lastSweepClosed = lastSweep.closed; metrics.lastSweepReason = lastSweep.skippedReason || "ok"; }
  const tabSuffix = tabs && tabs.gemini > 0 ? " · " + tabs.gemini + " 个 Gemini 标签" : "";
  if (cdp && tabs && tabs.gemini >= 15) return healthItem("browser_cdp", "degraded", "CDP 可连接 · 配置模式 " + config.browserMode + tabSuffix, { now, hint: "专用浏览器累积了 " + tabs.gemini + " 个 Gemini 标签，可能占用较高内存。派单结束后会自动清扫闲置标签；若持续增长，请检查是否有长程任务或异步任务仍在运行。", metrics });
  if (cdp) return healthItem("browser_cdp", "ok", "CDP 可连接 · 配置模式 " + config.browserMode + " · 端口 " + config.cdpPort + tabSuffix, { now, hint: "这里只确认调试端口可用；页面登录与输入就绪由 Gemini 网页端深度探针判断。闲置 Gemini 标签会在派单结束后自动回收。", metrics });
  if (config.enableBrowserAutoLaunch === false) return healthItem("browser_cdp", "idle", "专用浏览器 CDP 不可达，且自动拉起已关闭", { now, hint: "请手动启动带 --remote-debugging-port=" + config.cdpPort + " 的专用浏览器。", metrics });
  return healthItem("browser_cdp", "fail", "专用浏览器 CDP 不可达（端口 " + config.cdpPort + "）", { now, hint: probe && probe.error ? "探测错误：" + shortError(probe.error) + "。检查 browserExe/browserMode；可重启托管栈或重新打开专用浏览器，健康页不会替你启动或关闭浏览器。" : "检查 browserMode/browserExe；可重启托管栈或重新打开专用浏览器，健康页不会自动启动浏览器。", metrics });
}

export function buildGeminiHealth(config, cdpOnline, deep, deepStale, now, doctorError = "") {
  const metricsBase = { configuredUiMode: config.uiMode, configuredWebModel: config.webModel };
  if (!deep && !deepStale) return healthItem("gemini_web", "unknown", "尚未完成 Gemini 网页端登录与输入就绪探测", { now, hint: doctorError ? "上一次深度探测失败：" + shortError(doctorError) + "。点击「刷新状态」重试。" : "点击「刷新状态」执行只读深度探活（约数秒）；快速轮询不会假装网页端正常。", metrics: metricsBase });
  if (deepStale) return healthItem("gemini_web", "unknown", "Gemini 网页端深度探活结果已过期", { now, stale: true, hint: "点击「刷新状态」重新探测登录、输入区与页面模式。", metrics: metricsBase });
  const ck = checkById(deep, "8_cdp_gemini");
  if (!ck) return healthItem("gemini_web", "unknown", "深度探测没有返回 Gemini 网页端结果", { now, hint: "点击「刷新状态」重试。", metrics: metricsBase });
  const kv = parseHealthDetail(ck.detail);
  const statusText = String(ck.status || "");
  if (statusText === "SKIP") return healthItem("gemini_web", "unknown", "深度探测跳过了 Gemini 网页端检查", { now, hint: ck.hint ? shortError(ck.hint) : "请先确认专用浏览器 CDP 可达，再点击「刷新状态」。", metrics: metricsBase });
  const loggedIn = kv.logged_in === "true"; const inputReady = kv.input_ready === "true";
  const uiNotExposed = kv.ui_mode === GEMINI_UI_MODE_NOT_EXPOSED;
  const actualUi = kv.ui_mode && kv.ui_mode !== "unknown" && !uiNotExposed ? kv.ui_mode : "";
  const actualModel = kv.web_model && kv.web_model !== "unknown" ? normalizeProbeWebModel(kv.web_model) : "";
  const pageLang = kv.page_lang || "";
  const metrics = { ...metricsBase, loggedIn, inputReady, pageUiMode: uiNotExposed ? GEMINI_UI_MODE_NOT_EXPOSED : actualUi || "unknown", uiModeApplicable: !uiNotExposed, pageWebModel: actualModel || "unknown", ...(pageLang ? { pageLang } : {}), deepStatus: statusText };
  if (statusText !== "PASS") {
    if (!cdpOnline) return healthItem("gemini_web", "unknown", "CDP 不可达，无法判断 Gemini 网页端状态", { now, hint: ck.hint ? shortError(ck.hint) : "先修复专用浏览器 CDP，再刷新深度探活。", metrics });
    if (loggedIn && inputReady) {
      return healthItem("gemini_web", "degraded", "已登录且输入区就绪，但 Gemini 探针未通过（" + statusText + "）：页面模式或模型尚未确认", { now, hint: ck.hint ? shortError(ck.hint) : "查看深度探活提示，确认页面已完成加载且模式、模型与配置一致。", metrics });
    }
    return healthItem("gemini_web", "degraded", "Gemini 页面可能未登录或输入区未就绪" + (loggedIn ? "" : "（logged_in=false）") + (inputReady ? "" : "（input_ready=false）"), { now, hint: ck.hint ? shortError(ck.hint) : "请确认专用浏览器已登录 Gemini、聊天输入区可用，并检查页面模式；本页不会自动登录或编辑草稿。", metrics });
  }
  if (!loggedIn || !inputReady) return healthItem("gemini_web", "degraded", "Gemini 探针未同时确认登录与输入就绪", { now, hint: "打开专用浏览器确认登录态与聊天输入区（健康页不会自动操作）。", metrics });
  const mismatches = [];
  if (actualUi && actualUi !== config.uiMode) mismatches.push("uiMode 配置 " + config.uiMode + " / 页面 " + actualUi);
  if (actualModel && actualModel !== config.webModel) mismatches.push("webModel 配置 " + config.webModel + " / 页面 " + actualModel);
  const unknownUi = !actualUi && !uiNotExposed; const unknownModel = !actualModel;
  if (mismatches.length || unknownUi || unknownModel) {
    const reasons = mismatches.slice();
    if (unknownUi) reasons.push("ui_mode 未识别");
    if (unknownModel) reasons.push("模型未识别");
    const hints = [];
    if (mismatches.length) hints.push("把「核心接入」里的 uiMode / webModel 改成页面实际值后保存，或在 Gemini 页面切回配置的模式；不一致时派单会被门禁拒绝。");
    if (unknownUi) {
      if (pageLang && !/^en(?:[-_]|$)/i.test(pageLang)) hints.push("页面语言为 " + pageLang + " 时可能无法识别 UI 模式并触发 exit 13 (gate_mismatch)；请在专用浏览器把 Google 界面语言切为 English (US) 后刷新。");
      else hints.push("探针已确认登录和输入区，但未识别到页面 UI 模式，无法确认与配置 uiMode 一致。请查看专用浏览器页面是否已完成加载，再点击「刷新状态」重试。");
    }
    if (unknownModel) hints.push("未识别到页面模型，无法确认与配置 webModel 一致。请在专用浏览器确认模型选择，再点击「刷新状态」重试。");
    const prefix = mismatches.length ? "已登录且输入就绪，但页面模式与配置不一致：" : "已登录且输入就绪，但仍无法确认页面与配置一致：";
    return healthItem("gemini_web", "degraded", prefix + reasons.join("；"), { now, hint: hints.join(" "), metrics });
  }
  if (uiNotExposed) {
    return healthItem("gemini_web", "ok", "已登录 · 输入区就绪 · 模型 " + actualModel + "（旧版 Chat/Task 开关不存在，uiMode 不适用）", { now, metrics, hint: "当前 Gemini 把模式与模型合并为统一选择器；探针已确认模型 " + actualModel + " 与配置一致。旧版 Chat/Task 开关不存在时 uiMode 不参与校验；若页面重新出现该开关，仍会校验模式是否一致。" });
  }
  return healthItem("gemini_web", "ok", "已登录 · 输入区就绪 · " + actualUi + " / " + actualModel, { now, metrics });
}

export function buildKeyHealth(status, probe, now) {
  const metricsBase = { mismatches: null };
  if (ownership(status) !== "owned" || !probe || !probe.ok) return healthItem("key_consistency", "unknown", "代理统计不可用，无法判断密钥是否一致", { now, hint: "先让本机代理健康运行；密钥错配候选只来自本机代理的脱敏统计。", metrics: metricsBase });
  const list = Array.isArray(probe.value.recentMismatchKeys) ? probe.value.recentMismatchKeys : [];
  if (list.length === 0) return healthItem("key_consistency", "ok", "未发现不一致的 MCP key 访问", { now, metrics: { mismatches: 0 } });
  const safe = list.slice(0, 5).map((c) => ({ keyPrefix: String(c.keyPrefix || c.prefix || "").slice(0, 8), keyLen: Number(c.keyLen || c.len || 0) || null, keySha256: String(c.keySha256 || c.sha256 || "").slice(0, 12), count: Number(c.count) || null, lastSeen: c.lastSeen || null }));
  return healthItem("key_consistency", "fail", "发现 " + list.length + " 个不一致的密钥访问候选（前缀 " + (safe[0].keyPrefix || "?") + "…）", { now, hint: "若确认是 Gemini App 仍存旧 key：在 GemLatch 工具执行 gemlatch_setup action=adopt_key（keyPrefix 填该前缀），或用 status 返回的新 endpoint 重新保存到 Dev Mode App。本页不会显示或替换完整密钥。", metrics: { mismatches: list.length, candidates: safe } });
}

export function buildApprovalWatchdogHealth(config, status, deepFresh, audit, now) {
  const auto = config.autoApproveCards === true;
  const maxRestarts = Number.isFinite(config.watchdogMaxRestarts) ? config.watchdogMaxRestarts : 5;
  const localRestarts = Number.isFinite(status.localCrashRestarts) ? status.localCrashRestarts : 0;
  const tunnelReconnects = Number.isFinite(status.tunnelReconnects) ? status.tunnelReconnects : 0;
  const metrics = { autoApproveEnabled: auto, autoApproveMode: config.autoApproveMode || "always", approvalPosture: auto ? "restricted_auto" : "manual_only", auditClicks24h: audit.clicks24h, auditMostRecentAt: audit.mostRecentAt, auditReadable: audit.readable !== false, watchdogEnabled: config.watchdogEnabled !== false, watchdogActive: Boolean(status.watchdogActive), watchdogIntervalMs: config.watchdogIntervalMs, localCrashRestarts: localRestarts, watchdogMaxRestarts: maxRestarts, tunnelReconnects, tunnelReconnectBackoffMs: status.tunnelReconnectBackoffMs || 0, tunnelNextRetryAt: status.tunnelNextRetryAt || null, lastError: status.lastError || "" };
  const ck = deepFresh ? checkById(deepFresh, "9_no_rogue_approver") : null;
  if (ck) metrics.externalApproverCheck = ck.status;
  const policy = "自动点卡" + (auto ? "开启（" + (config.autoApproveMode || "always") + "），近 24h 自动点击 " + audit.clicks24h + " 次；仅在派单期间对已知工具点 Allow/Always allow，shell_exec 永不自动点" : "关闭（安全默认，仅手动处理授权卡）");
  const watchdog = config.watchdogEnabled === false ? "看门狗已关闭" : status.watchdogActive ? "看门狗运行中；本地崩溃重启 " + localRestarts + "/" + maxRestarts + "，隧道自动重连 " + tunnelReconnects + " 次（独立配额）" : "看门狗未在运行；本地崩溃重启 " + localRestarts + "/" + maxRestarts + "，隧道自动重连 " + tunnelReconnects + " 次";
  let st = "ok"; let hint = "";
  if (config.watchdogEnabled === false) { st = "idle"; hint = auto ? "自动点卡姿态独立于看门狗；看门狗已关闭，本地进程异常时不会自动重启。" : "看门狗与自动点卡都未启用；如需本地进程自愈，打开「启用看门狗自动重启」。"; }
  else if (!status.watchdogActive) { st = "degraded"; hint = "托管栈可能尚未启动；运行 gemlatch_stack action=start 后确认看门狗运行中。"; }
  else if (maxRestarts <= 0 || localRestarts >= maxRestarts) { st = "degraded"; hint = "本地进程崩溃重启次数已达到配额 " + maxRestarts + " 次；检查 lastError/日志并重启托管栈以重建看门狗。"; }
  else if (localRestarts > 0) { st = "degraded"; hint = "看门狗曾自动重启本地进程 " + localRestarts + " 次；查看指标中的 lastError 与日志。"; }
  else if (metrics.tunnelReconnectBackoffMs > 0 || metrics.tunnelNextRetryAt) { st = "degraded"; hint = "隧道正在退避重连；这是独立计数，不消耗本地崩溃配额。"; }
  if (ck && ck.status === "WARN") { st = "degraded"; hint = "检测到外部自动审批进程（" + shortError(ck.detail || "approve-agent") + "）；如需受控审批请停掉它，并复核 approval-audit.jsonl。"; }
  if (audit.readable === false) { if (st === "ok") st = "degraded"; hint = hint || "无法读取审批审计尾部：" + shortError(audit.error || "权限不足") + "；请检查日志目录。"; }
  if (status.lastError && st === "ok") { st = "degraded"; hint = "托管栈最近记录到错误：" + shortError(status.lastError); }
  return healthItem("approval_watchdog", st, policy + "。" + watchdog, { now, hint, metrics });
}

/**
 * Read-only, layered health aggregator. Fast probes never start/stop/restart services or click cards.
 * Deep/public reuse the existing read-only doctor in a TTL cache with single-flight and bounded budgets.
 */
export function createHealthAggregator(options = {}) {
  const clock = typeof options.clock === "function" ? options.clock : Date.now;
  const getConfig = typeof options.getConfig === "function" ? options.getConfig : () => options.config || {};
  const supervisor = options.supervisor || null;
  const getDownloads = typeof options.getDownloads === "function" ? options.getDownloads : getDownloadStatus;
  const inspect = typeof options.inspect === "function" ? options.inspect : inspectSetup;
  const doctor = typeof options.runDoctor === "function" ? options.runDoctor : runDoctor;
  const getCdp = typeof options.getCdp === "function" ? options.getCdp : getCdpVersion;
  const listTargets = typeof options.listTargets === "function" ? options.listTargets : listCdpTargets;
  const fetchJson = typeof options.fetchJson === "function" ? options.fetchJson : fetchLocalJson;
  const fastTimeoutExplicit = Number(options.fastTimeoutMs) > 0;
  const fastTimeoutMs = fastTimeoutExplicit ? Number(options.fastTimeoutMs) : 800;
  // inspectSetup() may spawn tailscale.exe (2 CLI calls on a cold cache); 800ms is
  // too tight on Windows under AV/load, while explicit test overrides stay respected.
  const setupProbeTimeoutMs = fastTimeoutExplicit ? fastTimeoutMs : 2500;
  const deepTimeoutMs = Number(options.deepTimeoutMs) > 0 ? Number(options.deepTimeoutMs) : 18000;
  const publicTimeoutMs = Number(options.publicTimeoutMs) > 0 ? Number(options.publicTimeoutMs) : 20000;
  const deepTtlMs = Number(options.deepTtlMs) >= 0 ? Number(options.deepTtlMs) : 60000;
  const publicTtlMs = Number(options.publicTtlMs) > 0 ? Number(options.publicTtlMs) : 300000;
  const publicCooldownMs = Number(options.publicCooldownMs) >= 0 ? Number(options.publicCooldownMs) : 5000;
  const state = { epoch: 0, deep: { checkedAt: 0, result: null, error: "" }, public: { checkedAt: 0, result: null, error: "", attemptedAt: 0 }, inflight: new Map() };

  function fresh(entry, ttl, now) { return Boolean(entry && entry.result && entry.checkedAt > 0 && now - entry.checkedAt <= ttl); }

  async function ensureDoctor(mode, now) {
    const isPublic = mode === "public";
    if (!isPublic && fresh(state.deep, deepTtlMs, now)) return;
    if (isPublic) {
      // Public is an explicit user probe: only the short 5s cooldown suppresses a repeat.
      if (now - state.public.attemptedAt < publicCooldownMs && state.public.attemptedAt > 0) return;
    }
    const key = isPublic ? "public" : "deep";
    if (state.inflight.has(key)) { await state.inflight.get(key); return; }
    const epoch = state.epoch;
    const promise = (async () => {
      if (isPublic) state.public.attemptedAt = now;
      const timeoutMs = isPublic ? publicTimeoutMs : deepTimeoutMs;
      const result = await probeResult(() => doctor(getConfig(), { includePublic: isPublic, includeCdp: true }), timeoutMs, isPublic ? "公网深度探活" : "深度探活");
      if (epoch !== state.epoch) return;
      const t = clock();
      if (result.ok && result.value && Array.isArray(result.value.checks)) {
        state.deep = { checkedAt: t, result: result.value, error: "" };
        if (isPublic) state.public = { checkedAt: t, result: result.value, error: "", attemptedAt: t };
      } else {
        const message = result.ok ? "doctor 返回了非预期结果" : shortError(result.error);
        if (isPublic) state.public = { ...state.public, error: message, attemptedAt: t };
        state.deep = { ...state.deep, error: message };
      }
    })().finally(() => { if (state.inflight.get(key) === promise) state.inflight.delete(key); });
    state.inflight.set(key, promise);
    await promise;
  }

  async function probesFor(cfg, now) {
    const [setup, gateway, stats, cdp] = await Promise.all([
      probeResult(() => inspect(cfg), setupProbeTimeoutMs, "配置探测"),
      probeResult(() => fetchJson(cfg.gatewayPort, "/health", fastTimeoutMs), fastTimeoutMs, "网关探测"),
      probeResult(() => fetchJson(cfg.proxyPort, "/_proxy/stats", fastTimeoutMs), fastTimeoutMs, "代理探测"),
      probeResult(() => getCdp(cfg.cdpPort, fastTimeoutMs), fastTimeoutMs, "CDP 探测"),
    ]);
    const downloadsResult = await probeResult(() => getDownloads(), fastTimeoutMs, "下载状态读取");
    // Tab census only matters when CDP answered; it feeds the browser card so a
    // runaway tab population is visible without opening the browser.
    const tabsResult = cdp.ok && cdp.value ? await probeResult(() => listTargets(cfg.cdpPort, fastTimeoutMs), fastTimeoutMs, "标签统计") : { ok: false };
    return { setup, gateway, stats, cdp, tabs: tabsResult.ok && Array.isArray(tabsResult.value) ? tabsResult.value : null, downloads: downloadsResult.ok ? downloadsResult.value : [] };
  }

  async function collect(mode = "fast") {
    const requested = mode === "deep" || mode === "public" ? mode : "fast";
    const cfg = getConfig();
    const now = clock();
    const doctorPromise = requested === "fast" ? Promise.resolve() : ensureDoctor(requested, now);
    const probesPromise = probesFor(cfg, now);
    await doctorPromise;
    const probes = await probesPromise;
    const checkNow = Math.max(now, clock(), state.deep.checkedAt || 0, state.public.checkedAt || 0);
    const status = supervisor && typeof supervisor.status === "function" ? supervisor.status() : {};
    const deepAge = state.deep.result ? checkNow - state.deep.checkedAt : Infinity;
    const deepStale = Boolean(state.deep.result && deepAge > deepTtlMs);
    const deepFresh = state.deep.result && !deepStale ? state.deep.result : null;
    const publicAge = state.public.result ? checkNow - state.public.checkedAt : Infinity;
    const publicFreshObj = state.public.result && publicAge <= publicTtlMs ? state.public.result : null;
    const publicCheck = publicFreshObj ? checkById(publicFreshObj, "7_public_probe") : null;
    const cdpOk = Boolean(probes.cdp.ok && probes.cdp.value);
    const audit = summarizeApprovalAudit(cfg.logDir, checkNow);
    let setupError = probes.setup.ok ? "" : probes.setup.error;
    const items = [
      buildSetupHealth(probes.setup.ok ? probes.setup.value : null, probes.downloads, checkNow, setupError),
      buildGatewayHealth(status.gateway, probes.gateway, cfg, checkNow, deepFresh ? checkById(deepFresh, "2_gateway_health") : null),
      buildProxyHealth(status.proxy, probes.stats, checkNow, deepFresh ? [checkById(deepFresh, "3_proxy_stats"), checkById(deepFresh, "4_proxy_security"), checkById(deepFresh, "5_proxy_annotations")] : []),
      buildTunnelHealth(status, cfg, checkNow, deepFresh ? checkById(deepFresh, "6_tunnel_process") : null, publicCheck),
      buildBrowserHealth(probes.cdp, cfg, checkNow, probes.tabs),
      buildGeminiHealth(cfg, cdpOk, deepFresh, Boolean(deepStale), checkNow, state.deep.error),
      buildKeyHealth(status.proxy, probes.stats, checkNow),
      buildApprovalWatchdogHealth(cfg, status, deepFresh, audit, checkNow),
    ];
    const gw = probes.gateway.ok ? probes.gateway.value : null;
    const health = {
      overall: aggregateOverall(items), mode: requested, checkedAt: isoAt(checkNow), deepCheckedAt: state.deep.checkedAt ? isoAt(state.deep.checkedAt) : null,
      publicCheckedAt: state.public.checkedAt ? isoAt(state.public.checkedAt) : null, stale: deepStale || Boolean(state.public.result && publicAge > publicTtlMs),
      activeTaskId: gw && gw.active_task_id ? String(gw.active_task_id) : null, items,
    };
    return redactHealthValue(health, loadRedactionSecrets(cfg));
  }

  function invalidate() { state.epoch++; state.deep = { checkedAt: 0, result: null, error: "" }; state.public = { checkedAt: 0, result: null, error: "", attemptedAt: 0 }; state.inflight.clear(); }
  return { collect, invalidate, _state: state };
}
