import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { exists, readText, parseCloudflaredProcessList, filterCloudflaredProcesses } from "./config.mjs";
import { startProxy } from "./proxy.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    this.external = new Set();
    this.startedAt = null;
    this.lastError = null;
    this.busy = false;
    this.watchdogTimer = null;
    this.restartCount = { gateway: 0, tunnel: 0 };
    this.opChain = Promise.resolve();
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
    return this.config.hostname ? `https://${this.config.hostname}/mcp/${key}` : "";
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
        logPath: path.join(this.config.logDir, "proxy.log"),
        ssePingMs: this.config.ssePingMs,
        sseCloseMs: this.config.sseCloseMs,
      });
      return "started";
    } catch (err) {
      this.lastError = `Proxy failed: ${String(err && err.message ? err.message : err)}`;
      return "failed";
    }
  }

  async startTunnel() {
    if (!this.config.enableTunnel) return "disabled";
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
    this.tunnel = this.spawnChild("tunnel", this.config.cloudflaredExe, args);
    await sleep(1200);
    if (!this.tunnel) {
      this.lastError = "cloudflared exited immediately; check logs/gemlatch-suite.log";
      return "exited";
    }
    return "started";
  }

  /** Wait until the Gemini page reports a usable input box (fresh Edge launch can take several seconds). */
  async waitGeminiReady(timeoutMs = 60000, opts = {}) {
    if (!(await this._portOpen(this.config.cdpPort))) return false;
    const maxNotLoggedIn = Number.isInteger(opts.notLoggedInGraceProbes) ? opts.notLoggedInGraceProbes : 3;
    const pollIntervalMs = Number.isInteger(opts.pollIntervalMs) && opts.pollIntervalMs > 0 ? opts.pollIntervalMs : 1000;
    const deadline = Date.now() + timeoutMs;
    let notLoggedInCount = 0;
    do {
      if (!(await this._portOpen(this.config.cdpPort))) return false;
      const j = await this._probeCdp();
      if (j && j.ok && j.probe) {
        if (j.probe.logged_in && j.probe.input_ready) return true;
        if (j.probe.logged_in === false) {
          const url = String(j.probe.url || j.probe.page_url || "");
          if (/accounts\.google\.com|\/signin\b/i.test(url)) return false;
          notLoggedInCount += 1;
          if (notLoggedInCount >= maxNotLoggedIn) return false;
        } else {
          notLoggedInCount = 0;
        }
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    return false;
  }

  async ensureBrowserCdp() {
    if (await this._portOpen(this.config.cdpPort)) return "already-open";
    if (!this.config.browserExe || !exists(this.config.browserExe)) return "missing-browser";
    spawn(
      this.config.browserExe,
      [
        `--remote-debugging-port=${this.config.cdpPort}`,
        `--user-data-dir=${this.config.browserProfileDir}`,
        "https://gemini.google.com/app",
      ],
      { detached: true, windowsHide: false, stdio: "ignore" }
    ).unref();
    for (let i = 0; i < 50; i += 1) {
      if (await this._portOpen(this.config.cdpPort)) return "launched";
      await sleep(300);
    }
    return "timeout";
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
          if (this.gateway && this.restartCount.gateway > 0 && now - Date.parse(this.gateway.startedAt) >= STABLE_RESET_MS) {
            this.restartCount.gateway = 0;
          }
          if (this.tunnel && this.restartCount.tunnel > 0 && now - Date.parse(this.tunnel.startedAt) >= STABLE_RESET_MS) {
            this.restartCount.tunnel = 0;
          }
          if (!this.gateway && !this.external.has("gateway") && !(await this._portOpen(this.config.gatewayPort))) {
            if (this.restartCount.gateway < this.config.watchdogMaxRestarts) {
              this.restartCount.gateway += 1;
              const res = await this.startGateway();
              this.writeState();
              this.log("watchdog-restart-gateway", { attempt: this.restartCount.gateway, res });
            }
          }
          if (
            this.config.enableTunnel &&
            (this.proxy || this.external.has("proxy")) &&
            !this.tunnel &&
            !this.external.has("tunnel")
          ) {
            const existing = await findExistingCloudflared(this.config);
            if (existing.length === 0 && this.restartCount.tunnel < this.config.watchdogMaxRestarts) {
              this.restartCount.tunnel += 1;
              const res = await this.startTunnel();
              this.writeState();
              this.log("watchdog-restart-tunnel", { attempt: this.restartCount.tunnel, res });
            }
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
  }

  async start(reason = "manual") {
    return this._enqueue(() => {
      // An explicit (re)start is a fresh circuit-breaker budget. Watchdog restarts
      // do not go through here and keep their own counters.
      this.restartCount.gateway = 0;
      this.restartCount.tunnel = 0;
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
      if (startedHere.tunnel && this.tunnel) {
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
      if (this.gateway || this.tunnel) {
        this.writeState();
      } else {
        this.stopWatchdog();
        try { fs.rmSync(this.statePath, { force: true }); } catch {}
      }
      return rolledBack;
    };
    try {
      result.reaped = await this.reapStale();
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
      this.restartCount.gateway = 0;
      this.restartCount.tunnel = 0;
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
    const labelOf = (owned, name) =>
      owned ? `${name}:owned` : this.external.has(name) ? `${name}:external` : `${name}:down`;
    return {
      proxy: labelOf(this.proxy, "proxy"),
      gateway: labelOf(this.gateway, "gateway"),
      tunnel: this.config.enableTunnel ? labelOf(this.tunnel, "tunnel") : "tunnel:disabled",
      proxyPort: this.config.proxyPort,
      gatewayPort: this.config.gatewayPort,
      cdpPort: this.config.cdpPort,
      mention: this.config.mention,
      uiMode: this.config.uiMode,
      webModel: this.config.webModel,
      hostname: this.config.hostname,
      endpointMasked: this.maskedEndpoint(),
      watchdogActive: Boolean(this.watchdogTimer),
      restartCount: { ...this.restartCount },
      startedAt: this.startedAt,
      lastError: this.lastError,
      logPath: this.logPath,
    };
  }
}
