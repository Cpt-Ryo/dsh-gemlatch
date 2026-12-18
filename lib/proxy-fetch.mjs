import { execFileSync } from "node:child_process";
import { EnvHttpProxyAgent, ProxyAgent, fetch as undiciFetch } from "undici";

// Node's built-in fetch ignores HTTP(S)_PROXY unless the process was started with
// --use-env-proxy. DSH is not, so first-run downloads and the public probe need an
// explicit dispatcher. Respect env vars first, then the Windows "LAN settings" manual
// proxy (ProxyEnable + ProxyServer). PAC scripts are intentionally not evaluated.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackUrl(url) {
  try {
    const u = new URL(String(url));
    const host = u.hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/** Pick the HTTPS (or fallback HTTP) entry from a WinINET ProxyServer string. */
export function parseWindowsProxyServer(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.includes("=")) {
    const entries = {};
    for (const part of s.split(";")) {
      const at = part.indexOf("=");
      if (at < 0) continue;
      const proto = part.slice(0, at).trim().toLowerCase();
      const target = part.slice(at + 1).trim();
      if (proto && target) entries[proto] = target;
    }
    return entries.https || entries.http || "";
  }
  return s;
}

export function toProxyUrl(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "http://" + s;
  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (!u.hostname) return "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function redactProxyUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
    }
    return u.toString().replace(/\/$/, "");
  } catch {
    return "[proxy]";
  }
}

function readWindowsProxySettings() {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"], {
      encoding: "utf8", windowsHide: true, timeout: 3000, maxBuffer: 1024 * 1024,
    });
    const enabledMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)\s*$/im.exec(out);
    if (!enabledMatch) return null;
    const enabled = Number(enabledMatch[1]) === 1;
    const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/im.exec(out);
    return { enabled, server: serverMatch ? serverMatch[1].trim() : "" };
  } catch {
    return null;
  }
}

export function currentProxySettings(env = process.env, winSettingsOverride = undefined) {
  const httpProxy = toProxyUrl(env.HTTP_PROXY || env.http_proxy || "");
  const httpsProxy = toProxyUrl(env.HTTPS_PROXY || env.https_proxy || "");
  const noProxy = String(env.NO_PROXY || env.no_proxy || "").trim();
  if (httpProxy || httpsProxy) {
    return {
      kind: "env",
      httpProxy,
      httpsProxy,
      noProxy,
      signature: JSON.stringify(["env", httpProxy, httpsProxy, noProxy]),
    };
  }
  const win = winSettingsOverride !== undefined ? winSettingsOverride : readWindowsProxySettings();
  if (win && win.enabled) {
    const server = parseWindowsProxyServer(win.server);
    const url = toProxyUrl(server);
    if (url) return { kind: "windows", signature: "windows:" + url, url };
  }
  return null;
}

// Error messages sometimes include the request URL. The GemLatch MCP URL ends
// in /mcp/<secret key>, so scrub any token-shaped path segment before logging.
export function redactMcpToken(text) {
  return String(text == null ? "" : text).replace(/(\/mcp\/)[A-Za-z0-9_.~%-]{20,}/g, "$1<key>");
}

export function formatFetchError(err, url, proxySettings = null) {
  const base = err && err.message ? err.message : String(err);
  const cause = err && err.cause;
  const causePart = cause
    ? [cause.code, cause.message && cause.message !== base ? cause.message : ""].filter(Boolean).join(": ")
    : "";
  const via = proxySettings
    ? proxySettings.kind === "windows"
      ? ` via windows proxy ${redactProxyUrl(proxySettings.url)}`
      : ` via env proxy ${redactProxyUrl(proxySettings.httpsProxy || proxySettings.httpProxy)}`
    : " (direct)";
  return redactMcpToken(`${base}${causePart ? ` (${causePart})` : ""}${via} [${url}]`);
}

let cached = { signature: undefined, dispatcher: null };

export function getProxyDispatcher(settings = currentProxySettings()) {
  if (!settings) {
    if (cached.dispatcher) { try { cached.dispatcher.close?.(); } catch {} }
    cached = { signature: undefined, dispatcher: null };
    return null;
  }
  if (cached.signature === settings.signature) return cached.dispatcher;
  if (cached.dispatcher) { try { cached.dispatcher.close?.(); } catch {} }
  let dispatcher;
  if (settings.kind === "windows") {
    dispatcher = new ProxyAgent(settings.url);
  } else {
    const opts = {};
    if (settings.httpProxy) opts.httpProxy = settings.httpProxy;
    if (settings.httpsProxy) opts.httpsProxy = settings.httpsProxy;
    if (settings.noProxy) opts.noProxy = settings.noProxy;
    dispatcher = new EnvHttpProxyAgent(opts);
  }
  cached = { signature: settings.signature, dispatcher };
  return dispatcher;
}

/** fetch() for public URLs, using env/system proxy when one is configured. */
export async function proxyFetch(url, init = {}) {
  if (isLoopbackUrl(url)) return fetch(url, init);
  const settings = currentProxySettings();
  const dispatcher = getProxyDispatcher(settings);
  try {
    if (!dispatcher) return await undiciFetch(url, init);
    return await undiciFetch(url, { ...init, dispatcher });
  } catch (err) {
    throw new Error(formatFetchError(err, url, settings), { cause: err });
  }
}
