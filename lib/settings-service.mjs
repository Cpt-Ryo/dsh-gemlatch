import crypto from "node:crypto";
import fs from "node:fs";
import {
  normalizeHostname, isValidHostname, isTunnelUuid, normalizeMirrorBase,
  BROWSER_MODES, AUTO_APPROVE_MODES, TUNNEL_PROTOCOLS, TUNNEL_PROVIDERS, TAILSCALE_PORTS, parseBoundedInt, resolveTunnelProvider, resolvePublicOrigin, MANAGED_CONFIG_MARKER, readText,
} from "./config.mjs";

export const PLUGIN_VERSION = "1.1.2";

export const SETTINGS_GROUPS = [
  { id: "core", title: "核心接入", description: "Gemini 会话、Cloudflare 域名（仅其启用时）与授权工作区。", defaultCollapsed: false },
  { id: "browser", title: "启动与专用浏览器", description: "选择真正无头或可见的有头浏览器；改变启动参数后需重开专用浏览器。", defaultCollapsed: false },
  { id: "approval", title: "授权审批与安全姿态", description: "自动点卡默认关闭；仅对已知工具、仅在派单期间生效。", defaultCollapsed: false },
  { id: "network", title: "隧道、端口与下载", description: "选择 Tailscale Funnel（新装默认）或 Cloudflare，配置对应参数、本机端口与下载镜像。", defaultCollapsed: false },
  { id: "watchdog", title: "看门狗与稳定性", description: "本地进程异常重启与网络重连分开计数。", defaultCollapsed: false },
  { id: "expert", title: "专家路径与 SSE 调优", description: "保留给高级排障；留空即自动探测或继承默认。", defaultCollapsed: true },
];

const SCOPES = {
  next: "next_delegate",
  stack: "stack_restart",
  provision: "provision_and_stack_restart",
  browser: "browser_restart",
};
export const EFFECT_SCOPE_LABELS = {
  next_delegate: "下次派单生效",
  stack_restart: "重启托管栈后生效",
  provision_and_stack_restart: "可能需要重配隧道并重启托管栈",
  browser_restart: "需重开专用浏览器后生效",
};

export const SETTINGS_FIELDS = [
  { key: "hostname", group: "core", label: "Cloudflare 公网域名", control: "text", default: "", effectScope: SCOPES.provision, placeholder: "gemlatch.example.com", help: "仅 Cloudflare 模式使用：托管在 Cloudflare 的裸 FQDN；粘贴 https:// 前缀会自动清理。开启 Cloudflare 隧道时必填，Tailscale 模式不需要自有域名。", visibleWhen: { effectiveProvider: ["cloudflare"] } },
  { key: "workspace", group: "core", label: "授权工作区目录", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "D:/MyProject", help: "Gemini 可读写的唯一工作区；必须是已存在的目录。" },
  { key: "mention", group: "core", label: "Gemini App 名称", control: "text", default: "Gemlatch", effectScope: SCOPES.next, placeholder: "Gemlatch", help: "必须是 Gemini Developer Mode 中当前有效 App 的精确名称（默认 Gemlatch）。从 Cloudflare 迁移到 Tailscale 或重建连接器后，请清理旧同名/近名 App，避免 @ 自动补全只给出旧连接器。" },
  { key: "uiMode", group: "core", label: "Gemini 界面模式", control: "select", default: "task", effectScope: SCOPES.next, options: [{ value: "chat", label: "chat（标准聊天，兼容更广）" }, { value: "task", label: "task（任务界面）" }], help: "必须与实际 Gemini 页面模式一致，否则上游会以 gate_mismatch 拒绝。" },
  { key: "webModel", group: "core", label: "目标模型名称", control: "text", default: "Neon", effectScope: SCOPES.next, placeholder: "Neon", help: "实际选择或识别到的模型名；不一致时上游会拒绝派单。" },
  { key: "autoStart", group: "browser", label: "DSH 启动时自动拉起栈", control: "switch", default: true, effectScope: SCOPES.next, help: "影响 DSH 下次启动时是否自动拉起；当前已运行的栈不会被停止。" },
  { key: "enableBrowserAutoLaunch", group: "browser", label: "自动拉起专用浏览器", control: "switch", default: true, effectScope: SCOPES.next, help: "关闭后需自行准备开启 CDP 的专用浏览器。" },
  { key: "browserMode", group: "browser", label: "浏览器运行模式", control: "select", default: "headless", effectScope: SCOPES.browser, options: [{ value: "headless", label: "headless（真正无窗口，推荐）" }, { value: "background", label: "background（有头，最小化）" }, { value: "visible", label: "visible（有头，可见）" }], help: "headless 不接收系统键盘焦点。background 仍是有头窗口，必要时可能被召回。修改后需重开专用浏览器。" },
  { key: "offscreenBrowserWindow", group: "browser", label: "屏外无节流窗口（实验）", control: "switch", default: false, effectScope: SCOPES.browser, help: "仅在非 headless 时有意义；把专用浏览器放到屏幕外 -32000,-32000 以避免后台节流。headless 模式自动忽略。" },
  { key: "browserExe", group: "browser", label: "浏览器可执行文件", control: "text", default: "", effectScope: SCOPES.browser, placeholder: "留空自动探测 Chrome / Edge", help: "可填 Chrome/Edge 的 exe 路径；留空时自动探测。" },
  { key: "browserProfileDir", group: "browser", label: "浏览器独立配置目录", control: "text", default: "", effectScope: SCOPES.browser, placeholder: "留空使用默认专用配置目录", help: "专用登录态与 Cookie 存放位置。请勿指向日常使用的浏览器配置目录。" },
  { key: "autoApproveCards", group: "approval", label: "自动点击 Allow 授权卡", control: "switch", default: false, effectScope: SCOPES.next, risk: "高风险选项，默认关闭。开启后只在本次派单期间、只对同一 App 的已知工具、只点 Allow/Always allow；shell_exec 永不自动点。仍可能影响 Google 账号风控或提前放行后续敏感写入，请仅在信任当前任务时开启。", help: "无头模式下若遇到未知工具或拒绝/验证码/登录等卡片，仍需人工处理。" },
  { key: "autoApproveMode", group: "approval", label: "自动点击按钮策略", control: "select", default: "always", effectScope: SCOPES.next, options: [{ value: "always", label: "always（优先 Always allow，降级 Allow once）" }, { value: "once", label: "once（只允许本次）" }], help: "autoApproveCards=false 时此选择不生效。" },
  { key: "enableTunnel", group: "network", label: "启用公网隧道", control: "switch", default: true, effectScope: SCOPES.provision, help: "关闭后仅本机 127.0.0.1 代理可用，Gemini 网页端无法连接。开启时由隧道方案决定使用 Tailscale Funnel 或 Cloudflare。" },
  { key: "tunnelProvider", group: "network", label: "隧道方案", control: "select", default: "auto", effectScope: SCOPES.provision, options: [{ value: "auto", label: "auto（新装默认 Tailscale；有旧 Cloudflare 配置则沿用）" }, { value: "tailscale", label: "tailscale（无需自有域名；Funnel 需要 Tailscale 登录与批准）" }, { value: "cloudflare", label: "cloudflare（需要自有域名；选用后才下载 cloudflared）" }], help: "auto 在新安装使用 Tailscale Funnel；检测到已有 Cloudflare 公网域名、隧道 ID 或本插件管理的 cloudflared.yml 时沿用 Cloudflare。切换方案会重启托管栈；原方案配置保留，便于切回。" },
  { key: "tailscalePort", group: "network", label: "Tailscale Funnel 公网端口", control: "select", default: 443, effectScope: SCOPES.provision, options: [{ value: 443, label: "443（默认 HTTPS 地址不带端口）" }, { value: 8443, label: "8443" }, { value: 10000, label: "10000" }], help: "只可使用 Funnel 官方支持的 443 / 8443 / 10000，TLS 由 Tailscale 自动提供。非 443 时 MCP 地址包含端口。", visibleWhen: { effectiveProvider: ["tailscale"] } },
  { key: "tunnelName", group: "network", label: "Cloudflare 隧道名称", control: "text", default: "gemlatch", effectScope: SCOPES.provision, placeholder: "gemlatch", help: "仅 Cloudflare 模式使用；公网隧道启用时必填，不能包含空白字符。", visibleWhen: { effectiveProvider: ["cloudflare"] } },
  { key: "tunnelId", group: "network", label: "隧道 UUID（可选）", control: "text", default: "", effectScope: SCOPES.provision, placeholder: "留空自动读取或创建", help: "仅 Cloudflare 模式使用；非空时必须是标准 8-4-4-4-12 的十六进制 UUID。", visibleWhen: { effectiveProvider: ["cloudflare"] } },
  { key: "tunnelProtocol", group: "network", label: "Cloudflare 传输协议", control: "select", default: "auto", effectScope: SCOPES.stack, options: [{ value: "auto", label: "auto（优先 QUIC，失败回退 HTTP/2）" }, { value: "http2", label: "http2（强制 HTTP/2）" }, { value: "quic", label: "quic（强制 QUIC）" }], help: "仅 Cloudflare 模式使用。如本机 TUN/防火墙拦截 UDP 7844，auto 会在启动时自动回落并记住 http2。", visibleWhen: { effectiveProvider: ["cloudflare"] } },
  { key: "proxyPort", group: "network", label: "本地代理端口", control: "number", default: 3006, min: 1, max: 65535, step: 1, effectScope: SCOPES.provision, help: "接收 MCP 请求、保留工具注解的本地代理；与网关、CDP 端口必须互不相同。" },
  { key: "gatewayPort", group: "network", label: "本地网关端口", control: "number", default: 3007, min: 1, max: 65535, step: 1, effectScope: SCOPES.stack, help: "gemlatch.exe MCP 网关的本机端口；三个端口必须互不相同。" },
  { key: "cdpPort", group: "network", label: "浏览器 CDP 调试端口", control: "number", default: 9222, min: 1, max: 65535, step: 1, effectScope: SCOPES.browser, help: "专用浏览器远程调试端口；修改后需重开浏览器。" },
  { key: "downloadMirrorBase", group: "network", label: "二进制下载镜像前缀", control: "text", default: "", effectScope: SCOPES.next, placeholder: "https://gh-proxy.example.com/https://github.com", help: "留空走官方源；可填绝对 http(s) URL 前缀或包含 {url} 的模板。镜像失败会回退官方源并校验哈希。" },
  { key: "watchdogEnabled", group: "watchdog", label: "启用看门狗自动重启", control: "switch", default: true, effectScope: SCOPES.stack, help: "仅本地 gateway/proxy 崩溃消耗重启次数；隧道断线使用独立退避，不消耗此配额。" },
  { key: "watchdogIntervalMs", group: "watchdog", label: "看门狗巡检间隔 (ms)", control: "number", default: 15000, min: 3000, max: 300000, step: 1000, effectScope: SCOPES.stack, help: "3000–300000 毫秒。" },
  { key: "watchdogMaxRestarts", group: "watchdog", label: "本地崩溃最大重启次数", control: "number", default: 5, min: 0, max: 50, step: 1, effectScope: SCOPES.stack, help: "0–50；仅统计本地托管进程异常，隧道重连另计。" },
  { key: "gemlatchDir", group: "expert", label: "GemLatch 数据目录", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空自动探测", help: "托管二进制、日志、运行时文件的根目录。留空时自动探测已安装目录或回落到用户主目录的 GemLatch。" },
  { key: "gemlatchExe", group: "expert", label: "gemlatch.exe 路径覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空使用 <gemlatchDir>/gemlatch.exe", help: "仅在需要自定义网关二进制位置时填写。" },
  { key: "cloudflaredExe", group: "expert", label: "cloudflared.exe 路径覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空使用 <gemlatchDir>/cloudflared.exe", help: "仅 Cloudflare 模式使用；仅在需要自定义 cloudflared 位置时填写。", visibleWhen: { effectiveProvider: ["cloudflare"] } },
  { key: "tailscaleExe", group: "expert", label: "tailscale.exe 路径覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空自动探测官方 Tailscale 客户端", help: "仅 Tailscale 模式使用。留空依次探测 Program Files、Program Files (x86)、用户 LocalAppData 与 PATH；不依赖 DSH 启动时的旧 PATH。", visibleWhen: { effectiveProvider: ["tailscale"] } },
  { key: "tailscaleHostname", group: "expert", label: "Tailscale Funnel 主机名覆写", control: "text", default: "", effectScope: SCOPES.provision, placeholder: "留空自动读取本机 MagicDNS *.ts.net 名称", help: "仅 Tailscale 模式使用。通常留空即可；若需覆盖，必须是合法的 *.ts.net 裸主机名，不含协议、端口或路径。", visibleWhen: { effectiveProvider: ["tailscale"] } },
  { key: "allowlistPath", group: "expert", label: "allowlist.toml 路径覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空使用 <gemlatchDir>/allowlist.toml", help: "工具允许清单路径，不是密钥。" },
  { key: "keyFile", group: "expert", label: "secret.key 路径覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空使用 <gemlatchDir>/secret.key", help: "仅显示和编辑文件路径；页面永远不会读取或展示密钥内容。" },
  { key: "cloudflaredConfig", group: "expert", label: "cloudflared.yml 路径覆写", control: "text", default: "", effectScope: SCOPES.provision, placeholder: "留空使用 <gemlatchDir>/cloudflared.yml", help: "仅 Cloudflare 模式使用；仅受本插件管理的配置文件可被自动重建。", visibleWhen: { effectiveProvider: ["cloudflare"] } },
  { key: "logDir", group: "expert", label: "日志目录覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空使用 <gemlatchDir>/logs", help: "运行时日志与 approval-audit.jsonl 的目录。" },
  { key: "runtimeDir", group: "expert", label: "运行时状态目录覆写", control: "text", default: "", effectScope: SCOPES.stack, placeholder: "留空使用 <gemlatchDir>/.runtime", help: "会话指针、隧道协议缓存、错配候选与异步任务状态的目录。" },
  { key: "ssePingMs", group: "expert", label: "SSE 心跳间隔 (ms)", control: "number", default: 15000, min: 1000, max: 120000, step: 1000, effectScope: SCOPES.stack, help: "1000–120000 毫秒；必须小于 SSE 空闲关闭超时。" },
  { key: "sseCloseMs", group: "expert", label: "SSE 空闲关闭超时 (ms)", control: "number", default: 30000, min: 2000, max: 300000, step: 1000, effectScope: SCOPES.stack, help: "2000–300000 毫秒；必须大于 SSE 心跳间隔。" },
].map((f) => Object.freeze(f));

export const SETTINGS_FIELD_KEYS = SETTINGS_FIELDS.map((f) => f.key);
export const DEFAULT_CONFIG_VALUES = Object.freeze(Object.fromEntries(SETTINGS_FIELDS.map((f) => [f.key, f.default])));

export function settingsField(key) {
  return SETTINGS_FIELDS.find((f) => f.key === key) || null;
}

export function settingsSchema() {
  return {
    version: PLUGIN_VERSION,
    groups: SETTINGS_GROUPS.map((g) => ({ ...g })),
    fields: SETTINGS_FIELDS.map((f) => ({ ...f })),
    effectScopeLabels: { ...EFFECT_SCOPE_LABELS },
  };
}

/** Hash only whitelisted settings; missing values fall back to schema defaults. */
export function computeConfigRevision(values) {
  const input = values && typeof values === "object" ? values : {};
  const rows = SETTINGS_FIELD_KEYS.map((k) => [k, input[k] === undefined ? DEFAULT_CONFIG_VALUES[k] : input[k]]);
  return "sha256-" + crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
}

/** Raw editable values from a config-shaped object, using schema defaults for absent values. */
export function editableConfigValues(source) {
  const input = source && typeof source === "object" ? source : {};
  const out = {};
  for (const desc of SETTINGS_FIELDS) {
    const v = input[desc.key];
    out[desc.key] = v === undefined ? desc.default : v;
  }
  return out;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function pathText(value, label, errors, key) {
  if (typeof value !== "string") {
    errors[key] = label + "必须是文本路径";
    return "";
  }
  const s = value.trim();
  if (/[\r\n\0]/.test(s)) errors[key] = label + "不能包含换行或空字符";
  return s;
}

function setError(errors, key, message) {
  if (!errors[key]) errors[key] = message;
}

/** Purely resolve the provider a settings snapshot would use (including legacy Cloudflare signals). */
export function resolveSettingsProvider(values = {}) {
  const host = normalizeHostname(typeof values.hostname === "string" ? values.hostname : "");
  const id = typeof values.tunnelId === "string" ? values.tunnelId.trim() : "";
  const conf = typeof values.cloudflaredConfig === "string" ? values.cloudflaredConfig : "";
  const hasLegacyCf = Boolean((host && !host.endsWith(".ts.net")) || id || (conf && readText(conf).includes(MANAGED_CONFIG_MARKER)));
  return resolveTunnelProvider(values, { hasLegacyCf }).provider;
}

/**
 * Validate and normalize one atomic patch against the current effective config.
 * Returns { ok, patch, fieldErrors, warnings }. Unknown keys are rejected (fail closed).
 */
export function validateConfigPatch(currentConfig, patch) {
  const errors = {};
  const warnings = [];
  if (!isPlainObject(patch)) {
    return { ok: false, patch: {}, fieldErrors: { _form: "修改内容必须是一个对象" }, warnings, message: "修改内容必须是一个对象" };
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return { ok: false, patch: {}, fieldErrors: { _form: "没有可保存的修改项" }, warnings, message: "没有可保存的修改项" };
  }
  for (const key of keys) if (!SETTINGS_FIELD_KEYS.includes(key)) setError(errors, key, "未知配置项");
  // Keep validating known fields so the UI can show every error in one pass.

  const normalizedPatch = {};
  const predictedProvider = resolveSettingsProvider({ ...DEFAULT_CONFIG_VALUES, ...(currentConfig || {}), ...patch });
  for (const desc of SETTINGS_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, desc.key)) continue;
    const v = patch[desc.key];
    const key = desc.key;
    if (desc.control === "switch") {
      if (typeof v !== "boolean") setError(errors, key, desc.label + "必须是 true 或 false");
      else normalizedPatch[key] = v;
    } else if (desc.control === "number") {
      const n = typeof v === "number" ? parseBoundedInt(v, desc.min, desc.max) : null;
      if (n === null) setError(errors, key, desc.label + "必须是 " + desc.min + "–" + desc.max + " 之间的整数");
      else normalizedPatch[key] = n;
    } else if (desc.control === "select") {
      const lookup = typeof v === "string" || typeof v === "number" ? String(v).trim().toLowerCase() : "";
      const match = lookup ? desc.options.find((o) => String(o.value).toLowerCase() === lookup) : null;
      if (!match) setError(errors, key, desc.label + "必须是：" + desc.options.map((o) => o.value).join(" / "));
      else normalizedPatch[key] = match.value;
    } else {
      if (typeof v !== "string") setError(errors, key, desc.label + "必须是文本");
      else if (key === "hostname") {
        const h = normalizeHostname(v);
        if (h && !isValidHostname(h) && predictedProvider === "cloudflare") setError(errors, key, "公网域名格式无效：请填写裸域名（例如 gemlatch.example.com），不要填端口或路径");
        else normalizedPatch[key] = h;
      } else if (key === "tailscaleHostname") {
        const h = normalizeHostname(v);
        if (h && !(isValidHostname(h) && h.endsWith(".ts.net")) && predictedProvider === "tailscale") setError(errors, key, "Tailscale 主机名必须是合法的 *.ts.net 裸域名，不含协议、端口或路径");
        else normalizedPatch[key] = h;
      } else if (key === "mention") {
        const s = v.trim();
        if (!s || s.length > 64 || /[\r\n\0]/.test(s)) setError(errors, key, "App 名称不能为空、不能含换行，最多 64 个字符");
        else normalizedPatch[key] = s;
      } else if (key === "webModel") {
        const s = v.trim();
        if (!s || s.length > 64 || /[\r\n\0]/.test(s)) setError(errors, key, "模型名称不能为空、不能含换行，最多 64 个字符");
        else normalizedPatch[key] = s;
      } else if (key === "tunnelId") {
        const s = v.trim();
        if (s && !isTunnelUuid(s) && predictedProvider === "cloudflare") setError(errors, key, "隧道 UUID 必须是 8-4-4-4-12 的十六进制格式，或留空自动识别");
        else normalizedPatch[key] = s;
      } else if (key === "tunnelName") {
        const s = v.trim();
        if ((/\s/.test(s) || /[\r\n\0]/.test(s)) && predictedProvider === "cloudflare") setError(errors, key, "隧道名称不能包含空白字符");
        else normalizedPatch[key] = s;
      } else if (key === "downloadMirrorBase") {
        const raw = v.trim();
        const normalized = normalizeMirrorBase(raw);
        if (raw && !normalized) setError(errors, key, "镜像前缀必须是绝对 http(s) URL，或包含 {url} 的模板");
        else normalizedPatch[key] = normalized;
      } else if (desc.group === "expert") {
        normalizedPatch[key] = pathText(v, desc.label, errors, key);
      } else {
        const s = v.trim();
        if (/[\r\n\0]/.test(s)) setError(errors, key, desc.label + "不能包含换行或空字符");
        else normalizedPatch[key] = s;
      }
    }
  }

  const merged = { ...DEFAULT_CONFIG_VALUES, ...(currentConfig || {}), ...normalizedPatch };
  const effectiveProvider = resolveSettingsProvider(merged);
  if (effectiveProvider === "cloudflare" && (normalizedPatch.enableTunnel === true || Object.prototype.hasOwnProperty.call(normalizedPatch, "tunnelName")) && merged.enableTunnel === true && !String(merged.tunnelName || "").trim()) {
    setError(errors, "tunnelName", "启用 Cloudflare 隧道时隧道名称不能为空");
  }
  const portKeys = ["proxyPort", "gatewayPort", "cdpPort"];
  for (const a of portKeys) {
    for (const b of portKeys) {
      if (a < b && merged[a] === merged[b] && merged[a] !== undefined) {
        setError(errors, a, "端口不能与 " + b + " 相同");
        setError(errors, b, "端口不能与 " + a + " 相同");
      }
    }
  }
  if (Number.isFinite(merged.ssePingMs) && Number.isFinite(merged.sseCloseMs) && merged.sseCloseMs <= merged.ssePingMs) {
    setError(errors, "sseCloseMs", "SSE 空闲关闭超时必须大于心跳间隔");
    setError(errors, "ssePingMs", "SSE 心跳间隔必须小于空闲关闭超时");
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, patch: normalizedPatch, fieldErrors: errors, warnings, message: "存在 " + Object.keys(errors).length + " 项配置错误" };
  }

  if (effectiveProvider === "cloudflare" && merged.enableTunnel === true && !merged.hostname) warnings.push({ field: "hostname", code: "tunnel_hostname_missing", message: "已启用 Cloudflare 隧道但未填写公网域名；保存后设置会停在等待配置域名，公网隧道不可用。" });
  if (effectiveProvider === "cloudflare" && merged.enableTunnel === true && merged.hostname && isValidHostname(merged.hostname) === false) warnings.push({ field: "hostname", code: "hostname_invalid", message: "公网域名格式不完整。" });
  if (effectiveProvider === "tailscale" && merged.enableTunnel === true && merged.tailscaleHostname && !(isValidHostname(merged.tailscaleHostname) && String(merged.tailscaleHostname).endsWith(".ts.net"))) warnings.push({ field: "tailscaleHostname", code: "tailscale_hostname_invalid", message: "Tailscale 主机名格式不完整，留空可自动读取本机 MagicDNS 名称。" });
  if (!merged.workspace) warnings.push({ field: "workspace", code: "workspace_empty", message: "授权工作区为空，网关无法启动。" });
  else {
    try {
      if (!fs.statSync(merged.workspace).isDirectory()) warnings.push({ field: "workspace", code: "workspace_not_directory", message: "授权工作区路径不是目录，网关无法启动。" });
    } catch {
      warnings.push({ field: "workspace", code: "workspace_missing", message: "授权工作区目录不存在，网关无法启动。" });
    }
  }
  if (merged.browserExe) {
    try { fs.accessSync(merged.browserExe); } catch { warnings.push({ field: "browserExe", code: "browser_exe_missing", message: "指定的浏览器可执行文件不存在；请修正路径或清空以自动探测。" }); }
  } else warnings.push({ field: "browserExe", code: "browser_autodetect", message: "浏览器可执行文件留空，将自动探测 Chrome / Edge。" });
  if (merged.autoApproveCards === true) warnings.push({ field: "autoApproveCards", code: "auto_approve_enabled", message: "自动点卡已开启：仅本次派单期间、只对已知工具点击 Allow/Always allow，永不自动点 shell_exec；请留意账号风控。" });
  return { ok: true, patch: normalizedPatch, fieldErrors: {}, warnings, message: "" };
}

/** Pure analysis for save feedback. Keys are compared on effective normalized values. */
export function analyzeConfigImpact(beforeConfig, afterConfig, changedKeys) {
  const before = beforeConfig || {};
  const after = afterConfig || {};
  const keys = Array.isArray(changedKeys)
    ? changedKeys.slice()
    : SETTINGS_FIELD_KEYS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const scopes = [];
  for (const key of keys) {
    const d = settingsField(key);
    if (d && !scopes.includes(d.effectScope)) scopes.push(d.effectScope);
  }
  return {
    changedKeys: keys,
    effectScopes: scopes,
    needsStackRestart: scopes.includes(SCOPES.stack) || scopes.includes(SCOPES.provision),
    needsProvision: scopes.includes(SCOPES.provision),
    needsBrowserRestart: scopes.includes(SCOPES.browser),
  };
}

/** The fields whose raw stored value differs from schema defaults. */
export function nonDefaultFields(values) {
  return SETTINGS_FIELD_KEYS.filter((k) => JSON.stringify(values && values[k] !== undefined ? values[k] : DEFAULT_CONFIG_VALUES[k]) !== JSON.stringify(DEFAULT_CONFIG_VALUES[k]));
}

/**
 * True only when a saved change changes the public MCP origin Gemini must use.
 * Disabling the tunnel or editing legacy Cloudflare fields while Tailscale is active
 * must not send the user to rewrite an unchanged Dev Mode App URL.
 */
export function publicEndpointChange(beforeConfig, afterConfig, runtimeHints = {}) {
  const before = beforeConfig || {}; const after = afterConfig || {};
  const hints = runtimeHints && typeof runtimeHints === "object" ? runtimeHints : {};
  const enabled = (c) => Boolean(c.enableTunnel !== false && c.effectiveTunnelProvider && c.effectiveTunnelProvider !== "none");
  if (!enabled(after)) return false;
  const beforeOrigin = enabled(before) ? resolvePublicOrigin(before, hints) : "";
  const afterOrigin = resolvePublicOrigin(after, hints);
  if (!afterOrigin) return enabled(before) && before.effectiveTunnelProvider !== after.effectiveTunnelProvider;
  return beforeOrigin !== afterOrigin;
}
