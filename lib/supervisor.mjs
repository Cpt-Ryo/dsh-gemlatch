import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { exists, readText, parseCloudflaredProcessList, filterCloudflaredProcesses, TUNNEL_PROTOCOLS, resolvePublicOrigin } from "./config.mjs";
import { startProxy, LOG_ROTATE_MAX_BYTES } from "./proxy.mjs";
import { ensureCloudflaredProtocol } from "./bootstrap.mjs";
import { inspectTailscale, startTailscaleFunnelDetailed, stopTailscaleFunnelDetailed } from "./tailscale.mjs";
import { getTabHygieneState } from "./tab-hygiene.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

/** Exponential backoff for tunnel reconnects: 5s, 10s, 20s, 30s, then 60s cap. */
export const TUNNEL_RECONNECT_BACKOFF_MS = Object.freeze([5000, 10000, 20000, 30000, 60000]);

/** Delay before the Nth consecutive cloudflared reconnect attempt. */
export function tunnelReconnectDelay(attempt) {
  const n = Number(attempt);
  const k = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  return TUNNEL_RECONNECT_BACKOFF_MS[Math.min(k, TUNNEL_RECONNECT_BACKOFF_MS.length) - 1];
}

/** Only abnormal exits of local processes consume this crash budget (tunnel reconnects never do). */
export function canRestartLocalProcess(localCrashRestarts, watchdogMaxRestarts) {
  const max = Number(watchdogMaxRestarts);
  if (!Number.isFinite(max) || max <= 0) return false;
  const used = Number(localCrashRestarts);
  const normalized = Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
  return normalized < Math.floor(max);
}

function childEnv() {
  const home = os.homedir();
  return { ...process.env, USERPROFILE: process.env.USERPROFILE || home, HOME: process.env.HOME || home };
}

export function portOpen(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve(v);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function localJsonGet(port, pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if (res.statusCode !== 200) return finish(null);
        try { finish(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { finish(null); }
      });
    });
    req.on("timeout", () => { req.destroy(); finish(null); });
    req.on("error", () => finish(null));
  });
}

function normalizeDirectory(value) {
  let s = String(value || "").trim();
  // Rust's canonicalize() may return extended-length paths (\\?\D:\dir). Strip the
  // prefix before comparing so they match gemlatch /health's ordinary root.
  if (/^\\\\\?\\UNC\\/i.test(s)) s = "\\\\" + s.slice(8);
  else if (s.startsWith("\\\\?\\")) s = s.slice(4);
  try { return path.resolve(s).toLowerCase(); } catch { return s.toLowerCase(); }
}

export function sameDirectory(a, b) {
  if (!a || !b) return false;
  return normalizeDirectory(a) === normalizeDirectory(b);
}

function localHttpStatus(port, method, pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, timeout: timeoutMs }, (res) => {
      res.resume();
      res.on("end", () => finish(res.statusCode || 0));
    });
    req.on("timeout", () => { req.destroy(); finish(0); });
    req.on("error", () => finish(0));
    req.end();
  });
}

export const HEALTHY_COMPONENT_STATES = new Set(["started", "already-owned", "external"]);

export function isStartResultOk(result, config) {
  if (!result || result.busy === true) return false;
  if (!HEALTHY_COMPONENT_STATES.has(result.gateway)) return false;
  if (!HEALTHY_COMPONENT_STATES.has(result.proxy)) return false;
  if (config && config.enableTunnel && !HEALTHY_COMPONENT_STATES.has(result.tunnel)) return false;
  return true;
}

// A port is only "ours" when its service identity matches this workspace and this proxy->gateway pair.
// A random unrelated program listening on 3006/3007 must never be reported as external GemLatch.
export async function gatewayPortIsOurs(config) {
  const j = await localJsonGet(config.gatewayPort, "/health");
  if (!(j && j.status === "ok" && j.delegate === true && sameDirectory(j.root, config.workspace))) return false;
  // /health does not expose a key id. Prove the gateway accepts this plugin's key:
  // gemlatch answers HEAD on a valid keyed path with 405 (or 200 on newer builds),
  // while an incorrect key is 404. A same-workspace gateway with another secret is
  // therefore not treated as ours.
  const key = readText(config.keyFile);
  if (!key) return false;
  const status = await localHttpStatus(config.gatewayPort, "HEAD", "/mcp/" + encodeURIComponent(key));
  return status === 200 || status === 405;
}

export async function proxyPortIsOurs(config) {
  const j = await localJsonGet(config.proxyPort, "/_proxy/stats");
  if (!(j && j.preserveAnnotations === true && Number(j.port) === Number(config.proxyPort) && Number(j.targetPort) === Number(config.gatewayPort))) return false;
  const key = readText(config.keyFile);
  if (!key) return false;
  const status = await localHttpStatus(config.proxyPort, "HEAD", "/mcp/" + encodeURIComponent(key));
  return status === 200;
}

function execCmd(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
      });
    });
  });
}

async function imageNameOf(pid) {
  const r = await execCmd("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
  if (!r.ok) return "";
  const first = r.stdout.split(/\r?\n/).filter(Boolean)[0] || "";
  const m = /^"([^"]+)"/.exec(first);
  return m ? m[1].toLowerCase() : "";
}

// The state file can still mention processes this live instance owns (for example
// after a settings-triggered start while the old stack is healthy). Never reap those.
export function staleProcessEntries(list, activePids = []) {
  const active = new Set();
  for (const p of activePids || []) {
    const n = Number(p);
    if (Number.isInteger(n) && n > 0) active.add(n);
  }
  return (Array.isArray(list) ? list : []).filter((item) => {
    if (!item || !item.image) return false;
    const pid = Number(item.pid);
    return Number.isInteger(pid) && pid > 0 && !active.has(pid);
  });
}

export async function listCloudflaredProcesses(config) {
  const psCmd = `Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`;
  const r = await execCmd("powershell.exe", ["-NoProfile", "-Command", psCmd], 10000);
  if (!r.ok || !r.stdout) return [];
  return filterCloudflaredProcesses(parseCloudflaredProcessList(r.stdout), config);
}

async function findExistingCloudflared(config) {
  return (await listCloudflaredProcesses(config)).map((row) => row.pid);
}

export class GemLatchSupervisor {
  constructor(config) {
    this.config = config;
    this.proxy = null;
    this.gateway = null;
    this.tunnel = null;
    // Tailscale Funnel is a node-level CLI state, never a child process. Keep only
    // non-secret ownership metadata; never put tailscaled into this.tunnel.
    this.tailscaleFunnel = null;
    this.tailscaleInspect = null;
    this.tailscaleDnsName = "";
    this.activeTunnelProvider = "";
    this.external = new Set();
    this.startedAt = null;
    this.lastError = null;
    this.busy = false;
    this.watchdogTimer = null;
    this.tunnelRetryTimer = null;
    // Two independent budgets: local process crashes vs. tunnel network reconnects.
    this.localCrashRestarts = 0;
    this.tunnelReconnects = 0;
    this.tunnelBackoffMs = 0;
    this.tunnelNextRetryAt = 0;
    this.opChain = Promise.resolve();
    this.lastTunnelProtocol = "";
    this.tunnelWarning = "";
    this.lastGeminiReason = "";
  }

  // Serialize start/stop/watchdog operations: a watcher stop must wait for a start
  // to settle, and a start queued during stop must run only after the kill completes.
  _enqueue(operation) {
    const run = this.opChain.then(operation);
    this.opChain = run.then(() => undefined, () => undefined);
    return run;
  }

  // Derived from the live config so a settings-form change of logDir/runtimeDir
  // takes effect after the in-place volatile refresh.
  get logPath() {
    return path.join(this.config.logDir, "gemlatch-suite.log");
  }

  get statePath() {
    return path.join(this.config.runtimeDir, "suite-state.json");
  }

  /** Rotate gemlatch-suite.log safely before spawning child processes that hold its fd. */
  _rotateLogIfOversized(maxBytes = LOG_ROTATE_MAX_BYTES) {
    if (this.gateway || this.tunnel) return false;
    try {
      const st = fs.statSync(this.logPath);
      if (st.isFile() && st.size > maxBytes) {
        const rotated = this.logPath + ".1";
        fs.rmSync(rotated, { force: true });
        fs.renameSync(this.logPath, rotated);
        return true;
      }
    } catch {}
    return false;
  }

  log(message, extra = {}) {
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      fs.appendFileSync(
        this.logPath,
        JSON.stringify({ t: new Date().toISOString(), message, ...extra }) + "\n"
      );
    } catch {}
  }

  endpoint() {
    const key = readText(this.config.keyFile);
    if (!key) return "";
    if (!this.config.enableTunnel) return `http://127.0.0.1:${this.config.proxyPort}/mcp/${key}`;
    const origin = resolvePublicOrigin(this.config, { tailscaleDnsName: this.tailscaleDnsName });
    return origin ? `${origin}/mcp/${key}` : "";
  }

  tunnelProvider() {
    if (!this.config.enableTunnel) return "none";
    return this.config.effectiveTunnelProvider || (this.config.hostname || this.config.tunnelId ? "cloudflare" : "tailscale");
  }

  _tailscaleHostForProxy() {
    return this.config.tailscaleHostname || this.tailscaleDnsName || (this.tailscaleInspect && this.tailscaleInspect.dnsName) || "";
  }

  maskedEndpoint() {
    const full = this.endpoint();
    if (!full) return "";
    const at = full.indexOf("/mcp/");
    if (at < 0) return "[redacted endpoint]";
    const key = full.slice(at + 5);
    return full.slice(0, at + 5) + key.slice(0, 4) + "...(" + key.length + "B)";
  }

  spawnChild(label, file, args, cwd) {
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    let fd = null;
    try {
      fd = fs.openSync(this.logPath, "a");
    } catch {}
    const child = spawn(file, args, {
      cwd: cwd || path.dirname(file),
      windowsHide: true,
      env: childEnv(),
      stdio: ["ignore", fd === null ? "ignore" : fd, fd === null ? "ignore" : fd],
    });
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    const entry = { label, pid: child.pid, proc: child, startedAt: new Date().toISOString() };
    child.on("error", (err) => this.log("child-error", { label, pid: child.pid, err: String(err) }));
    child.on("exit", (code, signal) => {
      this.log("child-exit", { label, pid: child.pid, code, signal });
      if (this.gateway && this.gateway.pid === child.pid) this.gateway = null;
      if (this.tunnel && this.tunnel.pid === child.pid) this.tunnel = null;
    });
    return entry;
  }

  async reapStale() {
    const raw = readText(this.statePath);
    if (!raw) return [];
    let saved = null;
    try {
      saved = JSON.parse(raw);
    } catch {}
    const killed = [];
    const list = saved && Array.isArray(saved.processes) ? saved.processes : [];
    const livePids = [this.gateway && this.gateway.pid, this.tunnel && this.tunnel.pid];
    for (const item of staleProcessEntries(list, livePids)) {
      const img = await imageNameOf(item.pid);
      if (img && img === String(item.image).toLowerCase()) {
        await this._killPid(item.pid);
        killed.push({ pid: item.pid, image: img });
      }
    }
    if (!this.gateway && !this.tunnel) {
      try {
        fs.rmSync(this.statePath, { force: true });
      } catch {}
    }
    if (killed.length) this.log("reaped-stale", { killed });
    return killed;
  }

  _portOpen(port, timeoutMs = 800) {
    return portOpen(port, timeoutMs);
  }

  _gatewayPortIsOurs() {
    return gatewayPortIsOurs(this.config);
  }

  _proxyPortIsOurs() {
    return proxyPortIsOurs(this.config);
  }

  _killPid(pid) {
    return execCmd("taskkill", ["/PID", String(pid), "/T", "/F"]);
  }

  async _probeCdp() {
    const r = await execCmd(this.config.gemlatchExe, ["task", "probe-cdp", "--cdp-port", String(this.config.cdpPort)], 10000);
    if (!r.ok) return null;
    try {
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  }

  writeState() {
    const processes = [];
    if (this.gateway) {
      processes.push({ label: "gateway", pid: this.gateway.pid, image: "gemlatch.exe" });
    }
    if (this.tunnel) {
      processes.push({ label: "tunnel", pid: this.tunnel.pid, image: "cloudflared.exe" });
    }
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      fs.writeFileSync(
        this.statePath,
        JSON.stringify(
          {
            ownerPid: process.pid,
            startedAt: this.startedAt,
            proxyPort: this.config.proxyPort,
            gatewayPort: this.config.gatewayPort,
            processes,
          },
          null,
          2
        )
      );
    } catch (err) {
      this.log("state-write-error", { err: String(err) });
    }
  }

  async startGateway() {
    if (!exists(this.config.gemlatchExe)) {
      this.lastError = `Missing gemlatch.exe at ${this.config.gemlatchExe}`;
      return "missing";
    }
    if (!exists(this.config.workspace)) {
      this.lastError = `Workspace does not exist: ${this.config.workspace}`;
      return "missing-workspace";
    }
    const args = [
      "--root",
      this.config.workspace,
      "--host",
      "127.0.0.1",
      "--port",
      String(this.config.gatewayPort),
      "--allowlist",
      this.config.allowlistPath,
      "--key-file",
      this.config.keyFile,
      "--enable-delegate",
    ];
    this.gateway = this.spawnChild("gateway", this.config.gemlatchExe, args, this.config.workspace);
    for (let i = 0; i < 75; i += 1) {
      if (await portOpen(this.config.gatewayPort)) return "started";
      if (!this.gateway) return "exited";
      await sleep(200);
    }
    this.lastError = `Gateway failed to bind port ${this.config.gatewayPort} within 15s`;
    // Do not leave a slow/hung child behind: it would keep the port bound and turn
    // later attempts into misleading port conflicts.
    const stuck = this.gateway;
    if (stuck) {
      if (stuck.pid) await this._killPid(stuck.pid);
      if (this.gateway === stuck) this.gateway = null;
    }
    return "timeout";
  }

  async startProxyServer() {
    try {
      this.proxy = await startProxy({
        port: this.config.proxyPort,
        targetPort: this.config.gatewayPort,
        keyFile: this.config.keyFile,
        runtimeDir: this.config.runtimeDir,
        logPath: path.join(this.config.logDir, "proxy.log"),
        ssePingMs: this.config.ssePingMs,
        sseCloseMs: this.config.sseCloseMs,
        allowedHosts: (() => {
          if (!this.config.enableTunnel) return [];
          const provider = this.tunnelProvider();
          if (provider === "cloudflare") return this.config.hostname ? [this.config.hostname] : [];
          if (provider === "tailscale") {
            const host = this._tailscaleHostForProxy();
            // Never fall back to the legacy empty-list (no Host validation) for Tailscale.
            return host ? [host, `${host}:${this.config.tailscalePort}`] : ["tailscale-host-unresolved.invalid"];
          }
          return [];
        })(),
      });
      return "started";
    } catch (err) {
      this.lastError = `Proxy failed: ${String(err && err.message ? err.message : err)}`;
      return "failed";
    }
  }

  tunnelTransportPath() {
    return path.join(this.config.runtimeDir, "tunnel-transport.json");
  }

  /** Last transport that actually registered a tunnel on this machine. */
  cachedTunnelProtocol() {
    const raw = readText(this.tunnelTransportPath());
    if (!raw) return "";
    try {
      const parsed = JSON.parse(raw);
      const value = String(parsed && parsed.protocol ? parsed.protocol : "");
      return TUNNEL_PROTOCOLS.includes(value) && value !== "auto" ? value : "";
    } catch {
      return "";
    }
  }

  rememberTunnelProtocol(protocol, reason) {
    try {
      fs.mkdirSync(this.config.runtimeDir, { recursive: true });
      fs.writeFileSync(
        this.tunnelTransportPath(),
        JSON.stringify({ protocol, reason, at: new Date().toISOString() }, null, 2),
        { mode: 0o600 }
      );
    } catch (err) {
      this.log("tunnel-transport-cache-error", { err: String(err) });
    }
  }

  _logOffset() {
    try {
      return fs.statSync(this.logPath).size;
    } catch {
      return 0;
    }
  }

  _logSlice(offset) {
    try {
      const size = fs.statSync(this.logPath).size;
      if (size <= offset) return "";
      const from = Math.max(offset, size - 65536);
      const len = size - from;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(this.logPath, "r");
      try {
        fs.readSync(fd, buf, 0, len, from);
      } finally {
        fs.closeSync(fd);
      }
      return buf.toString("utf8");
    } catch {
      return "";
    }
  }

  /**
   * Watch the child's own log for the moment the tunnel is really up. "process started"
   * is not enough: when the QUIC transport is blocked, cloudflared keeps retrying
   * dialling UDP 7844 forever while the public hostname silently 530s.
   */
  async _observeTunnelStartup(offset, opts = {}) {
    const totalMs = Number(opts.totalMs) > 0 ? Number(opts.totalMs) : 15000;
    const quicGraceMs = Number(opts.quicGraceMs) > 0 ? Number(opts.quicGraceMs) : 4000;
    const started = Date.now();
    let quicSeenAt = 0;
    while (Date.now() - started < totalMs) {
      const text = this._logSlice(offset);
      if (/Registered tunnel connection/i.test(text)) {
        return { ok: true, reason: "registered", text, elapsedMs: Date.now() - started };
      }
      if (!this.tunnel) return { ok: false, reason: "exited", text };
      if (!quicSeenAt && /Failed to dial a quic connection/i.test(text)) quicSeenAt = Date.now();
      if (quicSeenAt && Date.now() - quicSeenAt >= quicGraceMs) {
        return { ok: false, reason: "quic-blocked", text };
      }
      await sleep(300);
    }
    return { ok: false, reason: "timeout", text: this._logSlice(offset) };
  }

  async startTunnel() {
    if (!this.config.enableTunnel) return "disabled";
    if (this.tunnelProvider() === "tailscale") return this.startTailscaleTunnel();
    this.activeTunnelProvider = "cloudflare";
    const existing = await findExistingCloudflared(this.config);
    if (existing.length > 0) {
      this.external.add("tunnel");
      return "external";
    }
    if (!exists(this.config.cloudflaredExe)) {
      this.lastError = `Missing cloudflared.exe at ${this.config.cloudflaredExe}`;
      return "missing";
    }
    if (!exists(this.config.cloudflaredConfig)) {
      this.lastError = `Missing cloudflared config at ${this.config.cloudflaredConfig}`;
      return "missing-config";
    }
    const args = [
      "tunnel",
      "--config",
      this.config.cloudflaredConfig,
      "run",
      this.config.tunnelId || this.config.tunnelName,
    ];

    // Transport: honour an explicit setting, otherwise reuse whatever last worked here
    // and let the observer below fall back to HTTP/2 when QUIC cannot get out.
    const requested = this.config.tunnelProtocol || "auto";
    const cached = requested === "auto" ? this.cachedTunnelProtocol() : "";
    const protocol = requested === "auto" ? cached : requested;
    if (protocol) {
      const applied = ensureCloudflaredProtocol(this.config, protocol);
      if (applied.changed) {
        this.log("tunnel-protocol-written", {
          protocol,
          source: cached ? "cache" : "config",
          previous: applied.previous || "",
        });
      }
    }

    const offset = this._logOffset();
    this.tunnel = this.spawnChild("tunnel", this.config.cloudflaredExe, args);
    const first = await this._observeTunnelStartup(offset, { totalMs: 15000, quicGraceMs: 4000 });
    if (first.ok) {
      this.lastTunnelProtocol = protocol || "auto";
      this.tunnelWarning = "";
      this.log("tunnel-up", { protocol: this.lastTunnelProtocol, elapsedMs: first.elapsedMs });
      return "started";
    }

    const quicBlocked = first.reason === "quic-blocked" || /Failed to dial a quic connection/i.test(first.text || "");
    if (requested === "auto" && quicBlocked && protocol !== "http2") {
      if (this.tunnel && this.tunnel.pid) await this._killPid(this.tunnel.pid);
      this.tunnel = null;
      const written = ensureCloudflaredProtocol(this.config, "http2");
      this.rememberTunnelProtocol("http2", "quic-blocked");
      this.log("tunnel-transport-fallback", {
        from: protocol || "auto",
        to: "http2",
        changed: Boolean(written.changed),
      });
      const retryOffset = this._logOffset();
      this.tunnel = this.spawnChild("tunnel", this.config.cloudflaredExe, args);
      const second = await this._observeTunnelStartup(retryOffset, { totalMs: 15000, quicGraceMs: 8000 });
      if (second.ok) {
        this.lastTunnelProtocol = "http2";
        this.tunnelWarning = "";
        this.log("tunnel-up", { protocol: "http2", elapsedMs: second.elapsedMs, recoveredFrom: first.reason });
        return "started";
      }
      if (!this.tunnel) {
        this.lastTunnelProtocol = "http2";
        this.lastError = "cloudflared exited after the HTTP/2 fallback; check " + this.logPath;
        return "exited";
      }
      this.lastTunnelProtocol = "http2";
      this.tunnelWarning = second.reason;
      this.lastError =
        "cloudflared is running but never registered a tunnel connection (HTTP/2 fallback: " +
        second.reason +
        "). Check " +
        this.logPath;
      this.log("tunnel-pending", { protocol: "http2", reason: second.reason });
      return "started";
    }

    if (!this.tunnel) {
      this.lastError =
        first.reason === "exited"
          ? "cloudflared exited immediately; check " + this.logPath
          : "cloudflared exited before registering a tunnel connection (" + first.reason + ")";
      return "exited";
    }
    // Alive but not registered yet: keep the stack up and let the watchdog/doctor report
    // it, instead of tearing everything down on a slow edge network.
    this.tunnelWarning = first.reason;
    this.log("tunnel-pending", { protocol: this.lastTunnelProtocol || "auto", reason: first.reason });
    return "started";
  }

  /** Attach or create only our marked Tailscale Funnel; never touch tailscaled or unowned Serve rules. */
  async startTailscaleTunnel() {
    this.activeTunnelProvider = "tailscale";
    let info = null;
    try {
      info = await startTailscaleFunnelDetailed(this.config);
    } catch (err) {
      this.lastError = "Tailscale Funnel failed: " + String(err && err.message ? err.message : err);
      return "failed";
    }
    const status = info && info.status ? info.status : "failed";
    if (status === "started" || status === "already-owned" || status === "external") {
      const dnsName = String(info.dnsName || this.config.tailscaleHostname || this.tailscaleDnsName || "");
      if (dnsName) this.tailscaleDnsName = dnsName;
      this.tailscaleFunnel = {
        ownership: status === "external" ? "external" : "owned",
        dnsName,
        httpsPort: Number(info.httpsPort || this.config.tailscalePort || 443),
        targetUrl: String(info.targetUrl || `http://127.0.0.1:${this.config.proxyPort}`),
        funnelActive: true,
        attachedAt: new Date().toISOString(),
      };
      this.tailscaleInspect = info;
      if (status !== "external") {
        this.lastError = null;
        this.tunnelWarning = status === "started" ? "" : this.tunnelWarning || "";
      }
      this.log("tailscale-funnel-" + status, { dnsName, httpsPort: this.tailscaleFunnel.httpsPort, ownership: this.tailscaleFunnel.ownership });
      return status;
    }
    this.tailscaleInspect = info || null;
    if (info && info.dnsName) this.tailscaleDnsName = info.dnsName;
    this.tailscaleFunnel = null;
    this.lastError = (info && (info.lastError || info.error)) || ("Tailscale Funnel state: " + status);
    this.log("tailscale-funnel-not-ready", { status, errorKind: info && info.errorKind || "", dnsName: info && info.dnsName || "" });
    return status;
  }

  /** Read-only provider probe used by watchdog and status-like display. */
  async refreshTailscaleInspect() {
    try {
      const info = await inspectTailscale(this.config);
      this.tailscaleInspect = info || null;
      if (info && info.dnsName) this.tailscaleDnsName = info.dnsName;
      return info;
    } catch (err) {
      this.log("tailscale-inspect-error", { err: String(err && err.message ? err.message : err) });
      return null;
    }
  }

  _tunnelMissingForWatchdog() {
    if (!this.config.enableTunnel || !this.startedAt) return false;
    if (this.tunnelProvider() === "tailscale") return !this.tailscaleFunnel;
    return Boolean(this.proxy || this.external.has("proxy")) && !this.tunnel && !this.external.has("tunnel");
  }

  /** Wait until the Gemini page reports a usable input box (fresh Edge launch can take several seconds). */
  async waitGeminiReady(timeoutMs = 60000, opts = {}) {
    this.lastGeminiReason = "";
    if (!(await this._portOpen(this.config.cdpPort))) {
      this.lastGeminiReason = "cdp-down";
      return false;
    }
    const maxNotLoggedIn = Number.isInteger(opts.notLoggedInGraceProbes) ? opts.notLoggedInGraceProbes : 3;
    const pollIntervalMs = Number.isInteger(opts.pollIntervalMs) && opts.pollIntervalMs > 0 ? opts.pollIntervalMs : 1000;
    const deadline = Date.now() + timeoutMs;
    let notLoggedInCount = 0;
    do {
      if (!(await this._portOpen(this.config.cdpPort))) {
        this.lastGeminiReason = "cdp-down";
        return false;
      }
      const j = await this._probeCdp();
      if (j && j.ok && j.probe) {
        if (j.probe.logged_in && j.probe.input_ready) {
          this.lastGeminiReason = "";
          return true;
        }
        if (j.probe.logged_in === false) {
          const url = String(j.probe.url || j.probe.page_url || "");
          if (/accounts\.google\.com|\/signin\b/i.test(url)) {
            this.lastGeminiReason = "signed-out";
            return false;
          }
          notLoggedInCount += 1;
          this.lastGeminiReason = "not-logged-in";
          if (notLoggedInCount >= maxNotLoggedIn) return false;
        } else {
          notLoggedInCount = 0;
          this.lastGeminiReason = j.probe.input_ready ? "input-not-ready" : "page-loading";
        }
      } else {
        // A closed or navigated-away Gemini tab is normal in headless mode: reopen one.
        await this._ensureGeminiTab();
        this.lastGeminiReason = "no-gemini-target";
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    if (!this.lastGeminiReason) this.lastGeminiReason = "timeout";
    return false;
  }

  browserLaunchArgs(forceVisible = false) {
    const mode = forceVisible ? "visible" : this.config.browserMode || "headless";
    // T9 opt-in: park a headed window just outside the desktop instead of minimizing it.
    // Chromium then still believes it is foreground and keeps timers/rendering alive.
    // Headless needs none of this, and forceVisible must actually be visible.
    const offscreen = !forceVisible && mode !== "headless" && this.config.offscreenBrowserWindow === true;
    const args = [
      "--remote-debugging-port=" + this.config.cdpPort,
      "--user-data-dir=" + this.config.browserProfileDir,
    ];
    if (mode === "headless") {
      args.push(
        "--headless=new",
        "--disable-blink-features=AutomationControlled",
        "--disable-gpu",
        "--window-size=1440,900",
        "--no-first-run",
        "--no-default-browser-check"
      );
    } else if (offscreen) {
      // Offscreen-but-active (T9): no --start-minimized, no CDP minimize; the window
      // sits at -32000,-32000 and every background-throttling switch is disabled.
      args.push(
        "--window-position=-32000,-32000",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "--disable-features=CalculateNativeWinOcclusion",
        "--no-first-run",
        "--no-default-browser-check"
      );
    } else if (mode === "background") {
      // Headed but minimized: keeps Google's automation heuristics calm while staying
      // out of the user's way. The CDP minimize below is the second half of the trick.
      args.push(
        "--start-minimized",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-features=CalculateNativeWinOcclusion",
        "--no-first-run",
        "--no-default-browser-check"
      );
    }
    args.push("https://gemini.google.com/app");
    return { mode, args, offscreen };
  }

  /**
   * Launch (or reuse) the debugging browser in the configured mode.
   * forceVisible is used when a permission card has to be clicked by the user.
   */
  async ensureBrowserCdp(forceVisible = false) {
    const plan = this.browserLaunchArgs(forceVisible);
    if (await this._portOpen(this.config.cdpPort)) {
      if (forceVisible && plan.mode !== "headless") await this.bringBrowserToFront();
      return "already-open";
    }
    if (!this.config.browserExe || !exists(this.config.browserExe)) return "missing-browser";
    this.log("browser-launch", { mode: plan.mode, offscreen: plan.offscreen });
    spawn(this.config.browserExe, plan.args, {
      detached: true,
      windowsHide: plan.mode !== "visible",
      stdio: "ignore",
    }).unref();
    for (let i = 0; i < 50; i += 1) {
      if (await this._portOpen(this.config.cdpPort)) {
        if (plan.mode === "background" && !plan.offscreen) await this._minimizeBrowserWindow();
        return "launched";
      }
      await sleep(300);
    }
    return "timeout";
  }

  async _minimizeBrowserWindow() {
    try {
      const { setWindowState } = await import("./cdp.mjs");
      return await setWindowState(this.config.cdpPort, "minimized");
    } catch (err) {
      this.log("browser-minimize-failed", { err: String(err && err.message ? err.message : err) });
      return false;
    }
  }

  /** Restore the hidden/minimized browser so a human can answer a card in place. */
  async bringBrowserToFront() {
    try {
      const mod = await import("./cdp.mjs");
      // bringToFront() already restores the window to "normal" with DEFAULT_BROWSER_BOUNDS.
      const ok = typeof mod.bringToFront === "function"
        ? await mod.bringToFront(this.config.cdpPort)
        : typeof mod.setWindowState === "function"
          ? await mod.setWindowState(this.config.cdpPort, "normal")
          : false;
      if (ok) this.log("browser-brought-to-front", {});
      return Boolean(ok);
    } catch (err) {
      this.log("browser-bring-to-front-failed", { err: String(err && err.message ? err.message : err) });
      return false;
    }
  }

  /** Headless cannot show a card: restart the same profile visibly instead. */
  async relaunchBrowserVisible() {
    try {
      const { closeBrowserGracefully } = await import("./cdp.mjs");
      await closeBrowserGracefully(this.config.cdpPort, 8000);
    } catch (err) {
      this.log("browser-close-failed", { err: String(err && err.message ? err.message : err) });
    }
    for (let i = 0; i < 20; i += 1) {
      if (!(await this._portOpen(this.config.cdpPort))) break;
      await sleep(250);
    }
    return this.ensureBrowserCdp(true);
  }

  async _ensureGeminiTab() {
    try {
      const { ensureGeminiTab } = await import("./cdp.mjs");
      const res = await ensureGeminiTab(this.config.cdpPort, "https://gemini.google.com/app");
      if (res && res.created) this.log("gemini-tab-created", {});
      return Boolean(res);
    } catch (err) {
      this.log("gemini-tab-error", { err: String(err && err.message ? err.message : err) });
      return false;
    }
  }

  /**
   * Adopt a different MCP key (for example the one the existing Dev Mode App already
   * points at) without ever touching the old key again: back it up, write atomically.
   */
  adoptSecretKey(newKey, opts = {}) {
    const key = String(newKey || "").trim();
    if (!KEY_RE.test(key)) return { ok: false, error: "key-invalid", hint: "The key must be 43 URL-safe characters." };
    const prefix = String((opts && opts.keyPrefix) || "").trim();
    if (prefix && !key.startsWith(prefix)) return { ok: false, error: "key-prefix-mismatch" };
    const file = this.config.keyFile;
    const previous = readText(file);
    let backupPath = "";
    try {
      if (previous) {
        backupPath = file + ".bak-" + new Date().toISOString().replace(/[:.]/g, "-");
        fs.copyFileSync(file, backupPath);
      }
    } catch (err) {
      this.log("secret-key-backup-failed", { err: String(err) });
    }
    const tmp = file + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, key + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.log("secret-key-adopted", { keyPrefix: key.slice(0, 6), backupPath });
    return { ok: true, backupPath, keyPrefix: key.slice(0, 6), keyLen: key.length };
  }
  _resetWatchdogCounters() {
    this.localCrashRestarts = 0;
    this.tunnelReconnects = 0;
    this.tunnelBackoffMs = 0;
    this.tunnelNextRetryAt = 0;
    if (this.tunnelRetryTimer) {
      clearTimeout(this.tunnelRetryTimer);
      this.tunnelRetryTimer = null;
    }
  }

  // A missing cloudflared process is a network/tunnel condition, not a local crash.
  // It is retried with its own exponential backoff and never consumes the gateway
  // crash budget, so a long outage cannot exhaust the watchdog and leave the stack dead.
  _scheduleTunnelReconnect() {
    if (this.tunnelRetryTimer) return;
    if (!this.config.watchdogEnabled || !this.config.enableTunnel) return;
    if (!this.startedAt) return;
    const nextAttempt = this.tunnelReconnects + 1;
    const delayMs = tunnelReconnectDelay(nextAttempt);
    this.tunnelBackoffMs = delayMs;
    this.tunnelNextRetryAt = Date.now() + delayMs;
    this.log("tunnel-reconnect-scheduled", { attempt: nextAttempt, delayMs, reconnects: this.tunnelReconnects });
    this.tunnelRetryTimer = setTimeout(() => {
      this.tunnelRetryTimer = null;
      this._enqueue(async () => {
        if (this.busy) {
          this._scheduleTunnelReconnect();
          return;
        }
        if (!this.startedAt) return;
        if (!this._tunnelMissingForWatchdog()) {
          this.tunnelNextRetryAt = 0;
          return;
        }
        this.busy = true;
        try {
          if (this.tunnelProvider() === "cloudflare") {
            const existing = await findExistingCloudflared(this.config);
            if (existing.length > 0) {
              this.external.add("tunnel");
              this.tunnelNextRetryAt = 0;
              return;
            }
          }
          // A missed tunnel can be the first safe moment with no live log writer.
          this._rotateLogIfOversized();
          this.tunnelReconnects += 1;
          const attempt = this.tunnelReconnects;
          this.tunnelNextRetryAt = 0;
          const res = await this.startTunnel();
          this.writeState();
          this.log("watchdog-reconnect-tunnel", {
            attempt,
            delayMs: tunnelReconnectDelay(attempt),
            provider: this.activeTunnelProvider || this.tunnelProvider(),
            res,
            reconnects: this.tunnelReconnects,
          });
          if (this._tunnelMissingForWatchdog()) this._scheduleTunnelReconnect();
        } catch (err) {
          this.log("watchdog-error", { err: String(err) });
          this._scheduleTunnelReconnect();
        } finally {
          this.busy = false;
        }
      }).catch((err) => this.log("watchdog-error", { err: String(err) }));
    }, delayMs);
    this.tunnelRetryTimer.unref?.();
  }

  startWatchdog() {
    if (!this.config.watchdogEnabled || this.watchdogTimer) return;
    const STABLE_RESET_MS = 300000;
    this.watchdogTimer = setInterval(() => {
      if (this.busy) return;
      this._enqueue(async () => {
        if (this.busy) return;
        this.busy = true;
        try {
          const now = Date.now();
          if (this.gateway && this.localCrashRestarts > 0 && now - Date.parse(this.gateway.startedAt) >= STABLE_RESET_MS) {
            this.localCrashRestarts = 0;
          }
          const tunnelStableSince = this.tunnel ? this.tunnel.startedAt : this.tailscaleFunnel && this.tailscaleFunnel.attachedAt;
          if (tunnelStableSince && this.tunnelReconnects > 0 && now - Date.parse(tunnelStableSince) >= STABLE_RESET_MS) {
            this.tunnelReconnects = 0;
            this.tunnelBackoffMs = 0;
            this.tunnelNextRetryAt = 0;
          }
          if (!this.gateway && !this.external.has("gateway") && !(await this._portOpen(this.config.gatewayPort))) {
            if (canRestartLocalProcess(this.localCrashRestarts, this.config.watchdogMaxRestarts)) {
              this._rotateLogIfOversized();
              this.localCrashRestarts += 1;
              const res = await this.startGateway();
              this.writeState();
              this.log("watchdog-restart-gateway", { attempt: this.localCrashRestarts, res });
            }
          }
          if (this.tunnelProvider() === "tailscale" && this.config.enableTunnel && this.startedAt) {
            const info = await this.refreshTailscaleInspect();
            if (info && info.ownership === "external" && info.funnelActive) {
              this.tailscaleFunnel = { ownership: "external", dnsName: info.dnsName || this.tailscaleDnsName, httpsPort: Number(info.httpsPort || this.config.tailscalePort), targetUrl: info.targetUrl || "", funnelActive: true, attachedAt: (this.tailscaleFunnel && this.tailscaleFunnel.attachedAt) || new Date().toISOString() };
              this.tunnelNextRetryAt = 0;
            } else if (info && info.ownership === "owned" && info.funnelActive) {
              if (!this.tailscaleFunnel) this.tailscaleFunnel = { ownership: "owned", dnsName: info.dnsName || this.tailscaleDnsName, httpsPort: Number(info.httpsPort || this.config.tailscalePort), targetUrl: info.targetUrl || "", funnelActive: true, attachedAt: new Date().toISOString() };
              this.tunnelNextRetryAt = 0;
            } else {
              // The mapping is gone, belongs to someone else, or the CLI cannot inspect it.
              this.tailscaleFunnel = null;
              this._scheduleTunnelReconnect();
            }
          } else if (this._tunnelMissingForWatchdog()) {
            const existing = await findExistingCloudflared(this.config);
            if (existing.length === 0) this._scheduleTunnelReconnect();
            else this.external.add("tunnel");
          }
        } catch (err) {
          this.log("watchdog-error", { err: String(err) });
        } finally {
          this.busy = false;
        }
      }).catch((err) => this.log("watchdog-error", { err: String(err) }));
    }, this.config.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.tunnelRetryTimer) {
      clearTimeout(this.tunnelRetryTimer);
      this.tunnelRetryTimer = null;
    }
    this.tunnelNextRetryAt = 0;
  }

  async start(reason = "manual") {
    return this._enqueue(() => {
      // An explicit (re)start is a fresh circuit-breaker budget. Watchdog restarts
      // do not go through here and keep their own counters.
      this._resetWatchdogCounters();
      return this._startExclusive(reason);
    });
  }

  async _startExclusive(reason = "manual") {
    if (this.busy) return { ok: false, busy: true };
    this.busy = true;
    this.external.clear();
    this.lastError = null;
    const result = { ok: false };
    const startedHere = { gateway: false, proxy: false, tunnel: false };
    const rollback = async () => {
      const rolledBack = [];
      if (startedHere.tunnel && this.activeTunnelProvider === "tailscale" && this.tailscaleFunnel) {
        try {
          const stoppedTailscale = await stopTailscaleFunnelDetailed(this.config);
          this.log("tailscale-rollback", { status: stoppedTailscale && stoppedTailscale.status });
        } catch (err) {
          this.log("tailscale-rollback-error", { err: String(err && err.message ? err.message : err) });
        }
        this.tailscaleFunnel = null;
        rolledBack.push("tunnel");
      } else if (startedHere.tunnel && this.tunnel) {
        if (this.tunnel.pid) await this._killPid(this.tunnel.pid);
        this.tunnel = null;
        rolledBack.push("tunnel");
      }
      if (startedHere.proxy && this.proxy) {
        try { await this.proxy.close(); } catch {}
        this.proxy = null;
        rolledBack.push("proxy");
      }
      if (startedHere.gateway && this.gateway) {
        if (this.gateway.pid) await this._killPid(this.gateway.pid);
        this.gateway = null;
        rolledBack.push("gateway");
      }
      if (this.gateway || this.tunnel || this.tailscaleFunnel) {
        this.writeState();
      } else {
        this.stopWatchdog();
        try { fs.rmSync(this.statePath, { force: true }); } catch {}
      }
      return rolledBack;
    };
    try {
      result.reaped = await this.reapStale();
      this._rotateLogIfOversized();
      if (this.tunnelProvider() === "tailscale") {
        // Resolve the node DNS name before binding the proxy Host guard. This is read-only.
        await this.refreshTailscaleInspect();
      } else if (this.activeTunnelProvider === "tailscale") {
        this.tailscaleFunnel = null;
        this.activeTunnelProvider = "";
      }
      if (this.gateway) result.gateway = "already-owned";
      else if (await this._portOpen(this.config.gatewayPort)) {
        if (await this._gatewayPortIsOurs()) {
          this.external.add("gateway");
          result.gateway = "external";
        } else {
          result.gateway = "port-conflict";
          this.lastError = `Port ${this.config.gatewayPort} is in use by an unrelated service, not a compatible GemLatch gateway`;
        }
      } else {
        result.gateway = await this.startGateway();
        if (result.gateway === "started") startedHere.gateway = true;
      }

      if (!HEALTHY_COMPONENT_STATES.has(result.gateway)) {
        result.proxy = "aborted";
        result.tunnel = this.config.enableTunnel ? "aborted" : "disabled";
        result.rolledBack = await rollback();
        this.log("start-aborted", { reason, result, error: this.lastError });
        return result;
      }

      if (this.proxy) result.proxy = "already-owned";
      else if (await this._portOpen(this.config.proxyPort)) {
        if (await this._proxyPortIsOurs()) {
          this.external.add("proxy");
          result.proxy = "external";
        } else {
          result.proxy = "port-conflict";
          this.lastError = `Port ${this.config.proxyPort} is in use by an unrelated service, not this GemLatch proxy`;
        }
      } else {
        result.proxy = await this.startProxyServer();
        if (result.proxy === "started") startedHere.proxy = true;
      }

      if (!HEALTHY_COMPONENT_STATES.has(result.proxy)) {
        // Never start cloudflared when the proxy port is conflicted or failed: doing so
        // would expose an unrelated local service to the public internet.
        result.tunnel = this.config.enableTunnel ? "aborted" : "disabled";
        result.rolledBack = await rollback();
        this.log("start-aborted", { reason, result, error: this.lastError });
        return result;
      }

      if (!this.config.enableTunnel) {
        result.tunnel = "disabled";
      } else if (this.tunnelProvider() === "tailscale") {
        result.tunnel = await this.startTunnel();
        if (result.tunnel === "started") startedHere.tunnel = true;
      } else if (this.tunnel) {
        result.tunnel = "already-owned";
      } else {
        result.tunnel = await this.startTunnel();
        if (result.tunnel === "started") startedHere.tunnel = true;
      }

      if (this.config.enableTunnel && !HEALTHY_COMPONENT_STATES.has(result.tunnel)) {
        result.rolledBack = await rollback();
        this.log("start-aborted", { reason, result, error: this.lastError });
        return result;
      }

      if (this.config.enableBrowserAutoLaunch) {
        result.browser = await this.ensureBrowserCdp();
      }

      result.ok = isStartResultOk(result, this.config);
      this.startedAt = new Date().toISOString();
      this.writeState();
      this.startWatchdog();
      this.log("start", { reason, result, endpoint: this.maskedEndpoint() });
      return result;
    } finally {
      this.busy = false;
    }
  }

  async stop() {
    return this._enqueue(() => this._stopExclusive());
  }

  async _stopExclusive() {
    this.busy = true;
    try {
      this.stopWatchdog();
      const stopped = [];
      // Revoke only the Funnel mapping this plugin created (recorded in its marker).
      // An external/manual mapping or tailscaled itself is never stopped here.
      try {
        const tailscaleStopped = await stopTailscaleFunnelDetailed(this.config);
        if (tailscaleStopped && tailscaleStopped.status === "stopped") {
          stopped.push({ label: "tailscale-funnel", port: Number((tailscaleStopped.httpsPort || tailscaleStopped.port || this.config.tailscalePort || 443)) });
        }
        if (tailscaleStopped && tailscaleStopped.status === "failed") this.lastError = tailscaleStopped.lastError || "Failed to revoke the plugin-owned Tailscale Funnel mapping";
      } catch (err) {
        this.log("tailscale-stop-error", { err: String(err && err.message ? err.message : err) });
      }
      this.tailscaleFunnel = null;
      this.tailscaleInspect = null;
      this.tailscaleDnsName = "";
      this.activeTunnelProvider = "";
      for (const [label, entry] of [
        ["tunnel", this.tunnel],
        ["gateway", this.gateway],
      ]) {
        if (!entry) continue;
        await execCmd("taskkill", ["/PID", String(entry.pid), "/T", "/F"]);
        stopped.push({ label, pid: entry.pid });
      }
      this.tunnel = null;
      this.gateway = null;
      if (this.proxy) {
        await this.proxy.close();
        this.proxy = null;
        stopped.push({ label: "proxy", port: this.config.proxyPort });
      }
      this.external.clear();
      this.startedAt = null;
      this._resetWatchdogCounters();
      try {
        fs.rmSync(this.statePath, { force: true });
      } catch {}
      this.log("stop", { stopped });
      return stopped;
    } finally {
      this.busy = false;
    }
  }

  status() {
    const labelOf = (owned, name) => owned ? `${name}:owned` : this.external.has(name) ? `${name}:external` : `${name}:down`;
    const provider = this.tunnelProvider();
    const tunnelLabel = !this.config.enableTunnel
      ? "tunnel:disabled"
      : provider === "tailscale"
        ? (this.tailscaleFunnel && this.tailscaleFunnel.ownership === "owned"
            ? "tunnel:owned"
            : (this.tailscaleFunnel && this.tailscaleFunnel.ownership === "external") || this.external.has("tunnel") ? "tunnel:external" : "tunnel:down")
        : labelOf(this.tunnel, "tunnel");
    const tsInfo = this.tailscaleInspect || {};
    return {
      proxy: labelOf(this.proxy, "proxy"),
      gateway: labelOf(this.gateway, "gateway"),
      tunnel: tunnelLabel,
      proxyPort: this.config.proxyPort,
      gatewayPort: this.config.gatewayPort,
      cdpPort: this.config.cdpPort,
      mention: this.config.mention,
      uiMode: this.config.uiMode,
      webModel: this.config.webModel,
      browserMode: this.config.browserMode,
      tabHygiene: getTabHygieneState(),
      offscreenBrowserWindow: this.config.offscreenBrowserWindow === true,
      autoApproveCards: this.config.autoApproveCards === true,
      autoApproveMode: this.config.autoApproveMode,
      tunnelProtocol: this.config.tunnelProtocol,
      tunnelProtocolEffective: this.lastTunnelProtocol || "",
      tunnelWarning: this.tunnelWarning || "",
      geminiReadyReason: this.lastGeminiReason || "",
      hostname: this.config.hostname,
      tunnelProvider: provider,
      providerSource: this.config.providerSource || "",
      tunnelOwnership: tunnelLabel.replace(/^tunnel:/, ""),
      tailscaleDnsName: this.tailscaleDnsName || (this.tailscaleInspect && this.tailscaleInspect.dnsName) || "",
      tailscalePort: this.config.tailscalePort,
      tailscaleExe: this.config.tailscaleExe || "",
      tailscaleState: this.config.enableTunnel && provider === "tailscale" ? (this.tailscaleFunnel ? "ready" : (tsInfo.state || "")) : "",
      tailscaleFunnelActive: Boolean(this.tailscaleFunnel && this.tailscaleFunnel.funnelActive),
      tailscaleBackendState: tsInfo.backendState || "",
      tailscaleErrorKind: tsInfo.errorKind || "",
      tailscaleApprovalUrl: tsInfo.approvalUrl || "",
      endpointMasked: this.maskedEndpoint(),
      watchdogActive: Boolean(this.watchdogTimer),
      // Independent counters: a tunnel outage never consumes the local crash budget.
      localCrashRestarts: this.localCrashRestarts,
      tunnelReconnects: this.tunnelReconnects,
      tunnelReconnectBackoffMs: this.tunnelBackoffMs,
      tunnelNextRetryAt: this.tunnelNextRetryAt ? new Date(this.tunnelNextRetryAt).toISOString() : null,
      startedAt: this.startedAt,
      lastError: this.lastError,
      logPath: this.logPath,
    };
  }
}
