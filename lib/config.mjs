import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function exists(target) {
  if (!target) return false;
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

export function readText(target) {
  try {
    return fs.readFileSync(target, "utf8").trim();
  } catch {
    return "";
  }
}

export function detectBrowserPath(preferred) {
  if (preferred) return preferred;
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
  ];
  for (const c of candidates) {
    if (exists(c)) return c;
  }
  return "";
}

export function detectGemlatchDir(preferred) {
  if (preferred) return preferred;
  const envDir = process.env.GEMLATCH_HOME;
  if (envDir && exists(path.join(envDir, "gemlatch.exe"))) return envDir;
  const candidates = [
    "D:\\GemLatch",
    "C:\\GemLatch",
    path.join(os.homedir(), "GemLatch"),
    path.join(os.homedir(), ".gemlatch"),
  ];
  for (const c of candidates) {
    if (exists(path.join(c, "gemlatch.exe"))) return c;
  }
  return preferred || path.join(os.homedir(), "GemLatch");
}

export const MANAGED_CONFIG_MARKER = "managed by dsh-gemlatch";

// The plugin owns a config file inside its own data directory. Never default to the
// user's global ~/.cloudflared/config.yml: that file may describe unrelated production
// tunnels, and overwriting it (or overwriting its DNS) would be destructive.
export function detectCloudflaredConfig(preferred, gemlatchDir) {
  if (preferred) return preferred;
  return path.join(gemlatchDir || detectGemlatchDir(""), "cloudflared.yml");
}

export function parseHostnameFromCloudflaredConfig(configPath) {
  const raw = readText(configPath);
  if (!raw) return "";
  const m = /^\s*-\s*hostname:\s*([^\s#]+)/m.exec(raw);
  return m ? m[1].replace(/^['"]|['"]$/g, "") : "";
}

export function parseTunnelNameFromCloudflaredConfig(configPath) {
  const raw = readText(configPath);
  if (!raw) return "";
  const m = /^\s*tunnel:\s*([^\s#]+)/m.exec(raw);
  return m ? m[1].replace(/^['"]|['"]$/g, "") : "";
}

const TUNNEL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTunnelUuid(value) {
  return TUNNEL_UUID_RE.test(String(value || "").trim());
}

/** Accept a bare DNS name; strip a pasted scheme/path/trailing dot, lowercase it. */
export function normalizeHostname(value) {
  let s = String(value || "").trim();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  s = s.split(/[\/?#]/)[0].replace(/\.+$/, "").toLowerCase();
  return s.replace(/\s+/g, "");
}

export function isValidHostname(value) {
  const s = String(value || "");
  if (!s || s.length > 253 || !s.includes(".")) return false;
  return s.split(".").every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

// cloudflared accepts either the tunnel name or its UUID after the tunnel run verb.
// A config.yml can carry the UUID (its tunnel: field) while the running
// process was started with the human name, so match either identifier.
export function tunnelNameCandidates(config) {
  const out = [];
  for (const v of [config && config.tunnelName, config && config.tunnelId]) {
    const s = String(v || "").trim();
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out;
}

export function commandLineRunsTunnel(commandLine, config) {
  const tokens = String(commandLine || "")
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^["\']|["\']$/g, ""));
  const tunnelAt = tokens.findIndex((t) => t.toLowerCase() === "tunnel");
  if (tunnelAt < 0) return false;
  const runAt = tokens.findIndex((t, i) => i > tunnelAt && t.toLowerCase() === "run");
  if (runAt < 0 || runAt + 1 >= tokens.length) return false;
  const target = tokens[runAt + 1].toLowerCase();
  return tunnelNameCandidates(config).some((t) => t.toLowerCase() === target);
}

export function parseCloudflaredProcessList(stdout) {
  const rows = [];
  for (const raw of String(stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sep = line.indexOf("|");
    if (sep < 0) continue;
    const pid = Number(line.slice(0, sep).trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({ pid, commandLine: line.slice(sep + 1) });
  }
  return rows;
}

export function filterCloudflaredProcesses(rows, config) {
  return (rows || []).filter((row) => commandLineRunsTunnel(row.commandLine, config));
}

export function parseBoundedInt(raw, min, max) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : null;
  }
  const text = String(raw == null ? "" : raw).trim();
  if (!/^-?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/** Pick one of a fixed set of allowed strings; anything else falls back to the default. */
export function oneOf(raw, allowed, fallback) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return allowed.includes(s) ? s : fallback;
}

export const BROWSER_MODES = ["background", "headless", "visible"];
export const AUTO_APPROVE_MODES = ["always", "once"];
export const TUNNEL_PROTOCOLS = ["auto", "http2", "quic"];
export const TUNNEL_PROVIDERS = ["auto", "tailscale", "cloudflare"];
export const TAILSCALE_PORTS = [443, 8443, 10000];

/** Locate the official Tailscale client without relying on the DSH process PATH snapshot. */
export function detectTailscalePath(preferred, env = process.env) {
  if (preferred) return preferred;
  const programFiles = env.ProgramFiles || env.ProgramW6432 || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(programFiles, "Tailscale", "tailscale.exe"),
    path.join(programFilesX86, "Tailscale", "tailscale.exe"),
    path.join(localAppData, "Tailscale", "tailscale.exe"),
    path.join(programFiles, "Tailscale IPN", "tailscale.exe"),
  ];
  for (const c of candidates) if (exists(c)) return c;
  for (const dir of String(env.PATH || env.Path || "").split(path.delimiter)) {
    if (!dir) continue;
    const c = path.join(dir.replace(/^["']|["']$/g, ""), "tailscale.exe");
    if (exists(c)) return c;
  }
  return "";
}

/**
 * Resolve which tunnel actually runs. `auto` preserves an existing managed/entered
 * Cloudflare identity, while a truly fresh install falls through to Tailscale.
 * The user interface can still inspect the stored raw value and this resolution.
 */
export function resolveTunnelProvider(input = {}, signals = {}) {
  const raw = input && typeof input === "object" ? input : {};
  if (raw.enableTunnel === false) return { provider: "none", source: "disabled" };
  const requested = oneOf(raw.tunnelProvider, TUNNEL_PROVIDERS, "auto");
  if (requested === "tailscale" || requested === "cloudflare") return { provider: requested, source: "explicit" };
  const hasLegacyCf = Boolean(signals.hasLegacyCf);
  return hasLegacyCf
    ? { provider: "cloudflare", source: "auto-legacy-cloudflare" }
    : { provider: "tailscale", source: "auto-default-tailscale" };
}

/** Single source of truth for the public origin; callers append /mcp/<key> only when allowed. */
export function resolvePublicOrigin(config = {}, runtimeHints = {}) {
  const c = config && typeof config === "object" ? config : {};
  const provider = c.effectiveTunnelProvider || resolveTunnelProvider(c, { hasLegacyCf: runtimeHints.hasLegacyCf }).provider;
  if (provider === "none") return `http://127.0.0.1:${c.proxyPort || 3006}`;
  if (provider === "cloudflare") return c.hostname ? `https://${c.hostname}` : "";
  if (provider === "tailscale") {
    const host = normalizeHostname(c.tailscaleHostname || runtimeHints.tailscaleDnsName || "");
    if (!isValidHostname(host) || !host.endsWith(".ts.net")) return "";
    const port = TAILSCALE_PORTS.includes(Number(c.tailscalePort)) ? Number(c.tailscalePort) : 443;
    return port === 443 ? `https://${host}` : `https://${host}:${port}`;
  }
  return "";
}

/**
 * A download mirror is either a prefix replacing https://github.com (path mirrors and
 * reverse proxies alike) or an `{url}` template. Anything that is not an absolute
 * http(s) URL is rejected so a typo can never silently redirect the download.
 */
export function normalizeMirrorBase(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  if (s.includes("{url}")) {
    const head = s.slice(0, s.indexOf("{url}"));
    return /^https?:\/\/[^\s]+$/i.test(head) ? s : "";
  }
  return /^https?:\/\/[^\s]+$/i.test(s) ? s.replace(/\/+$/, "") : "";
}

export function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const str = (v, fb) => (typeof v === "string" && v.trim() ? v.trim() : fb);
  const num = (v, fb, min = 1, max = 65535) => {
    const parsed = parseBoundedInt(v, min, max);
    return parsed === null ? fb : parsed;
  };
  const bool = (v, fb) => (v === undefined ? fb : Boolean(v));

  const gemlatchDir = detectGemlatchDir(str(input.gemlatchDir, ""));
  const cloudflaredConfig = detectCloudflaredConfig(str(input.cloudflaredConfig, ""), gemlatchDir);
  // Only a config file generated by this plugin is a safe source of a hostname/tunnel
  // identity. Never infer settings from someone else's unmanaged cloudflared config.
  const cfManaged = readText(cloudflaredConfig).includes(MANAGED_CONFIG_MARKER);
  const detectedHost = cfManaged ? parseHostnameFromCloudflaredConfig(cloudflaredConfig) : "";
  const detectedTunnel = cfManaged ? parseTunnelNameFromCloudflaredConfig(cloudflaredConfig) : "";
  const detectedTunnelIsUuid = isTunnelUuid(detectedTunnel);
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const workspaceExplicit = typeof input.workspace === "string" && input.workspace.trim().length > 0;
  const workspace = workspaceExplicit ? input.workspace.trim() : "";
  // Legacy Cloudflare identity: a previously configured public hostname, a tunnel id,
  // or a plugin-managed cloudflared.yml. Never inspect a user's global Cloudflare config.
  const rawHost = normalizeHostname(typeof input.hostname === "string" ? input.hostname : "");
  const hasLegacyCf = Boolean((rawHost && !rawHost.endsWith(".ts.net")) || String(input.tunnelId || "").trim() || cfManaged);
  const enableTunnel = bool(input.enableTunnel, true);
  const providerResolution = resolveTunnelProvider({ enableTunnel, tunnelProvider: input.tunnelProvider }, { hasLegacyCf });
  const rawTailPort = parseBoundedInt(input.tailscalePort, 1, 65535);
  const rawTailHost = normalizeHostname(typeof input.tailscaleHostname === "string" ? input.tailscaleHostname : "");

  return {
    tunnelProvider: oneOf(input.tunnelProvider, TUNNEL_PROVIDERS, "auto"),
    effectiveTunnelProvider: providerResolution.provider,
    providerSource: providerResolution.source,
    tailscalePort: TAILSCALE_PORTS.includes(rawTailPort) ? rawTailPort : 443,
    tailscaleExe: detectTailscalePath(str(input.tailscaleExe, "")),
    tailscaleHostname: isValidHostname(rawTailHost) && rawTailHost.endsWith(".ts.net") ? rawTailHost : "",
    autoStart: bool(input.autoStart, true),
    watchdogEnabled: bool(input.watchdogEnabled, true),
    watchdogIntervalMs: num(input.watchdogIntervalMs, 15000, 3000, 300000),
    watchdogMaxRestarts: num(input.watchdogMaxRestarts, 5, 0, 50),
    gemlatchDir,
    gemlatchExe: str(input.gemlatchExe, path.join(gemlatchDir, "gemlatch.exe")),
    cloudflaredExe: str(input.cloudflaredExe, path.join(gemlatchDir, "cloudflared.exe")),
    allowlistPath: str(input.allowlistPath, path.join(gemlatchDir, "allowlist.toml")),
    keyFile: str(input.keyFile, path.join(gemlatchDir, "secret.key")),
    workspace,
    workspaceExplicit,
    hostname: normalizeHostname(str(input.hostname, detectedHost || "")),
    tunnelName: str(input.tunnelName, detectedTunnelIsUuid ? "gemlatch" : detectedTunnel || "gemlatch"),
    tunnelId: str(input.tunnelId, detectedTunnelIsUuid ? detectedTunnel : ""),
    cloudflaredConfig,
    proxyPort: num(input.proxyPort, 3006),
    gatewayPort: num(input.gatewayPort, 3007),
    cdpPort: num(input.cdpPort, 9222),
    browserExe: detectBrowserPath(str(input.browserExe, "")),
    browserProfileDir: str(
      input.browserProfileDir,
      path.join(localAppData, "gemlatch-chrome-profile")
    ),
    mention: str(input.mention, "Gemlatch"),
    uiMode: str(input.uiMode, "task"),
    webModel: str(input.webModel, "Neon"),
    ssePingMs: num(input.ssePingMs, 15000, 1000, 120000),
    sseCloseMs: num(input.sseCloseMs, 30000, 2000, 300000),
    logDir: str(input.logDir, path.join(gemlatchDir, "logs")),
    runtimeDir: str(input.runtimeDir, path.join(gemlatchDir, ".runtime")),
    enableTunnel,
    enableBrowserAutoLaunch: bool(input.enableBrowserAutoLaunch, true),
    // v1.0.10: how the Gemini browser is brought up. `background` keeps a real headed
    // Edge (no Google anti-automation penalty) but starts it minimized and disables
    // occlusion throttling, so a delegate never pops a window into the user's face.
    browserMode: oneOf(input.browserMode, BROWSER_MODES, "headless"),
    // v1.0.11 (T9): opt-in Windows offscreen window that Chromium still treats as
    // active. Off by default; headless mode always takes precedence over this switch.
    offscreenBrowserWindow: bool(input.offscreenBrowserWindow, false),
    // Opt-in only: click Allow/Always allow inside the Gemini page while a delegate runs.
    autoApproveCards: bool(input.autoApproveCards, false),
    autoApproveMode: oneOf(input.autoApproveMode, AUTO_APPROVE_MODES, "always"),
    // `auto` lets the supervisor fall back to HTTP/2 when QUIC cannot reach the edge.
    tunnelProtocol: oneOf(input.tunnelProtocol, TUNNEL_PROTOCOLS, "auto"),
    downloadMirrorBase: normalizeMirrorBase(input.downloadMirrorBase),
  };
}

/** CSV-ish browser candidates: Chrome first, then Edge (Chromium) — both work with CDP. */
export function browserKind(browserExe) {
  const base = path.basename(String(browserExe || "")).toLowerCase();
  if (base.includes("msedge")) return "edge";
  if (base.includes("chrome")) return "chrome";
  return "browser";
}
