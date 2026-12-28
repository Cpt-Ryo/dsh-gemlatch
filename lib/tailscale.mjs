import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

/**
 * dsh-gemlatch 1.0.16 Tailscale Funnel adapter (T1).
 *
 * This module is deliberately a small wrapper around the OFFICIAL Tailscale CLI.
 * It never installs or logs in to Tailscale, never launches a browser or an elevated
 * process, and never calls "serve reset" or "tailscale down". All reads use
 * "status --json" / "funnel status --json" (with a narrow old-version fallback to
 * "serve status --json"). The only mutations are the exact "funnel --bg --https=PORT
 * http://127.0.0.1:PORT" and "funnel --https=PORT off" commands described below.
 *
 * Public contract
 * ----------------
 * parseTailscaleStatus(stdout) returns only safe, normalized fields:
 *   { ok, backendState, dnsName, hostName, magicDnsSuffix, magicDnsEnabled, authUrl }.
 *   Peer lists, users, account IDs and the rest of the CLI JSON are discarded.
 * parseTailscaleFunnelStatus(stdout) returns:
 *   { ok, empty, mappings, byTarget, tcpPorts, foregroundTcpPorts, occupiedPorts }.
 *   A mapping is { key, dnsName, httpsPort, targetUrl, allowFunnel, foreground }.
 *   Mapping key is lowercase "dnsName:httpsPort". Foreground sessions never count as
 *   background Funnel mappings and are treated as occupied/conflicting.
 * classifyTailscaleError(text) returns exactly one of:
 *   "elevation_required" | "approval_required" | "daemon_down" | "needs_login" | "unknown".
 * extractApprovalUrl(text) returns only an https://login.tailscale.com/... URL (or ""),
 *   preferring a Funnel approval route (/f/...). It never returns any other URL.
 *
 * inspectTailscale(config, deps) is strictly read-only and resolves to:
 *   { state, ready, ok, backendState, dnsName, httpsPort, targetUrl, funnelActive,
 *     ownership, conflict, approvalUrl, authUrl, errorKind, reason, lastError }.
 *   state is one of: "missing", "daemon_down", "login", "funnel_approval",
 *   "elevation_required", "conflict", "ready", "unknown".
 *   ownership is one of "owned", "external", "down". A ready state with
 *   funnelActive=true is either owned (matching ownership marker) or external.
 *   "ready" with funnelActive=false means the exact target port is free.
 *   errorKind uses the classifier names plus "missing" / "conflict" / ""; reason is
 *   a short non-sensitive machine hint. lastError is empty for ready states.
 *
 * startTailscaleFunnel(config, deps) and stopTailscaleFunnel(config, deps) return a
 * short status string by default (matching supervisor.startTunnel style). Pass
 * deps.detailed=true, or call startTailscaleFunnelDetailed/stopTailscaleFunnelDetailed,
 * to get the full outcome object. Start outcome statuses are:
 *   "started" | "already-owned" | "external" | "conflict" | "missing" |
 *   "daemon_down" | "login" | "funnel_approval" | "elevation_required" |
 *   "unknown" | "failed".
 * Stop outcome statuses are: "stopped" | "not-owned" | "failed".
 * Start outcomes carry the inspection fields above. A started outcome also has
 * ok=true, ownership="owned", funnelActive=true; already-owned/external are ok=true.
 * Stop outcomes carry { status, ok, revoked, markerRemoved, dnsName, httpsPort,
 *   targetUrl, ownership, errorKind, reason, lastError }.
 * A start failure after the CLI mutation may also carry rolledBack (true only when
 * an exact newly created background mapping was observed gone after rollback) and
 * cleanupError. Successful --bg runs are followed by a read-only verification; any
 * failed verification or ownership-marker write attempts an exact-target off
 * rollback. A marker is written as a six-field temp file (0600) then atomically
 * renamed; a marker write failure rolls the just-created mapping back.
 * stop calls off only when the marker is plugin-owned and the live non-foreground
 * mapping still exactly matches its dnsName, httpsPort and targetUrl. An already
 * absent mapping removes only the stale marker; a replaced or foreground mapping
 * is never touched (the obsolete marker is discarded). inspect never writes.
 *
 * Integration helpers exported for the supervisor/config:
 *   normalizeDnsName(value), normalizeTailscalePort(value) (invalid port falls back to 443).
 *   resolveTailscaleTarget(config, statusHint?) -> { dnsName, httpsPort, targetUrl, key };
 *     key is "" without a valid *.ts.net dnsName and targetUrl is plain loopback HTTP.
 *   tailscaleMarkerPath(config) -> per-runtime marker path, or "" without runtimeDir.
 *   isOwnedTailscaleMarker(marker, target) -> true only for an exact plugin-owned match.
 *   extractLoginUrl(text) -> official https://login.tailscale.com login URL, or "".
 *
 * Dependency injection (all optional, normal use uses the safe defaults)
 * ----------------------------------------------------------------------
 * runCli(exe, args, { timeoutMs }) may be sync or async and returns (or resolves to)
 *   { ok, code, stdout, stderr, timedOut?, errorCode?, error? }. A rejected promise
 *   is converted to a failed CLI result. The default uses execFile with
 *   windowsHide:true, shell:false, a finite timeout and a bounded output buffer.
 * readFile(file), writeFile(file, data, options), renameFile(from, to),
 *   mkdir(dir, options), removeFile(file), chmod(file, mode), now() may each be
 *   injected. Defaults are node:fs/promises plus an ISO timestamp from new Date().
 *   Atomic ownership writes use a same-directory temp file + renameFile.
 * timeout overrides: statusTimeoutMs (read CLI; default 10000),
 *   startTimeoutMs (funnel --bg; default 20000), stopTimeoutMs (off; default 20000);
 *   timeoutMs overrides all three.
 * config fields consumed: tailscaleExe, tailscalePort, tailscaleHostname, proxyPort,
 *   runtimeDir. Only tailscaleHostname is an optional override of Self.DNSName.
 */

export const TAILSCALE_OWNER = "dsh-gemlatch";
export const TAILSCALE_MARKER_FILE = "tailscale-funnel.json";
export const TAILSCALE_PORTS = Object.freeze([443, 8443, 10000]);
export const TAILSCALE_READ_TIMEOUT_MS = 10000;
export const TAILSCALE_START_TIMEOUT_MS = 20000;
export const TAILSCALE_STOP_TIMEOUT_MS = 20000;
export const TAILSCALE_INSPECT_CACHE_TTL_MS = 5000;

/** Small generation-stamped TTL cache with single-flight misses; invalidate() fences stale work. */
export function createTailscaleInspectionCache({ ttlMs = TAILSCALE_INSPECT_CACHE_TTL_MS, now = Date.now } = {}) {
  const cache = new Map();
  const inflight = new Map();
  let epoch = 0;
  const invalidate = () => {
    epoch += 1;
    cache.clear();
    inflight.clear();
  };
  const run = async (key, load) => {
    const startedAt = epoch;
    const cached = cache.get(key);
    if (cached && now() - cached.at < ttlMs) return { ...cached.value };
    const existing = inflight.get(key);
    if (existing) return existing.then((value) => ({ ...value }));
    const pending = (async () => {
      const value = await load();
      if (startedAt === epoch) cache.set(key, { at: now(), value });
      return value;
    })();
    if (startedAt === epoch) {
      inflight.set(key, pending);
      const clear = () => { if (inflight.get(key) === pending) inflight.delete(key); };
      pending.then(clear, clear);
    }
    return pending.then((value) => ({ ...value }));
  };
  return { run, invalidate };
}

const sharedInspectionCache = createTailscaleInspectionCache();

export function invalidateTailscaleInspectCache() {
  sharedInspectionCache.invalidate();
}

function inspectCacheKey(config) {
  const c = isRecord(config) ? config : {};
  return JSON.stringify([
    cleanString(c.tailscaleExe),
    cleanString(c.tailscaleHostname),
    normalizeTailscalePort(c.tailscalePort),
    proxyPortOf(c),
    cleanString(c.runtimeDir),
  ]);
}

function canUseInspectCache(deps) {
  if (!isRecord(deps) || Object.keys(deps).length === 0) return true;
  if (deps.bypassCache === true) return false;
  for (const k of ["runCli", "readFile", "writeFile", "renameFile", "rename", "mkdir", "removeFile", "unlink", "chmod", "now", "timeoutMs", "statusTimeoutMs"]) {
    if (deps[k] !== undefined) return false;
  }
  return true;
}

const DEFAULT_PROXY_PORT = 3006;
const MAX_CLI_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_CHARS = 4096;
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const PORT_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function stripAnsi(value) {
  return String(value == null ? "" : value).replace(ANSI_RE, "");
}

function safeToken(value, maxLength) {
  return cleanString(value).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maxLength || 64);
}

function normalizeHostName(value) {
  const s = stripAnsi(cleanString(value)).replace(/\.+$/, "").toLowerCase();
  if (!s || s.length > 253) return "";
  const labels = s.split(".");
  return labels.every((label) => PORT_LABEL_RE.test(label)) ? s : "";
}

/** Lowercase, strip the trailing MagicDNS dot, and validate a dotted DNS name. */
export function normalizeDnsName(value) {
  const s = normalizeHostName(value);
  return s && s.includes(".") ? s : "";
}

function isTailnetDnsName(value) {
  const s = normalizeDnsName(value);
  return Boolean(s && s.length > 7 && s.endsWith(".ts.net"));
}

export function normalizeTailscalePort(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isInteger(n) && TAILSCALE_PORTS.includes(n) ? n : 443;
}

function proxyPortOf(config) {
  const n = Number(config && config.proxyPort);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PROXY_PORT;
}

/**
 * Resolve the exact Funnel target from config plus an optional status DNS hint.
 * A non-empty but invalid tailscaleHostname never silently falls back to another
 * hostname (fail closed). The returned URL is always plain HTTP to loopback.
 */
export function resolveTailscaleTarget(config = {}, statusHint = "") {
  const input = isRecord(config) ? config : {};
  const rawOverride = cleanString(input.tailscaleHostname);
  let hint = "";
  if (typeof statusHint === "string") hint = statusHint;
  else if (isRecord(statusHint)) {
    hint = statusHint.dnsName || statusHint.DNSName || (isRecord(statusHint.Self) ? statusHint.Self.DNSName : "") || "";
  }
  let dnsName = "";
  if (rawOverride) {
    const normalized = normalizeDnsName(rawOverride);
    if (isTailnetDnsName(normalized)) dnsName = normalized;
  } else {
    const normalized = normalizeDnsName(hint);
    if (isTailnetDnsName(normalized)) dnsName = normalized;
  }
  const httpsPort = normalizeTailscalePort(input.tailscalePort);
  const targetUrl = "http://127.0.0.1:" + proxyPortOf(input);
  return { dnsName, httpsPort, targetUrl, key: dnsName ? dnsName + ":" + httpsPort : "" };
}

/** Absolute path of the per-runtime ownership marker, or "" without runtimeDir. */
export function tailscaleMarkerPath(config = {}) {
  const runtimeDir = isRecord(config) ? cleanString(config.runtimeDir) : "";
  return runtimeDir ? path.join(runtimeDir, TAILSCALE_MARKER_FILE) : "";
}

/** True only for a complete, current-schema marker matching this exact target. */
export function isOwnedTailscaleMarker(marker, target) {
  if (!isRecord(marker) || !isRecord(target)) return false;
  if (marker.owner !== TAILSCALE_OWNER || marker.createdByPlugin !== true) return false;
  if (!target.dnsName || !target.key) return false;
  if (normalizeDnsName(marker.dnsName) !== normalizeDnsName(target.dnsName)) return false;
  if (Number(marker.httpsPort) !== Number(target.httpsPort)) return false;
  return normalizeProxyUrl(marker.targetUrl) === normalizeProxyUrl(target.targetUrl);
}

function normalizeProxyUrl(value) {
  const s = cleanString(value);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (!u.hostname) return "";
    const pathname = u.pathname === "/" ? "" : u.pathname;
    // Deliberately drop username/password, query and fragment from any reported
    // proxy URL; they are never needed to compare or display the target.
    return u.protocol + "//" + u.host + pathname;
  } catch {
    return "";
  }
}

function officialLoginUrls(value) {
  const text = stripAnsi(value == null ? "" : value);
  const out = [];
  const re = /https:\/\/login\.tailscale\.com(?::443)?\/[^\s<>"']+/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const candidate = match[0].replace(/[),.;\]:}]+$/g, "");
    try {
      const u = new URL(candidate);
      if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "login.tailscale.com") continue;
      if (u.username || u.password || (u.port && u.port !== "443")) continue;
      if (!u.pathname || u.pathname === "/") continue;
      if (!out.includes(candidate)) out.push(candidate);
    } catch {}
  }
  return out;
}

function loginUrlPath(value) {
  try { return new URL(value).pathname.toLowerCase(); } catch { return ""; }
}

function isFunnelApprovalUrl(value) {
  const p = loginUrlPath(value);
  return p === "/f" || p.startsWith("/f/");
}

/** Extract only an official Tailscale login/approval URL; prefer /f/ Funnel routes. */
export function extractApprovalUrl(text) {
  const urls = officialLoginUrls(text);
  return urls.find(isFunnelApprovalUrl) || urls[0] || "";
}

/** Extract only an official non-Funnel login URL (the AuthURL flow), or "". */
export function extractLoginUrl(text) {
  const urls = officialLoginUrls(text);
  const nonFunnel = urls.filter((u) => !isFunnelApprovalUrl(u));
  return nonFunnel.find((u) => /^\/a(?:\/|$)/.test(loginUrlPath(u))) || nonFunnel[0] || "";
}

const ELEVATION_RE = /(?:access\s+(?:is\s+)?denied|permission\s+denied|operation\s+not\s+permitted|requested\s+operation\s+requires\s+elevation|elevation\s+required|requires?\s+(?:administrator|admin\s+privileges?|elevation|elevated)|administrator\s+privileges?\s+(?:are\s+)?required|must\s+be\s+run\s+(?:as\s+)?(?:an?\s+)?admin(?:istrator)?|run\s+(?:it\s+)?as\s+(?:an?\s+)?admin(?:istrator)?)/i;

const APPROVAL_RE = /(?:funnel[^\n]{0,100}(?:not\s+(?:enabled|allowed|permitted|available|configured|supported)|is\s+disabled|disabled|is\s+off|needs?\s+(?:web\s+)?approval|approval|approve|must\s+be\s+enabled|not\s+yet\s+(?:enabled|allowed|approved)|requires?\s+(?:magicdns|https|enabl|approval))|(?:not\s+(?:been\s+)?(?:enabled|allowed|permitted|approved)|unable\s+to\s+(?:enable|use)|cannot\s+enable|enable|approve|authorize)[^\n]{0,80}funnel|does\s+not\s+(?:have|support)\s+funnel|https\s+(?:is\s+)?not\s+enabled[^\n]{0,60}(?:tailnet|funnel)|certificates?[^\n]{0,50}not\s+enabled|magicdns[^\n]{0,50}not\s+enabled)/i;

const DAEMON_RE = /(?:tailscaled|local\s+(?:tailscale\s+)?(?:daemon|backend)|tailscale\s+(?:daemon|service|backend))[^\n]{0,120}(?:not\s+(?:running|responding|available)|unavailable|stopped|down|refused|cannot|can't|failed)|(?:failed|unable|cannot|can't|error)[^\n]{0,80}(?:connect|dial|reach)[^\n]{0,80}(?:tailscaled|tailscale\s+(?:daemon|service|backend)|local\s+backend)|(?:connect|dial)[^\n]{0,80}(?:tailscaled|local\s+backend)|connection\s+(?:refused|actively\s+refused)|connectex|actively\s+refused|(?:tailscale|tailscaled)\s+(?:is\s+not\s+running|is\s+stopped)|daemon\s+(?:is\s+)?not\s+running|tailscale\s+service\s+(?:is\s+)?not\s+running/i;

const LOGIN_RE = /(?:needs?[\s_-]*(?:to\s+)?(?:log\s*in|sign\s*in)|needslogin|not\s+(?:logged|signed)\s+in|(?:log\s*in|sign\s*in)\s+(?:is\s+)?required|please\s+(?:log\s*in|sign\s*in|authenticate)|to\s+authenticate|authenticat(?:e|ion)\s+(?:is\s+)?required|not\s+authenticated|authentication\s+required|backend\s+(?:state\s+)?(?:is\s+)?needslogin)/i;

/** Classify CLI error text into a fixed, safe code. Never returns the input text. */
export function classifyTailscaleError(text) {
  const raw = isRecord(text)
    ? String(text.message || text.stderr || text.stdout || text.error || "")
    : String(text == null ? "" : text);
  const t = stripAnsi(raw);
  if (!t.trim()) return "unknown";
  if (ELEVATION_RE.test(t)) return "elevation_required";
  const urls = officialLoginUrls(t);
  if (urls.some(isFunnelApprovalUrl) || APPROVAL_RE.test(t)) return "approval_required";
  if (DAEMON_RE.test(t)) return "daemon_down";
  if (urls.length || LOGIN_RE.test(t)) return "needs_login";
  return "unknown";
}

function firstBoolean() {
  for (const value of arguments) {
    if (typeof value === "boolean") return value;
  }
  return null;
}

function firstDnsSuffix() {
  for (const value of arguments) {
    const n = normalizeDnsName(value);
    if (n) return n;
  }
  return "";
}

/** Normalize tailscale status --json; drop all peer/user/account fields. */
export function parseTailscaleStatus(stdout) {
  const out = {
    ok: false,
    backendState: "",
    dnsName: "",
    hostName: "",
    magicDnsSuffix: "",
    magicDnsEnabled: null,
    authUrl: "",
  };
  let data = null;
  if (isRecord(stdout)) {
    data = stdout;
  } else {
    const raw = stripAnsi(stdout == null ? "" : stdout).replace(/^\uFEFF/, "").trim();
    if (!raw) return out;
    try { data = JSON.parse(raw); } catch { return out; }
  }
  if (!isRecord(data)) return out;
  out.ok = true;
  out.backendState = safeToken(data.BackendState ?? data.backendState, 64);
  const self = isRecord(data.Self) ? data.Self : isRecord(data.self) ? data.self : {};
  const currentTailnet = isRecord(data.CurrentTailnet) ? data.CurrentTailnet : isRecord(data.currentTailnet) ? data.currentTailnet : {};
  const magicDns = isRecord(data.MagicDNS) ? data.MagicDNS : {};
  out.hostName = normalizeHostName(self.HostName ?? self.hostName);
  out.magicDnsSuffix = firstDnsSuffix(
    currentTailnet.MagicDNSSuffix ?? currentTailnet.magicDnsSuffix,
    data.MagicDNSSuffix ?? data.magicDnsSuffix,
    data.MagicDnsSuffix,
    magicDns.Suffix,
    magicDns.suffix,
    magicDns.Domain,
    magicDns.domain,
    typeof data.MagicDNS === "string" ? data.MagicDNS : "",
    currentTailnet.Name
  );
  out.magicDnsEnabled = firstBoolean(
    currentTailnet.MagicDNSEnabled ?? currentTailnet.magicDnsEnabled,
    data.MagicDNSEnabled ?? data.magicDnsEnabled,
    magicDns.Enabled,
    magicDns.enabled
  );
  let dnsName = normalizeDnsName(self.DNSName ?? self.dnsName) || normalizeDnsName(self.MagicDNSName ?? self.magicDNSName);
  if (!dnsName && out.hostName && out.magicDnsSuffix && out.magicDnsEnabled !== false) {
    const candidate = out.hostName.includes(".") ? out.hostName : out.hostName + "." + out.magicDnsSuffix;
    dnsName = normalizeDnsName(candidate);
  }
  out.dnsName = dnsName;
  const authUrls = officialLoginUrls(data.AuthURL);
  out.authUrl = authUrls.find((u) => !isFunnelApprovalUrl(u)) || "";
  return out;
}

function emptyFunnelStatus(ok) {
  return {
    ok,
    empty: true,
    mappings: [],
    byTarget: {},
    tcpPorts: [],
    foregroundTcpPorts: [],
    occupiedPorts: [],
  };
}

function parseHostPort(rawKey) {
  let s = cleanString(rawKey);
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = u.host;
    } catch { return null; }
  }
  const at = s.lastIndexOf(":");
  if (at <= 0) return null;
  const host = normalizeHostName(s.slice(0, at));
  const portText = s.slice(at + 1);
  if (!host || !/^[0-9]{1,5}$/.test(portText)) return null;
  const httpsPort = Number(portText);
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) return null;
  return { dnsName: host, httpsPort, key: host + ":" + httpsPort };
}

function parseTcpPort(rawKey) {
  const text = cleanString(String(rawKey));
  if (!/^[0-9]{1,5}$/.test(text)) return 0;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
}

function rootProxyTarget(webEntry) {
  if (!isRecord(webEntry) || !isRecord(webEntry.Handlers)) return "";
  const handler = webEntry.Handlers["/"];
  if (!isRecord(handler)) return "";
  const proxy = typeof handler.Proxy === "string" ? handler.Proxy : typeof handler.proxy === "string" ? handler.proxy : "";
  return normalizeProxyUrl(proxy);
}

/**
 * Normalize serve/funnel status JSON without throwing on null, empty, malformed or
 * unsupported-shaped output. Foreground is a map of sessions, each with its own
 * TCP/Web/AllowFunnel; such entries are retained as foreground:true so the caller
 * treats them as occupied instead of adopting someone else's session.
 */
export function parseTailscaleFunnelStatus(stdout) {
  let data = null;
  if (isRecord(stdout)) data = stdout;
  else {
    const raw = stripAnsi(stdout == null ? "" : stdout).replace(/^\uFEFF/, "").trim();
    if (!raw) return emptyFunnelStatus(false);
    try { data = JSON.parse(raw); } catch { return { ...emptyFunnelStatus(false), empty: false }; }
  }
  if (data === null) return emptyFunnelStatus(true);
  if (!isRecord(data)) return { ...emptyFunnelStatus(false), empty: false };

  const targets = {};
  const tcp = new Set();
  const foregroundTcp = new Set();

  function ensureMapping(parts) {
    let m = targets[parts.key];
    if (!m) {
      m = {
        key: parts.key,
        dnsName: parts.dnsName,
        httpsPort: parts.httpsPort,
        targetUrl: "",
        allowFunnel: false,
        foreground: false,
      };
      targets[parts.key] = m;
    }
    return m;
  }

  function addRoot(root, foreground) {
    if (!isRecord(root)) return;
    if (isRecord(root.TCP)) {
      for (const rawPort of Object.keys(root.TCP)) {
        const port = parseTcpPort(rawPort);
        if (!port) continue;
        (foreground ? foregroundTcp : tcp).add(port);
      }
    }
    if (isRecord(root.AllowFunnel)) {
      for (const [rawKey, value] of Object.entries(root.AllowFunnel)) {
        const parts = parseHostPort(rawKey);
        if (!parts) continue;
        const m = ensureMapping(parts);
        if (value === true || value === "true") m.allowFunnel = true;
        if (foreground) m.foreground = true;
      }
    }
    if (isRecord(root.Web)) {
      for (const [rawKey, entry] of Object.entries(root.Web)) {
        const parts = parseHostPort(rawKey);
        if (!parts) continue;
        const m = ensureMapping(parts);
        if (foreground) m.foreground = true;
        const target = rootProxyTarget(entry);
        if (target && !m.targetUrl) m.targetUrl = target;
      }
    }
  }

  addRoot(data, false);
  if (isRecord(data.Foreground)) {
    const fg = data.Foreground;
    if (isRecord(fg.TCP) || isRecord(fg.Web) || isRecord(fg.AllowFunnel)) addRoot(fg, true);
    for (const session of Object.values(fg)) {
      if (!isRecord(session)) continue;
      if (isRecord(session.TCP) || isRecord(session.Web) || isRecord(session.AllowFunnel)) addRoot(session, true);
    }
  }

  const mappings = Object.values(targets).sort((a, b) => a.key.localeCompare(b.key));
  const tcpPorts = Array.from(tcp).sort((a, b) => a - b);
  const foregroundTcpPorts = Array.from(foregroundTcp).sort((a, b) => a - b);
  const occupied = new Set([...tcpPorts, ...foregroundTcpPorts]);
  for (const m of mappings) occupied.add(m.httpsPort);
  return {
    ok: true,
    empty: mappings.length === 0 && tcpPorts.length === 0 && foregroundTcpPorts.length === 0,
    mappings,
    byTarget: targets,
    tcpPorts,
    foregroundTcpPorts,
    occupiedPorts: Array.from(occupied).sort((a, b) => a - b),
  };
}

function positiveTimeout(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : fallback;
}

/** Default runner: no shell, no visible console, finite timeout and bounded buffer. */
function defaultRunCli(exe, args, opts = {}) {
  const timeoutMs = positiveTimeout(opts.timeoutMs, TAILSCALE_START_TIMEOUT_MS);
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      {
        windowsHide: true,
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({
            ok: true,
            code: 0,
            stdout: String(stdout || "").trim(),
            stderr: String(stderr || "").trim(),
            timedOut: false,
            errorCode: "",
            error: "",
          });
          return;
        }
        resolve({
          ok: false,
          code: typeof err.code === "number" ? err.code : 1,
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
          timedOut: Boolean(err.killed),
          errorCode: typeof err.code === "string" ? err.code : "",
          error: String(err.message || err),
        });
      }
    );
  });
}

function normalizeCliResult(raw) {
  let r = raw;
  if (typeof raw === "string") r = { ok: true, code: 0, stdout: raw };
  else if (typeof raw === "boolean") r = { ok: raw };
  else if (!isRecord(raw)) r = {};
  const rawCode = r.code;
  const errorCode = cleanString(r.errorCode) || (typeof rawCode === "string" ? rawCode.trim() : "");
  let code = typeof rawCode === "number" && Number.isFinite(rawCode) ? rawCode : r.ok === false ? 1 : 0;
  if (errorCode && errorCode !== "0" && r.ok !== true) code = code || 1;
  const ok = typeof r.ok === "boolean" ? r.ok : code === 0 && !errorCode;
  const timedOut = Boolean(r.timedOut || r.killed || errorCode === "ETIMEDOUT");
  return {
    ok,
    code,
    stdout: String(r.stdout == null ? "" : r.stdout).trim(),
    stderr: String(r.stderr == null ? "" : r.stderr).trim(),
    timedOut,
    errorCode,
    error: String(r.error == null ? "" : r.error),
  };
}

async function invokeCli(ctx, args, timeoutMs) {
  try {
    const raw = await ctx.runCli(ctx.exe, args, { timeoutMs });
    return normalizeCliResult(raw);
  } catch (err) {
    const e = isRecord(err) ? err : {};
    return normalizeCliResult({
      ok: false,
      code: e.code == null ? 1 : e.code,
      stdout: e.stdout || "",
      stderr: e.stderr || (err && err.message ? err.message : String(err)),
      error: err && err.message ? err.message : String(err),
      timedOut: Boolean(e.timedOut || e.killed),
      errorCode: typeof e.code === "string" ? e.code : e.errorCode || "",
    });
  }
}

function resultText(r) {
  if (!isRecord(r)) return "";
  return stripAnsi([r.stderr, r.stdout, r.error].filter((v) => v != null && String(v).trim()).join("\n")).trim();
}

function looksLikeJsonBlob(value) {
  const t = stripAnsi(value).trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

function findJsonSegmentEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; continue; }
    if (ch === "{" || ch === "[") { stack.push(ch === "{" ? "}" : "]"); continue; }
    if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Never echo a whole or embedded structured status payload into lastError. */
function redactStructuredOutput(value) {
  const text = stripAnsi(value == null ? "" : value).trim();
  if (!text || looksLikeJsonBlob(text)) return "";
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const end = findJsonSegmentEnd(text, i);
      if (end > i) {
        try {
          JSON.parse(text.slice(i, end + 1));
          out += "[structured output omitted]";
          i = end;
          continue;
        } catch {}
      }
    }
    out += ch;
  }
  return out.trim();
}

function publicCliText(r, timeoutMs) {
  if (!isRecord(r)) return "Tailscale CLI returned an error.";
  const parts = [];
  for (const raw of [r.stderr, r.stdout, r.error]) {
    const t = redactStructuredOutput(raw);
    if (!t) continue;
    if (!parts.includes(t)) parts.push(t);
  }
  let text = parts.join("\n").trim();
  if (text.length > MAX_ERROR_CHARS) text = text.slice(0, MAX_ERROR_CHARS) + "...";
  if (text) return text;
  if (r.timedOut) return "Tailscale CLI timed out after " + timeoutMs + " ms.";
  if (r.code && r.code !== 0) return "Tailscale CLI exited with code " + r.code + ".";
  return "Tailscale CLI returned an error.";
}

function isMissingCliResult(r) {
  return Boolean(r && (r.errorCode === "ENOENT" || /\bENOENT\b/.test(resultText(r))));
}

function classifyCliResult(r) {
  return classifyTailscaleError(resultText(r));
}

function errorMessage(err) {
  const raw = err && err.message ? err.message : String(err);
  return stripAnsi(raw).replace(/\s+/g, " ").trim().slice(0, 500);
}

function isEnoentError(err) {
  return Boolean(err && (err.code === "ENOENT" || err.code === "ENOTDIR"));
}

function createContext(config, deps) {
  const c = isRecord(config) ? config : {};
  const d = isRecord(deps) ? deps : {};
  const readFile = typeof d.readFile === "function" ? d.readFile : (file) => fsp.readFile(file, "utf8");
  const writeFile = typeof d.writeFile === "function" ? d.writeFile : (file, data, options) => fsp.writeFile(file, data, options);
  const renameFile = typeof d.renameFile === "function" ? d.renameFile : typeof d.rename === "function" ? d.rename : (from, to) => fsp.rename(from, to);
  const mkdir = typeof d.mkdir === "function" ? d.mkdir : (dir) => fsp.mkdir(dir, { recursive: true });
  const removeFile = typeof d.removeFile === "function" ? d.removeFile : typeof d.unlink === "function" ? d.unlink : (file) => fsp.rm(file, { force: true });
  const chmod = typeof d.chmod === "function" ? d.chmod : (file, mode) => fsp.chmod(file, mode);
  const now = typeof d.now === "function" ? d.now : () => new Date();
  const runCli = typeof d.runCli === "function" ? d.runCli : defaultRunCli;
  const override = positiveTimeout(d.timeoutMs, 0);
  return {
    config: c,
    deps: d,
    exe: cleanString(c.tailscaleExe),
    runCli,
    readFile,
    writeFile,
    renameFile,
    mkdir,
    removeFile,
    chmod,
    now,
    statusTimeout: override || positiveTimeout(d.statusTimeoutMs, TAILSCALE_READ_TIMEOUT_MS),
    startTimeout: override || positiveTimeout(d.startTimeoutMs, TAILSCALE_START_TIMEOUT_MS),
    stopTimeout: override || positiveTimeout(d.stopTimeoutMs, TAILSCALE_STOP_TIMEOUT_MS),
  };
}

async function readOwnershipMarker(ctx) {
  const markerPath = tailscaleMarkerPath(ctx.config);
  const missing = { exists: false, valid: false, marker: null, error: "", markerPath };
  if (!markerPath) return missing;
  let raw;
  try {
    raw = await ctx.readFile(markerPath);
    if (raw == null) return missing;
  } catch (err) {
    if (isEnoentError(err)) return missing;
    return { exists: true, valid: false, marker: null, error: errorMessage(err), markerPath };
  }
  let data;
  try {
    const text = stripAnsi(String(raw)).replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("empty marker");
    data = JSON.parse(text);
  } catch {
    return { exists: true, valid: false, marker: null, error: "invalid JSON", markerPath };
  }
  if (!isRecord(data)) return { exists: true, valid: false, marker: null, error: "invalid marker", markerPath };
  return { exists: true, valid: true, marker: data, error: "", markerPath };
}

function stateForErrorKind(kind) {
  switch (kind) {
    case "missing": return "missing";
    case "approval_required": return "funnel_approval";
    case "needs_login": return "login";
    case "elevation_required": return "elevation_required";
    case "daemon_down": return "daemon_down";
    default: return "unknown";
  }
}

function inspectionBase(target) {
  return {
    state: "unknown",
    ready: false,
    ok: false,
    backendState: "",
    dnsName: target.dnsName,
    httpsPort: target.httpsPort,
    targetUrl: target.targetUrl,
    funnelActive: false,
    ownership: "down",
    conflict: false,
    approvalUrl: "",
    authUrl: "",
    errorKind: "unknown",
    reason: "",
    lastError: "",
  };
}

function settleInspection(base, state, patch = {}) {
  const out = { ...base, ...patch, state };
  out.ready = state === "ready";
  out.ok = out.ready;
  return out;
}

function inspectionFromCliError(base, result, kind, timeoutMs) {
  const state = stateForErrorKind(kind);
  const text = resultText(result);
  const patch = {
    errorKind: kind,
    reason: kind === "missing" ? "missing-cli" : "cli-" + kind,
    lastError: kind === "missing"
      ? "Tailscale CLI was not found. Install official Tailscale, sign in, then retry."
      : publicCliText(result, timeoutMs),
  };
  if (kind === "approval_required") patch.approvalUrl = extractApprovalUrl(text);
  if (kind === "needs_login") patch.authUrl = extractLoginUrl(text) || base.authUrl;
  return settleInspection(base, state, patch);
}

function looksUnsupportedCommand(text) {
  return /(?:unknown|unrecognized|unsupported|invalid)\s+(?:command|subcommand|flag)|unknown\s+flag|flag\s+provided\s+but\s+not\s+defined|unknown\s+shorthand\s+flag|incorrect\s+usage|not\s+supported[^\n]{0,40}json|does\s+not\s+support[^\n]{0,40}json|json[^\n]{0,40}not\s+supported/i.test(text);
}

function isEmptyConfigOutput(value) {
  const t = stripAnsi(value == null ? "" : value).trim();
  return !t || /^no\s+(?:serve|funnel)\s+config\b/i.test(t);
}

function funnelFailureFromResult(result, kind, timeoutMs, source) {
  const text = resultText(result);
  return {
    ok: false,
    kind,
    source,
    reason: "cli-" + kind,
    lastError: publicCliText(result, timeoutMs),
    approvalUrl: kind === "approval_required" ? extractApprovalUrl(text) : "",
    authUrl: kind === "needs_login" ? extractLoginUrl(text) : "",
  };
}

async function readFunnelStatus(ctx, timeoutMs) {
  const first = await invokeCli(ctx, ["funnel", "status", "--json"], timeoutMs);
  if (first.ok) {
    const parsed = parseTailscaleFunnelStatus(first.stdout);
    if (parsed.ok) return { ok: true, parsed, source: "funnel" };
  }
  if (!first.ok && isMissingCliResult(first)) {
    return funnelFailureFromResult(first, "missing", timeoutMs, "funnel");
  }
  const firstKind = first.ok ? "unknown" : classifyCliResult(first);
  const firstText = resultText(first);
  const firstEmpty = first.ok && isEmptyConfigOutput(first.stdout);
  const firstUnsupported = !first.ok && looksUnsupportedCommand(firstText);
  if (!first.ok && firstKind !== "unknown") {
    return funnelFailureFromResult(first, firstKind, timeoutMs, "funnel");
  }

  // Older Tailscale builds may not know "funnel status --json" or may print no JSON.
  // Only this read-only fallback is allowed; mutation commands are never retried.
  const second = await invokeCli(ctx, ["serve", "status", "--json"], timeoutMs);
  if (second.ok) {
    const parsed = parseTailscaleFunnelStatus(second.stdout);
    if (parsed.ok) return { ok: true, parsed, source: "serve" };
    if (firstEmpty && isEmptyConfigOutput(second.stdout)) {
      return { ok: true, parsed: emptyFunnelStatus(true), source: "serve" };
    }
    if (firstEmpty) return { ok: true, parsed: emptyFunnelStatus(true), source: "funnel" };
    return {
      ok: false,
      kind: "unknown",
      source: "serve",
      reason: "invalid-funnel-status-json",
      lastError: "Tailscale returned an unrecognized Funnel status response.",
      approvalUrl: "",
      authUrl: "",
    };
  }
  if (isMissingCliResult(second)) {
    return funnelFailureFromResult(second, "missing", timeoutMs, "serve");
  }
  const secondKind = classifyCliResult(second);
  if (secondKind !== "unknown") {
    return funnelFailureFromResult(second, secondKind, timeoutMs, "serve");
  }
  if (firstEmpty) return { ok: true, parsed: emptyFunnelStatus(true), source: "funnel" };
  if (first.ok) {
    return {
      ok: false,
      kind: "unknown",
      source: "serve",
      reason: "invalid-funnel-status-json",
      lastError: "Tailscale returned an unrecognized Funnel status response.",
      approvalUrl: "",
      authUrl: "",
    };
  }
  return {
    ok: false,
    kind: "unknown",
    source: "serve",
    reason: firstUnsupported ? "funnel-status-unsupported" : "invalid-funnel-status",
    lastError: publicCliText(second, timeoutMs) || publicCliText(first, timeoutMs),
    approvalUrl: "",
    authUrl: "",
  };
}

/** Internal probe returns the public inspection plus the normalized JSON it used. */
async function probeTailscale(ctx) {
  const requestedTarget = resolveTailscaleTarget(ctx.config);
  const base = inspectionBase(requestedTarget);
  if (!ctx.exe) {
    return {
      inspection: settleInspection(base, "missing", {
        errorKind: "missing",
        reason: "missing-cli",
        lastError: "Tailscale CLI was not found. Install official Tailscale, sign in, then retry.",
      }),
      target: requestedTarget,
      status: null,
      funnel: null,
      marker: null,
    };
  }
  const statusResult = await invokeCli(ctx, ["status", "--json"], ctx.statusTimeout);
  if (!statusResult.ok) {
    const kind = isMissingCliResult(statusResult) ? "missing" : classifyCliResult(statusResult);
    return {
      inspection: inspectionFromCliError(base, statusResult, kind, ctx.statusTimeout),
      target: requestedTarget,
      status: null,
      funnel: null,
      marker: null,
    };
  }
  const status = parseTailscaleStatus(statusResult.stdout);
  if (!status.ok) {
    return {
      inspection: settleInspection(base, "unknown", {
        errorKind: "unknown",
        reason: "invalid-status-json",
        lastError: "Tailscale returned an unrecognized status response.",
      }),
      target: requestedTarget,
      status: null,
      funnel: null,
      marker: null,
    };
  }
  base.backendState = status.backendState;
  base.authUrl = status.authUrl || "";
  if (status.backendState !== "Running") {
    return {
      inspection: settleInspection(base, "login", {
        errorKind: "needs_login",
        reason: "backend-not-running",
        authUrl: status.authUrl || extractLoginUrl(resultText(statusResult)),
        lastError: "Tailscale backend is not ready (BackendState: " + (status.backendState || "unknown") + "). Open Tailscale and complete sign-in.",
      }),
      target: requestedTarget,
      status,
      funnel: null,
      marker: null,
    };
  }
  const target = resolveTailscaleTarget(ctx.config, status.dnsName);
  base.dnsName = target.dnsName;
  base.httpsPort = target.httpsPort;
  base.targetUrl = target.targetUrl;
  if (!target.dnsName || !target.key) {
    const configuredHost = cleanString(ctx.config.tailscaleHostname) !== "";
    return {
      inspection: settleInspection(base, "funnel_approval", {
        errorKind: "approval_required",
        reason: configuredHost ? "invalid-hostname" : "dns-unavailable",
        lastError: configuredHost
          ? "The configured tailscaleHostname is not a valid *.ts.net hostname."
          : "Tailscale is online but no valid *.ts.net hostname is available. Enable MagicDNS and HTTPS certificates for the tailnet.",
      }),
      target,
      status,
      funnel: null,
      marker: null,
    };
  }
  const funnelResult = await readFunnelStatus(ctx, ctx.statusTimeout);
  if (!funnelResult.ok) {
    const kind = funnelResult.kind;
    const state = stateForErrorKind(kind);
    return {
      inspection: settleInspection(base, state, {
        errorKind: kind,
        reason: funnelResult.reason || "funnel-status-unavailable",
        approvalUrl: kind === "approval_required" ? funnelResult.approvalUrl || "" : "",
        authUrl: kind === "needs_login" ? funnelResult.authUrl || base.authUrl : base.authUrl,
        lastError: kind === "missing"
          ? "Tailscale CLI was not found. Install official Tailscale, sign in, then retry."
          : funnelResult.lastError || "Could not read the Tailscale Funnel status.",
      }),
      target,
      status,
      funnel: null,
      marker: null,
    };
  }
  const funnel = funnelResult.parsed;
  const mapping = Object.prototype.hasOwnProperty.call(funnel.byTarget, target.key) ? funnel.byTarget[target.key] : null;
  const activeTarget = Boolean(
    mapping && !mapping.foreground && mapping.targetUrl === target.targetUrl && mapping.allowFunnel === true
  );
  if (activeTarget) {
    const marker = await readOwnershipMarker(ctx);
    const owned = Boolean(marker.valid && isOwnedTailscaleMarker(marker.marker, target));
    return {
      inspection: settleInspection(base, "ready", {
        funnelActive: true,
        ownership: owned ? "owned" : "external",
        conflict: false,
        errorKind: "",
        reason: owned ? "owned-mapping" : "external-mapping",
        lastError: "",
      }),
      target,
      status,
      funnel,
      marker,
    };
  }
  if (funnel.occupiedPorts.includes(target.httpsPort) || mapping) {
    return {
      inspection: settleInspection(base, "conflict", {
        funnelActive: false,
        ownership: "down",
        conflict: true,
        errorKind: "conflict",
        reason: mapping && mapping.foreground ? "foreground-conflict" : "port-conflict",
        lastError: "Tailscale HTTPS port " + target.httpsPort + " is already in use by another mapping, a Serve-only mapping, or a foreground Serve session; refusing to overwrite it.",
      }),
      target,
      status,
      funnel,
      marker: null,
    };
  }
  return {
    inspection: settleInspection(base, "ready", {
      funnelActive: false,
      ownership: "down",
      conflict: false,
      errorKind: "",
      reason: "free",
      lastError: "",
    }),
    target,
    status,
    funnel,
    marker: null,
  };
}

/** Strictly read-only inspection. No write helper, spawn-window or browser is used. */
export async function inspectTailscale(config, deps = {}) {
  const probe = async () => {
    const ctx = createContext(config, deps);
    try {
      return (await probeTailscale(ctx)).inspection;
    } catch (err) {
      const target = resolveTailscaleTarget(ctx.config);
      return settleInspection(inspectionBase(target), "unknown", {
        errorKind: "unknown",
        reason: "inspect-exception",
        lastError: "Could not inspect Tailscale: " + errorMessage(err),
      });
    }
  };
  // Injected test/CLI dependencies bypass the shared cache; production uses keyed single-flight.
  if (canUseInspectCache(deps)) return sharedInspectionCache.run(inspectCacheKey(config), probe);
  return { ...(await probe()) };
}
function outcomeFromCliFailure(base, kind, result, timeoutMs) {
  const state = stateForErrorKind(kind);
  const text = resultText(result);
  const status = state === "unknown" ? "failed" : state;
  return {
    ...base,
    state,
    ready: false,
    ok: false,
    status,
    funnelActive: false,
    ownership: "down",
    conflict: false,
    errorKind: kind,
    reason: "cli-" + kind,
    approvalUrl: kind === "approval_required" ? extractApprovalUrl(text) : "",
    authUrl: kind === "needs_login" ? extractLoginUrl(text) || base.authUrl || "" : base.authUrl || "",
    lastError: kind === "missing"
      ? "Tailscale CLI was not found. Install official Tailscale, sign in, then retry."
      : publicCliText(result, timeoutMs),
  };
}

function looksLikeConflictError(text) {
  return /(?:port[^\n]{0,20})?already\s+(?:in\s+use|configured|exists|running|bound)|(?:is|are)\s+already\s+in\s+use|handler\s+(?:already\s+)?exists|would\s+overwrite|conflict(?:s|ing)?\s+(?:with|detected)|another\s+(?:handler|listener|service|mapping)|mapping\s+already|cannot\s+overwrite/i.test(text);
}

function conflictOutcome(base, reason, lastError) {
  return {
    ...base,
    state: "conflict",
    status: "conflict",
    ready: false,
    ok: false,
    funnelActive: false,
    ownership: "down",
    conflict: true,
    errorKind: "conflict",
    reason,
    approvalUrl: "",
    authUrl: base.authUrl || "",
    lastError,
  };
}

/**
 * Atomically persist the six-field ownership marker: write a same-directory temp
 * file with mode 0600, then rename it over tailscale-funnel.json. No secret ever
 * enters this file.
 */
async function writeOwnershipMarker(ctx, target) {
  const runtimeDir = cleanString(ctx.config.runtimeDir);
  const markerPath = tailscaleMarkerPath(ctx.config);
  if (!runtimeDir || !markerPath) throw new Error("runtimeDir is not configured");
  let rawNow;
  try { rawNow = ctx.now(); } catch { rawNow = new Date(); }
  const date = rawNow instanceof Date ? rawNow : new Date(rawNow);
  const createdAt = Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
  const marker = {
    owner: TAILSCALE_OWNER,
    dnsName: target.dnsName,
    httpsPort: target.httpsPort,
    targetUrl: target.targetUrl,
    createdByPlugin: true,
    createdAt,
  };
  const json = JSON.stringify(marker, null, 2) + "\n";
  const tmp = path.join(runtimeDir, "." + TAILSCALE_MARKER_FILE + "." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp");
  let renamed = false;
  try {
    await ctx.mkdir(runtimeDir, { recursive: true });
    await ctx.writeFile(tmp, json, { encoding: "utf8", mode: 0o600 });
    await ctx.renameFile(tmp, markerPath);
    renamed = true;
    try { await ctx.chmod(markerPath, 0o600); } catch {}
    return marker;
  } catch (err) {
    if (!renamed) {
      try { await ctx.removeFile(tmp); } catch {}
    }
    throw err;
  }
}

function cleanupMessage(cleanup) {
  if (cleanup.found) {
    return cleanup.cleared
      ? "The newly created Funnel mapping was revoked."
      : "The newly created Funnel mapping could not be confirmed revoked: " + (cleanup.error || "unknown cleanup error");
  }
  return cleanup.cleared
    ? "No matching plugin-created mapping remained to revoke."
    : "Could not inspect whether a mapping needed rollback: " + (cleanup.error || "unknown inspection error");
}

function mappingAt(funnel, target) {
  if (!funnel || !target || !target.key) return null;
  return Object.prototype.hasOwnProperty.call(funnel.byTarget, target.key) ? funnel.byTarget[target.key] : null;
}

function isOurBackgroundMapping(mapping, target) {
  return Boolean(mapping && !mapping.foreground && mapping.targetUrl === target.targetUrl);
}

/**
 * Roll back a mapping created by this start attempt. Only the exact target key and
 * exact background proxy target are eligible; a foreground or replaced mapping is
 * never touched. After off, re-read status until the mapping is observed gone.
 */
async function cleanupOwnedAttempt(ctx, target) {
  let probe;
  try { probe = await probeTailscale(ctx); } catch (err) {
    return { found: false, revoked: false, cleared: false, inspection: null, error: errorMessage(err) };
  }
  if (!probe.funnel) {
    return { found: false, revoked: false, cleared: false, inspection: probe.inspection, error: "Could not read Funnel status while checking for a mapping to roll back." };
  }
  let mapping = mappingAt(probe.funnel, target);
  if (!isOurBackgroundMapping(mapping, target)) {
    return { found: false, revoked: false, cleared: false, inspection: probe.inspection, error: "" };
  }
  let revoked = false;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const off = await invokeCli(ctx, ["funnel", "--https=" + target.httpsPort, "off"], ctx.stopTimeout);
    if (!off.ok) {
      lastError = publicCliText(off, ctx.stopTimeout);
      break;
    }
    revoked = true;
    try { probe = await probeTailscale(ctx); } catch (err) {
      lastError = errorMessage(err);
      break;
    }
    if (!probe.funnel) {
      lastError = "Could not verify that the newly created Funnel mapping was revoked.";
      break;
    }
    mapping = mappingAt(probe.funnel, target);
    if (!isOurBackgroundMapping(mapping, target)) {
      return { found: true, revoked: true, cleared: true, inspection: probe.inspection, error: "" };
    }
    lastError = "The Tailscale Funnel mapping is still present after the off command.";
  }
  return { found: true, revoked, cleared: false, inspection: probe.inspection, error: lastError || "The Tailscale Funnel mapping could not be revoked." };
}

/** Attach rollback evidence to a failed start outcome when a cleanup probe was useful. */
function withCleanupInfo(outcome, cleanup) {
  if (!cleanup) return outcome;
  if (cleanup.found) {
    return {
      ...outcome,
      rolledBack: cleanup.cleared,
      cleanupError: cleanup.cleared ? "" : cleanup.error || "The Tailscale Funnel mapping could not be revoked.",
    };
  }
  if (!cleanup.cleared) {
    return {
      ...outcome,
      rolledBack: false,
      cleanupError: cleanup.error || "Could not inspect whether a mapping needed rollback.",
    };
  }
  return outcome;
}

/**
 * Start (or adopt) the exact configured Tailscale Funnel target and return all
 * detail needed by the supervisor. No CLI process is kept alive: Funnel --bg
 * persists in tailscaled, never in this Node process.
 */
async function startTailscaleFunnelDetailedUncached(config, deps = {}) {
  const ctx = createContext(config, deps);
  let firstProbe;
  try { firstProbe = await probeTailscale(ctx); } catch (err) {
    const target = resolveTailscaleTarget(ctx.config);
    const base = inspectionBase(target);
    return {
      ...base,
      state: "unknown",
      ready: false,
      ok: false,
      status: "failed",
      errorKind: "unknown",
      reason: "inspect-exception",
      lastError: "Could not inspect Tailscale: " + errorMessage(err),
    };
  }
  const first = firstProbe.inspection;
  if (first.state === "ready" && first.funnelActive) {
    if (first.ownership === "owned") {
      return { ...first, status: "already-owned", ok: true, reason: "already-owned" };
    }
    return { ...first, status: "external", ok: true, reason: "external" };
  }
  if (first.state !== "ready") {
    return { ...first, status: first.state, ok: false };
  }
  const target = firstProbe.target;
  if (!tailscaleMarkerPath(ctx.config)) {
    return {
      ...first,
      state: "unknown",
      ready: false,
      ok: false,
      status: "failed",
      errorKind: "unknown",
      reason: "missing-runtime-dir",
      lastError: "runtimeDir is not configured; cannot persist the Tailscale ownership marker.",
    };
  }

  // A stale marker for another still-live mapping must not be overwritten: that
  // would lose the only proof needed to revoke the old mapping later.
  const priorMarker = await readOwnershipMarker(ctx);
  if (priorMarker.valid && priorMarker.marker.owner === TAILSCALE_OWNER && priorMarker.marker.createdByPlugin === true) {
    if (!isOwnedTailscaleMarker(priorMarker.marker, target)) {
      const oldPort = Number(priorMarker.marker.httpsPort);
      const oldHost = normalizeDnsName(priorMarker.marker.dnsName);
      const oldTargetUrl = normalizeProxyUrl(priorMarker.marker.targetUrl);
      const oldMapping = mappingAt(firstProbe.funnel, { key: oldHost && oldPort ? oldHost + ":" + oldPort : "" });
      if (oldMapping && !oldMapping.foreground && oldMapping.targetUrl === oldTargetUrl) {
        return conflictOutcome(
          first,
          "owned-mapping-elsewhere",
          "An ownership marker for a different Tailscale Funnel target is still live; stop that mapping before starting another one."
        );
      }
    }
  }

  const args = ["funnel", "--bg", "--https=" + target.httpsPort, target.targetUrl];
  const mutation = await invokeCli(ctx, args, ctx.startTimeout);
  if (!mutation.ok) {
    const text = resultText(mutation);
    const kind = isMissingCliResult(mutation) ? "missing" : classifyTailscaleError(text);
    if (kind === "unknown" && looksLikeConflictError(text)) {
      const cleanup = await cleanupOwnedAttempt(ctx, target);
      const base = cleanup.found ? cleanup.inspection || first : first;
      const out = conflictOutcome(base, "cli-conflict", publicCliText(mutation, ctx.startTimeout));
      if (cleanup.found) { out.rolledBack = cleanup.cleared; out.cleanupError = cleanup.error || ""; out.status = "failed"; out.errorKind = "unknown"; out.reason = "conflict-cleanup"; }
      return out;
    }
    const failed = outcomeFromCliFailure(first, kind, mutation, ctx.startTimeout);
    if (kind === "unknown" && mutation.timedOut) failed.reason = "start-timeout";
    if (mutation.timedOut && kind !== "missing") {
      const cleanup = await cleanupOwnedAttempt(ctx, target);
      return withCleanupInfo(failed, cleanup);
    }
    return failed;
  }

  let verifiedProbe;
  try { verifiedProbe = await probeTailscale(ctx); } catch (err) {
    const cleanup = await cleanupOwnedAttempt(ctx, target);
    const failed = {
      ...first,
      state: "unknown",
      ready: false,
      ok: false,
      status: "failed",
      errorKind: "unknown",
      reason: "verification-exception",
      lastError: "Could not verify Tailscale Funnel after the command: " + errorMessage(err),
    };
    return withCleanupInfo(failed, cleanup);
  }
  const verified = verifiedProbe.inspection;
  if (verified.state === "ready" && verified.funnelActive) {
    try {
      await writeOwnershipMarker(ctx, target);
    } catch (err) {
      const cleanup = await cleanupOwnedAttempt(ctx, target);
      const after = cleanup.inspection || verified;
      return {
        ...after,
        state: after.conflict ? "conflict" : "unknown",
        ready: false,
        status: "failed",
        ok: false,
        errorKind: "unknown",
        reason: "ownership-marker-write-failed",
        approvalUrl: "",
        authUrl: after.authUrl || "",
        lastError: "Could not persist the Tailscale ownership marker: " + errorMessage(err) + ". " + cleanupMessage(cleanup),
        rolledBack: cleanup.cleared,
        cleanupError: cleanup.cleared ? "" : cleanup.error || "The mapping could not be inspected for rollback.",
      };
    }
    return {
      ...verified,
      state: "ready",
      ready: true,
      ok: true,
      status: "started",
      funnelActive: true,
      ownership: "owned",
      conflict: false,
      errorKind: "",
      reason: "started",
      approvalUrl: "",
      authUrl: "",
      lastError: "",
    };
  }
  if (verified.state === "conflict") {
    const cleanup = await cleanupOwnedAttempt(ctx, target);
    if (cleanup.found) {
      const after = cleanup.inspection || verified;
      return {
        ...after,
        state: after.conflict ? "conflict" : "unknown",
        ready: false,
        status: "failed",
        ok: false,
        errorKind: "unknown",
        reason: "verification-conflict-cleanup",
        approvalUrl: "",
        authUrl: after.authUrl || "",
        lastError: "Tailscale Funnel verification found a conflicting mapping after the command; " +
          (cleanup.cleared ? "the newly created mapping was revoked." : "the cleanup could not confirm removal: " + (cleanup.error || "unknown cleanup error")),
        rolledBack: cleanup.cleared,
        cleanupError: cleanup.cleared ? "" : cleanup.error || "",
      };
    }
    return { ...verified, status: "conflict", ok: false };
  }
  if (verified.state !== "ready") {
    const cleanup = await cleanupOwnedAttempt(ctx, target);
    return withCleanupInfo({ ...verified, status: verified.state, ok: false }, cleanup);
  }

  const text = resultText(mutation);
  const kind = classifyTailscaleError(text);
  if (kind !== "unknown") {
    const state = stateForErrorKind(kind);
    const status = state === "unknown" ? "failed" : state;
    return {
      ...verified,
      state,
      ready: false,
      ok: false,
      status,
      funnelActive: false,
      ownership: "down",
      conflict: false,
      errorKind: kind,
      reason: "cli-" + kind,
      approvalUrl: kind === "approval_required" ? extractApprovalUrl(text) : "",
      authUrl: kind === "needs_login" ? extractLoginUrl(text) || verified.authUrl || "" : verified.authUrl || "",
      lastError: publicCliText(mutation, ctx.startTimeout),
    };
  }
  return {
    ...verified,
    state: "unknown",
    ready: false,
    ok: false,
    status: "failed",
    funnelActive: false,
    ownership: "down",
    conflict: false,
    errorKind: "unknown",
    reason: mutation.timedOut ? "start-timeout" : "verification-failed",
    approvalUrl: "",
    authUrl: "",
    lastError: mutation.timedOut
      ? publicCliText(mutation, ctx.startTimeout)
      : "Tailscale Funnel verification failed: the requested mapping is not active with AllowFunnel=true.",
  };
}

export async function startTailscaleFunnelDetailed(config, deps = {}) {
  invalidateTailscaleInspectCache();
  try {
    return await startTailscaleFunnelDetailedUncached(config, deps);
  } finally {
    // Invalidate both cached and still-in-flight pre-mutation probes on every exit.
    invalidateTailscaleInspectCache();
  }
}

/** Primary start API: status string by default; deps.detailed=true returns detail. */
export async function startTailscaleFunnel(config, deps = {}) {
  const outcome = await startTailscaleFunnelDetailed(config, deps);
  return isRecord(deps) && deps.detailed === true ? outcome : outcome.status;
}

function stopOutcome(base, status, patch = {}) {
  return {
    status,
    ok: status === "stopped" || status === "not-owned",
    revoked: false,
    markerRemoved: false,
    dnsName: "",
    httpsPort: null,
    targetUrl: "",
    ownership: "down",
    errorKind: "",
    reason: "",
    lastError: "",
    ...base,
    ...patch,
    status,
  };
}

/**
 * Stop only an owned marker's exact mapping. It first proves the live mapping still
 * equals the marker (same DNS name, HTTPS port, background target and no foreground
 * replacement). If absent, it merely removes the stale marker. If replaced, it never
 * calls off and discards only the obsolete marker. It never resets global Serve state.
 */
async function stopTailscaleFunnelDetailedUncached(config, deps = {}) {
  const ctx = createContext(config, deps);
  const markerPath = tailscaleMarkerPath(ctx.config);
  if (!markerPath) return stopOutcome(null, "not-owned", { reason: "no-marker" });
  const markerInfo = await readOwnershipMarker(ctx);
  if (!markerInfo.exists) return stopOutcome(null, "not-owned", { reason: "no-marker" });
  if (!markerInfo.valid) return stopOutcome(null, "not-owned", { reason: "invalid-marker" });
  const marker = markerInfo.marker;
  if (marker.owner !== TAILSCALE_OWNER || marker.createdByPlugin !== true) {
    return stopOutcome(null, "not-owned", { reason: "not-owned-marker" });
  }

  const port = Number(marker.httpsPort);
  const dnsName = normalizeDnsName(marker.dnsName);
  const targetUrl = normalizeProxyUrl(marker.targetUrl);
  const validTarget = Number.isInteger(port) && TAILSCALE_PORTS.includes(port) && isTailnetDnsName(dnsName) && /^http:\/\/127\.0\.0\.1:\d+$/.test(targetUrl);
  const identity = { dnsName, httpsPort: Number.isInteger(port) ? port : null, targetUrl };
  if (!validTarget) {
    return stopOutcome(identity, "failed", {
      errorKind: "unknown",
      reason: "invalid-marker",
      lastError: "The Tailscale ownership marker is incomplete or invalid; refusing to revoke any mapping.",
    });
  }
  if (!ctx.exe) {
    return stopOutcome(identity, "failed", {
      errorKind: "missing",
      reason: "missing-cli",
      lastError: "Tailscale CLI was not found. The ownership marker was kept for a later retry.",
    });
  }

  let probe;
  try { probe = await probeTailscale(ctx); } catch (err) {
    return stopOutcome(identity, "failed", {
      errorKind: "unknown",
      reason: "inspect-exception",
      lastError: "Could not verify the owned Tailscale mapping: " + errorMessage(err),
    });
  }
  if (!probe.funnel) {
    return stopOutcome(identity, "failed", {
      errorKind: probe.inspection.errorKind || "unknown",
      reason: probe.inspection.reason || "inspect-not-ready",
      lastError: probe.inspection.lastError || "Could not verify the owned Tailscale mapping; marker kept.",
    });
  }

  const target = { dnsName, httpsPort: port, targetUrl, key: dnsName + ":" + port };
  const mapping = mappingAt(probe.funnel, target);
  if (!isOurBackgroundMapping(mapping, target)) {
    const markerRemoved = await removeMarkerFile(ctx, markerPath);
    if (!markerRemoved) {
      return stopOutcome(identity, "failed", {
        errorKind: "unknown",
        reason: "marker-delete-failed",
        lastError: "The owned mapping was no longer present, but the obsolete ownership marker could not be removed.",
      });
    }
    if (!mapping || mapping.foreground || mapping.targetUrl !== targetUrl) {
      return stopOutcome(identity, "not-owned", {
        markerRemoved: true,
        reason: mapping ? "owned-mapping-replaced" : "already-absent",
      });
    }
    return stopOutcome(identity, "not-owned", { markerRemoved: true, reason: "already-absent" });
  }

  const off = await invokeCli(ctx, ["funnel", "--https=" + port, "off"], ctx.stopTimeout);
  if (!off.ok) {
    let kind = isMissingCliResult(off) ? "missing" : classifyCliResult(off);
    return stopOutcome(identity, "failed", {
      errorKind: kind,
      reason: "cli-" + kind,
      lastError: publicCliText(off, ctx.stopTimeout) + " The ownership marker was kept for a later retry.",
    });
  }
  const markerRemoved = await removeMarkerFile(ctx, markerPath);
  if (!markerRemoved) {
    return stopOutcome(identity, "failed", {
      revoked: true,
      errorKind: "unknown",
      reason: "marker-delete-failed",
      lastError: "The owned Funnel mapping was revoked, but its ownership marker could not be removed.",
    });
  }
  return stopOutcome(identity, "stopped", { revoked: true, markerRemoved: true, reason: "revoked" });
}

async function removeMarkerFile(ctx, markerPath) {
  try {
    await ctx.removeFile(markerPath);
    return true;
  } catch (err) {
    return isEnoentError(err);
  }
}

export async function stopTailscaleFunnelDetailed(config, deps = {}) {
  invalidateTailscaleInspectCache();
  try {
    return await stopTailscaleFunnelDetailedUncached(config, deps);
  } finally {
    // Invalidate both cached and still-in-flight pre-mutation probes on every exit.
    invalidateTailscaleInspectCache();
  }
}

/** Primary stop API: status string by default; deps.detailed=true returns detail. */
export async function stopTailscaleFunnel(config, deps = {}) {
  const outcome = await stopTailscaleFunnelDetailed(config, deps);
  return isRecord(deps) && deps.detailed === true ? outcome : outcome.status;
}
