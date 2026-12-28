import z from "@deepseek-ai/schemastery";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { normalizeConfig, normalizeHostname, readText } from "./lib/config.mjs";
import { getSetupGuide } from "./lib/cua-guides.mjs";
import { dispatchDelegate } from "./lib/dispatcher.mjs";
import { runDoctor } from "./lib/doctor.mjs";
import { GemLatchSupervisor, isStartResultOk } from "./lib/supervisor.mjs";
import {
  ensureLocalAssets,
  inspectSetup,
  nextActionText,
  cloudflareLogin,
  cancelCloudflareLogin,
  provisionCloudflare,
  probeCdp,
  getDownloadStatus,
  buildWarmupPrompt,
  pickReadOnlyPreset,
  parseAllowlistPresets,
  warmupExpectedTools,
  diffToolCoverage,
} from "./lib/bootstrap.mjs";
import { readMismatchCandidates, clearMismatchCandidatesFile } from "./lib/proxy.mjs";
import { PLUGIN_VERSION, settingsSchema, editableConfigValues, computeConfigRevision, validateConfigPatch, analyzeConfigImpact, nonDefaultFields, publicEndpointChange, DEFAULT_CONFIG_VALUES } from "./lib/settings-service.mjs";
import { createHealthAggregator, fetchLocalJson } from "./lib/health-aggregator.mjs";
import { invalidateTailscaleInspectCache } from "./lib/tailscale.mjs";
import { registerGemlatchRoutes } from "./lib/web-routes.mjs";
import { deriveOnboardingState, registerSetupSkill } from "./lib/setup-skill.mjs";

export const name = "dsh-gemlatch";
export const inject = ["tools"];

export const Config = z.object({
  autoStart: z.boolean().default(true).volatile(),
  watchdogEnabled: z.boolean().default(true).volatile(),
  watchdogIntervalMs: z.number().min(3000).max(300000).default(15000).volatile(),
  watchdogMaxRestarts: z.number().min(0).max(50).default(5).volatile(),
  gemlatchDir: z.string().default("").volatile(),
  gemlatchExe: z.string().default("").volatile(),
  cloudflaredExe: z.string().default("").volatile(),
  allowlistPath: z.string().default("").volatile(),
  keyFile: z.string().default("").volatile(),
  cloudflaredConfig: z.string().default("").volatile(),
  workspace: z.string().default("").volatile(),
  hostname: z.string().default("").volatile(),
  tunnelName: z.string().default("gemlatch").volatile(),
  tunnelId: z.string().default("").volatile(),
  proxyPort: z.number().min(1).max(65535).default(3006).volatile(),
  gatewayPort: z.number().min(1).max(65535).default(3007).volatile(),
  cdpPort: z.number().min(1).max(65535).default(9222).volatile(),
  browserExe: z.string().default("").volatile(),
  browserProfileDir: z.string().default("").volatile(),
  mention: z.string().default("Gemlatch").volatile(),
  uiMode: z.string().default("task").volatile(),
  webModel: z.string().default("Neon").volatile(),
  ssePingMs: z.number().min(1000).max(120000).default(15000).volatile(),
  sseCloseMs: z.number().min(2000).max(300000).default(30000).volatile(),
  logDir: z.string().default("").volatile(),
  runtimeDir: z.string().default("").volatile(),
  enableTunnel: z.boolean().default(true).volatile(),
  tunnelProvider: z.string().default("auto").volatile(),
  tailscalePort: z.number().default(443).volatile(),
  tailscaleExe: z.string().default("").volatile(),
  tailscaleHostname: z.string().default("").volatile(),
  enableBrowserAutoLaunch: z.boolean().default(true).volatile(),
  browserMode: z.string().default("headless").volatile(),
  offscreenBrowserWindow: z.boolean().default(false).volatile(),
  autoApproveCards: z.boolean().default(false).volatile(),
  autoApproveMode: z.string().default("always").volatile(),
  tunnelProtocol: z.string().default("auto").volatile(),
  downloadMirrorBase: z.string().default("").volatile(),
});

const FIELDS = [
  "autoStart", "watchdogEnabled", "watchdogIntervalMs", "watchdogMaxRestarts",
  "gemlatchDir", "gemlatchExe", "cloudflaredExe", "allowlistPath", "keyFile",
  "cloudflaredConfig", "workspace", "hostname", "tunnelName", "tunnelId",
  "proxyPort", "gatewayPort", "cdpPort", "browserExe", "browserProfileDir",
  "mention", "uiMode", "webModel", "ssePingMs", "sseCloseMs", "logDir",
  "runtimeDir", "enableTunnel", "tunnelProvider", "tailscalePort", "tailscaleExe", "tailscaleHostname", "enableBrowserAutoLaunch",
  "browserMode", "offscreenBrowserWindow", "autoApproveCards", "autoApproveMode", "tunnelProtocol", "downloadMirrorBase",
];

function readField(raw, key) {
  let v = raw ? raw[key] : undefined;
  for (let i = 0; i < 3 && v && typeof v === "object" && typeof v.get === "function"; i += 1) v = v.get();
  return v;
}

function toPlain(raw) {
  const out = {};
  for (const key of FIELDS) out[key] = readField(raw, key);
  return out;
}

function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

// ---------------------------------------------------------------------------
// T9: asynchronous delegate jobs. Each job runs in its own Node process so a deep
// Gemini task can outlive the DSH tool-call budget. The spec and final result live in
// <runtimeDir>/delegate-jobs; nothing secret is copied into them (config only has paths).
// ---------------------------------------------------------------------------

export const DELEGATE_JOB_ID_RE = /^dgj_[a-z0-9]+_[a-z0-9]+$/;
const DELEGATE_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function createDelegateJobId(now = Date.now(), random = () => randomBytes(6).toString("hex")) {
  const numeric = Number(now);
  const stamp = Math.max(0, Math.floor(Number.isFinite(numeric) ? numeric : Date.now())).toString(36);
  let tail = String(random()).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
  if (!tail) tail = randomBytes(4).toString("hex");
  return "dgj_" + stamp + "_" + tail;
}

export function delegateJobPaths(runtimeDir, jobId) {
  if (!runtimeDir || typeof runtimeDir !== "string" || !DELEGATE_JOB_ID_RE.test(String(jobId || ""))) return null;
  const dir = path.join(runtimeDir, "delegate-jobs");
  return {
    dir,
    spec: path.join(dir, jobId + ".json"),
    pid: path.join(dir, jobId + ".pid"),
    result: path.join(dir, jobId + ".result.json"),
  };
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp-" + process.pid + "-" + Date.now();
  fs.writeFileSync(temp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw err;
  }
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return Boolean(err && err.code === "EPERM"); }
}

/** Read-only status of a job previously returned by gemlatch_delegate async:true. */
export function getDelegateJobStatus(runtimeDir, jobId, opts = {}) {
  const id = String(jobId || "");
  const paths = delegateJobPaths(runtimeDir, id);
  if (!paths) return { jobId: id, status: "unknown", error: "invalid-job-id" };
  const saved = readJsonFile(paths.result);
  if (saved && saved.kind === "result") {
    const result = saved.result;
    return {
      jobId: id,
      status: "completed",
      ok: Boolean(result && result.ok === true),
      finishedAt: saved.finishedAt || null,
      result,
    };
  }
  if (saved) {
    return { jobId: id, status: "failed", error: String(saved.error || "delegate job runner failed"), finishedAt: saved.finishedAt || null };
  }
  let pid = 0;
  try { pid = Number.parseInt(fs.readFileSync(paths.pid, "utf8").trim(), 10); } catch {}
  const alive = typeof opts.isAlive === "function" ? opts.isAlive : pidAlive;
  if (pid > 0 && alive(pid)) return { jobId: id, status: "running" };
  if (pid > 0) return { jobId: id, status: "failed", error: "delegate job runner exited without writing a result", finishedAt: null };
  try {
    if (fs.existsSync(paths.spec)) return { jobId: id, status: "running" };
  } catch {}
  return { jobId: id, status: "unknown", error: "job-not-found" };
}

/** Drop finished job files older than maxAgeMs (default: seven days). */
export function pruneDelegateJobs(runtimeDir, now = Date.now(), maxAgeMs = DELEGATE_JOB_TTL_MS) {
  const dir = path.join(runtimeDir, "delegate-jobs");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".result.json")) continue;
    const id = name.slice(0, -".result.json".length);
    const paths = delegateJobPaths(runtimeDir, id);
    if (!paths) continue;
    const saved = readJsonFile(paths.result);
    const finished = Date.parse(saved && saved.finishedAt ? saved.finishedAt : "");
    if (!Number.isFinite(finished) || now - finished < maxAgeMs) continue;
    for (const file of [paths.result, paths.spec, paths.pid]) {
      try { fs.rmSync(file, { force: true }); removed += 1; } catch {}
    }
  }
  return removed;
}

/**
 * Start an independent background delegate process and return immediately.
 * The child re-enters this same module with --gemlatch-job <spec> and writes the final
 * dispatchDelegate() result to <jobId>.result.json.
 */
export function startDelegateJob(config, args = {}, opts = {}) {
  if (!config || !config.runtimeDir) throw new Error("runtimeDir is required to start a delegate job");
  const jobId = opts.jobId || createDelegateJobId();
  const paths = delegateJobPaths(config.runtimeDir, jobId);
  if (!paths) throw new Error("invalid delegate job id");
  try { pruneDelegateJobs(config.runtimeDir); } catch {}
  fs.mkdirSync(paths.dir, { recursive: true });
  const cwd = opts.cwd || process.cwd();
  const spec = {
    version: 1,
    jobId,
    createdAt: new Date().toISOString(),
    cwd,
    config: jsonSafe(config),
    args: jsonSafe(args),
  };
  writeJsonAtomic(paths.spec, spec);
  const scriptPath = opts.scriptPath || fileURLToPath(import.meta.url);
  const spawnImpl = opts.spawnImpl || spawn;
  let child;
  try {
    child = spawnImpl(process.execPath, [scriptPath, "--gemlatch-job", paths.spec], {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: "ignore",
    });
  } catch (err) {
    try { fs.rmSync(paths.spec, { force: true }); } catch {}
    throw err;
  }
  const markStartFailure = (err) => {
    try {
      if (fs.existsSync(paths.result)) return;
      writeJsonAtomic(paths.result, {
        kind: "runner_error",
        jobId,
        error: "failed to start delegate job runner: " + String(err && err.message ? err.message : err),
        finishedAt: new Date().toISOString(),
      });
    } catch {}
  };
  if (child && child.pid) {
    try { fs.writeFileSync(paths.pid, String(child.pid), { encoding: "utf8", mode: 0o600 }); } catch {}
  }
  try {
    if (child && typeof child.once === "function") child.once("error", markStartFailure);
    if (child && typeof child.unref === "function") child.unref();
  } catch {}
  if (!child || !child.pid) markStartFailure(new Error("spawn returned no pid"));
  return { jobId, status: "running" };
}

async function runDelegateJobSpec(specPath) {
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  if (!spec || !spec.config || !spec.jobId) throw new Error("invalid delegate job spec");
  const paths = delegateJobPaths(spec.config.runtimeDir, spec.jobId);
  if (!paths) throw new Error("invalid delegate job id");
  try {
    if (typeof spec.cwd === "string" && spec.cwd) process.chdir(spec.cwd);
    const jobConfig = normalizeConfig(spec.config);
    // The parent DSH process still owns the stack; this helper supervisor is only used
    // for browser readiness / approvals / bring-to-front by dispatchDelegate().
    const jobSupervisor = new GemLatchSupervisor(jobConfig);
    const result = await dispatchDelegate(jobConfig, jobSupervisor, spec.args || {});
    writeJsonAtomic(paths.result, { kind: "result", jobId: spec.jobId, result, finishedAt: new Date().toISOString() });
  } catch (err) {
    writeJsonAtomic(paths.result, {
      kind: "runner_error",
      jobId: spec.jobId,
      error: String(err && err.stack ? err.stack : err),
      finishedAt: new Date().toISOString(),
    });
  }
}

function isDelegateJobInvocation() {
  if (!process.argv || process.argv[2] !== "--gemlatch-job") return false;
  try {
    const invoked = path.resolve(process.argv[1] || "");
    const self = path.resolve(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
  } catch {
    return false;
  }
}
function textRender(_args, value) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

export function apply(ctx, rawConfig) {
  let config = normalizeConfig(toPlain(rawConfig));
  // Tracks the configuration the lifecycle code last converged on. Tool handlers
  // may call refresh() at any time, so comparing before/after inside the watcher
  // would miss a settings-form save if any tool ran in that 2s window.
  let lastAppliedSnapshot = JSON.stringify(config);
  let settingsFormSaving = false;
  // Set by the settings page/shared configure path. status is accurate rather than optimistic.
  let applyState = { status: "idle", updatedAt: null, savedAt: null, lastError: "", pendingRestart: false, needsBrowserRestart: false, pendingKeys: [] };
  let settingsSaveChain = Promise.resolve();
  // True only while the optional host skills registry accepted our bundled provider.
  let setupSkillAvailable = false;
  const markApplied = () => {
    lastAppliedSnapshot = JSON.stringify(config);
  };
  // A non-restarting save only owns the normalized fields that patch changed. Do not
  // stamp unrelated edits that arrived during the save window: the watcher must see them.
  const confirmPersistedFields = (touched, expected) => {
    const snapshot = JSON.parse(lastAppliedSnapshot);
    for (const key of touched) {
      if (Object.prototype.hasOwnProperty.call(expected, key) && JSON.stringify(config[key]) === JSON.stringify(expected[key])) {
        snapshot[key] = config[key];
      }
    }
    lastAppliedSnapshot = JSON.stringify(snapshot);
  };
  const refresh = () => {
    Object.assign(config, normalizeConfig(toPlain(rawConfig)));
  };
  const supervisor = new GemLatchSupervisor(config);
  const healthAggregator = createHealthAggregator({ getConfig: () => config, supervisor, clock: () => Date.now() });
  const publicApplyState = () => ({ ...applyState, pendingKeys: Array.isArray(applyState.pendingKeys) ? applyState.pendingKeys.slice() : [] });

  const log = (message, extra) => supervisor.log(message, extra || {});

  async function firstRunReport() {
    const st = await inspectSetup(config);
    const out = {
      ok: true,
      stage: st.stage,
      setup: maskSetup(st, false),
      supervisor: supervisor.status(),
      downloads: getDownloadStatus(),
      nextAction: nextActionText(st.stage, config, st.endpoint),
    };
    return out;
  }

  const maskEndpoint = (endpoint) => {
    const text = String(endpoint || "");
    if (!text) return "";
    const at = text.indexOf("/mcp/");
    if (at < 0) return "[redacted endpoint]";
    const key = text.slice(at + 5);
    return text.slice(0, at + 5) + key.slice(0, 4) + "...(" + key.length + "B)";
  };
  // The endpoint contains the 43-char secret key. Never echo it from bare status or
  // error responses; only guide/url (and a fully started auto run) may reveal it.
  const maskSetup = (st, reveal = false) => {
    if (!st || reveal) return st;
    const masked = st.endpoint ? maskEndpoint(st.endpoint) : "";
    return { ...st, endpoint: masked, endpointMasked: masked, endpointRedacted: Boolean(st.endpoint) };
  };
  async function runAuto() {
    refresh();
    const assets = await ensureLocalAssets(config, (m) => log("bootstrap-asset", { message: m }));
    refresh();
    let st = await inspectSetup(config);
    const report = {
      assets,
      stage: st.stage,
      actions: [],
      setup: maskSetup(st, false),
      ok: !(assets && assets.errors && assets.errors.length),
    };
    if (st.stage === "cloudflare_login") {
      const login = await cloudflareLogin(config, 15000);
      report.actions.push("started cloudflared tunnel login (browser authorization)");
      report.login = login;
      if (login && login.authorized) {
        st = await inspectSetup(config);
        report.setup = maskSetup(st, false);
        report.stage = st.stage;
      } else {
        report.nextAction = (login && login.hint) ? login.hint : nextActionText(st.stage, config, st.endpoint);
        return report;
      }
    }
    if (st.stage === "set_workspace" || st.stage === "set_hostname") {
      report.nextAction = nextActionText(st.stage, config, st.endpoint);
      return report;
    }
    if (st.stage === "cloudflare_provision") {
      const p = await provisionCloudflare(config);
      report.provision = p;
      report.actions.push("provisioned cloudflare tunnel + DNS + config");
      if (p && p.ok) {
        refresh();
        st = await inspectSetup(config);
        report.setup = maskSetup(st, false);
        report.stage = st.stage;
      }
      if (report.stage !== "ready") {
        report.ok = Boolean(p && p.ok);
        report.nextAction = p && p.hint ? p.hint + (p.detail ? " " + p.detail : "") : nextActionText(report.stage, config, st.endpoint);
        return report;
      }
    }
    if (report.stage === "ready") {
      const started = await supervisor.start("setup-auto");
      report.start = started;
      const stackOk = isStartResultOk(started, config);
      report.ok = report.ok && stackOk;
      report.actions.push(stackOk ? "started managed stack" : "stack start did not complete");
      if (stackOk && config.enableBrowserAutoLaunch) {
        report.browser = await supervisor.ensureBrowserCdp();
        if (report.browser === "launched" || report.browser === "already-open") {
          report.geminiReady = await supervisor.waitGeminiReady(30000, { notLoggedInGraceProbes: 3 });
        } else {
          report.geminiReady = false;
        }
      }
      const browserOk = !stackOk
        ? true
        : !config.enableBrowserAutoLaunch || report.browser === "launched" || report.browser === "already-open";
      report.supervisor = supervisor.status();
      report.setup = maskSetup(st, stackOk);
      report.endpoint = stackOk ? st.endpoint : maskEndpoint(st.endpoint);
      if (!stackOk) {
        report.nextAction = "Stack did not start cleanly (start=" + JSON.stringify(started) + "). Check gemlatch_stack action=status / gemlatch_doctor, resolve the port conflict or missing file, then retry gemlatch_setup action=auto.";
      } else if (!browserOk) {
        report.ok = false;
        report.nextAction = "Infrastructure is running, but the Gemini browser could not be launched or attached (browser=" + report.browser + "). Check browserExe, browserProfileDir and cdpPort in settings, then run gemlatch_setup action=open_browser. You can also open Gemini manually and then call gemlatch_delegate. Endpoint: " + st.endpoint;
      } else if (!config.enableBrowserAutoLaunch) {
        report.nextAction = "Infrastructure is running. Browser auto-launch is disabled: open Gemini manually, sign in to Google, register the MCP App in Developer Mode (mention='" + config.mention + "', endpoint: " + st.endpoint + "), then call gemlatch_delegate. You can set enableBrowserAutoLaunch=true in settings to automate the browser step.";
      } else if (!report.geminiReady) {
        report.nextAction = "Infrastructure and the Gemini browser are running, but Gemini is not ready yet. In that browser sign in to Google (English US, US region, personal Gmail) and finish the one-time Developer Mode MCP App registration (mention='" + config.mention + "', endpoint: " + st.endpoint + "). Then call gemlatch_delegate.";
      } else {
        report.nextAction = st.endpoint
          ? "Infrastructure is running. Register this endpoint as a Gemini Developer Mode Custom MCP App (name = mention): " + st.endpoint
          : nextActionText("ready", config, st.endpoint);
      }
      return report;
    }
    report.nextAction = nextActionText(report.stage, config, st.endpoint);
    return report;
  }

  // Serialize auto-setup with the settings watcher/configure save: a settings
  // change can arrive while downloads or the browser readiness wait are in flight.
  async function doAuto() {
    settingsFormSaving = true;
    try {
      return await runAuto();
    } finally {
      settingsFormSaving = false;
      healthAggregator.invalidate();
      markApplied();
    }
  }

  async function doOpenBrowser(forceVisible = false) {
    refresh();
    try {
      const browser = await supervisor.ensureBrowserCdp(forceVisible);
      let ready = false;
      if (browser === "launched" || browser === "already-open") {
        ready = await supervisor.waitGeminiReady(30000, { notLoggedInGraceProbes: 3 });
      }
      const probe = await probeCdp(config);
      return { browser, geminiReady: ready, probe, cdpPort: config.cdpPort };
    } finally {
      healthAggregator.invalidate();
    }
  }

  function proxyToolCounts() {
    try {
      if (supervisor.proxy && typeof supervisor.proxy.toolCallCounts === "function") {
        return supervisor.proxy.toolCallCounts();
      }
    } catch {}
    return null;
  }

  /**
   * Exercise every MCP tool once while someone can answer the per-tool cards, so later
   * unattended runs do not stop on a fresh Always allow card.
   */
  async function doWarmup(args = {}) {
    refresh();
    const allowlist = readText(config.allowlistPath);
    const readOnlyPreset = pickReadOnlyPreset(allowlist);
    const allowlistCfg = parseAllowlistPresets(allowlist);
    let delegateEnabled = allowlistCfg.enableDelegate === true;
    if (!delegateEnabled) {
      try {
        const gw = await fetchLocalJson(config.gatewayPort, "/health", 1500);
        if (gw && gw.status === "ok" && gw.delegate === true) delegateEnabled = true;
      } catch {}
    }
    const expected = warmupExpectedTools({ readOnlyPreset, delegateEnabled });
    const prompt = buildWarmupPrompt(config, { readOnlyPreset, delegateEnabled });
    const run = args.run === undefined ? true : Boolean(args.run);
    if (!run) return { ran: false, readOnlyPreset, expected, prompt };
    const before = proxyToolCounts();
    const delegate = await dispatchDelegate(config, supervisor, {
      prompt,
      mode: "new",
      timeoutSec: Number(args.timeoutSec) > 0 ? Number(args.timeoutSec) : 600,
    });
    const after = proxyToolCounts();
    const coverage = before && after ? diffToolCoverage(before, after, expected) : null;
    return {
      ran: true,
      readOnlyPreset,
      expected,
      delegate,
      coverage,
      note:
        coverage && coverage.covered
          ? "Every tool on the warm-up list was exercised; later runs should not stop on an Allow card."
          : "Warm-up incomplete: see delegate.report, the approval audit log and gemlatch_doctor check 9.",
    };
  }

  /**
   * Adopt the key an existing Gemini Dev Mode App already points at (the usual case when
   * the App was registered on another machine). Requires the prefix, so a public port
   * scanner cannot trick the plugin into adopting an attacker-chosen key.
   */
  async function doAdoptKey(args = {}) {
    refresh();
    const prefix = String(args.keyPrefix || "").trim();
    const candidates = readMismatchCandidates(config.runtimeDir);
    const known = candidates.map((c) => ({
      keyPrefix: String(c.key).slice(0, 6),
      lastSeen: new Date(Number(c.lastSeen) || 0).toISOString(),
    }));
    if (!prefix) {
      return {
        ok: false,
        error: "key-prefix-required",
        hint: "Pass keyPrefix: the 6 characters gemlatch_doctor check 11 reported.",
        known,
      };
    }
    const hit = candidates
      .filter((c) => String(c.key).startsWith(prefix))
      .sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0))[0];
    if (!hit) return { ok: false, error: "no-matching-candidate", keyPrefix: prefix, known };
    const adopted = supervisor.adoptSecretKey(hit.key, { keyPrefix: prefix });
    if (!adopted || !adopted.ok) return adopted || { ok: false, error: "adopt-failed" };
    clearMismatchCandidatesFile(config.runtimeDir);
    const stopped = await supervisor.stop();
    const started = await supervisor.start("adopt_key");
    healthAggregator.invalidate();
    return {
      ok: isStartResultOk(started, config),
      adopted: { keyPrefix: adopted.keyPrefix, keyLen: adopted.keyLen, backup: adopted.backupPath },
      stopped,
      started,
      endpointMasked: maskEndpoint(supervisor.endpoint()),
      note: "The Dev Mode App URL already points at this key, so nothing changes on the Gemini side.",
    };
  }

  // Settings changed (through the Configure form or gemlatch_setup configure).
  // Stop the old stack, re-provision when hostname/port/tunnel changed, then start
  // only when the setup state machine says the pipeline is actually usable.
  async function applySavedConfig(reason, forceStart) {
    // With autoStart=false changing a setting used to stop a manually-started
    // stack and never start it again. Remember whether it was running first.
    const wasRunning = Boolean(supervisor.status().startedAt);
    await supervisor.stop();
    refresh();
    let st = await inspectSetup(config);
    if (st.stage === "cloudflare_provision") {
      const p = await provisionCloudflare(config);
      log("config-change-provision", { reason, ok: Boolean(p && p.ok), error: p && p.error });
      if (p && p.ok) {
        refresh();
        st = await inspectSetup(config);
      }
    }
    let started = null;
    if (st.stage === "ready" && (forceStart || config.autoStart || wasRunning)) {
      started = await supervisor.start(reason);
    }
    markApplied();
    return { st, started };
  }

  function shortPublicError(err) {
    return String(err && err.message ? err.message : err).replace(/\s+/g, " ").slice(0, 240);
  }

  function configEditorParts() {
    try {
      const editor = typeof ctx.get === "function" ? ctx.get("configEditor") : undefined;
      const entry = ctx.fiber && ctx.fiber.entry;
      return { editor, entry };
    } catch { return { editor: null, entry: null }; }
  }

  function rawEditableValues() {
    return editableConfigValues(toPlain(rawConfig));
  }

  function currentRevision() {
    return computeConfigRevision(rawEditableValues());
  }

  function healthPayload(mode) {
    return healthAggregator.collect(mode);
  }

  async function getSettingsState() {
    refresh();
    const values = rawEditableValues();
    const revision = computeConfigRevision(values);
    const { editor, entry } = configEditorParts();
    const health = await healthAggregator.collect("fast");
    const downloads = getDownloadStatus();
    // Derive from the same read-only inspectSetup-backed probe as health card #1.
    // Only stage/provider are copied; onboarding can never include endpoint or secrets.
    const setupItem = health && Array.isArray(health.items) ? health.items.find((item) => item && item.id === "setup_stage") : null;
    const onboarding = deriveOnboardingState(setupItem && setupItem.metrics ? { stage: setupItem.metrics.stage, provider: setupItem.metrics.provider } : null, setupSkillAvailable);
    const writable = Boolean(editor && typeof editor.edit === "function" && entry);
    const effective = {};
    for (const key of Object.keys(DEFAULT_CONFIG_VALUES)) effective[key] = config[key];
    // Runtime-resolved provider and discovered Tailscale identity are read-only views;
    // only the 38 raw editable values above participate in revision / saving.
    effective.effectiveTunnelProvider = config.effectiveTunnelProvider;
    effective.providerSource = config.providerSource;
    effective.tailscaleDnsName = supervisor.status().tailscaleDnsName || "";
    effective.tailscaleBackendState = supervisor.status().tailscaleBackendState || "";
    const autoResolved = normalizeConfig({ ...toPlain(rawConfig), tunnelProvider: "auto" });
    effective.autoTunnelProvider = autoResolved.effectiveTunnelProvider;
    effective.autoProviderSource = autoResolved.providerSource;
    return {
      ok: true,
      version: PLUGIN_VERSION,
      revision,
      writable,
      writableReason: writable ? "" : "当前 DSH profile 未提供 configEditor，或插件尚未挂载到配置入口；只能查看状态，不能保存。",
      config: values,
      effective,
      defaults: DEFAULT_CONFIG_VALUES,
      nonDefaultFields: nonDefaultFields(values),
      schemaMeta: settingsSchema(),
      applyState: publicApplyState(),
      health,
      downloads,
      onboarding,
      generatedAt: new Date().toISOString(),
    };
  }

  async function getSettingsHealth(mode) {
    refresh();
    const health = await healthAggregator.collect(mode);
    return {
      ok: true,
      mode: health.mode,
      serverRevision: currentRevision(),
      applyState: publicApplyState(),
      health,
      downloads: getDownloadStatus(),
      generatedAt: new Date().toISOString(),
    };
  }

  function setApplyState(next) {
    applyState = { status: "idle", updatedAt: new Date().toISOString(), savedAt: applyState.savedAt, lastError: "", pendingRestart: false, needsBrowserRestart: false, pendingKeys: [], ...next };
  }

  /**
   * Shared save path for the gemlatch_setup configure tool and the settings page.
   * One serialized write: validate all fields first, compare revision for the web
   * page, persist via DSH configEditor, then optionally restart the managed stack.
   */
  function saveSettingsInput(input = {}) {
    const task = async () => {
      const source = input.source === "tool" ? "tool" : "settings_page";
      const patch = input.patch;
      const restartRequested = input.restart !== false;
      refresh();
      const beforeRaw = rawEditableValues();
      const beforeNormalized = normalizeConfig(beforeRaw);
      const beforeRevision = computeConfigRevision(beforeRaw);
      const expectedRevision = typeof input.expectedRevision === "string" ? input.expectedRevision : undefined;
      const forceOverwrite = input.forceOverwrite === true;
      const { editor, entry } = configEditorParts();
      if (source === "settings_page" && !expectedRevision) {
        return { ok: false, code: "revision_required", httpStatus: 428, message: "缺少配置修订号 revision；请先读取设置状态再保存。" };
      }
      if (!editor || typeof editor.edit !== "function" || !entry) {
        return { ok: false, code: "config_editor_unavailable", httpStatus: 503, error: "configEditor is unavailable in this DSH profile", message: "当前 DSH profile 无法写入插件配置（configEditor 不可用）。" };
      }
      if (expectedRevision && expectedRevision !== beforeRevision && !forceOverwrite) {
        return { ok: false, code: "revision_conflict", httpStatus: 409, message: "配置已在别处发生变化（修订号不一致）；你的草稿尚未提交。请查看最新配置后选择采用或强制覆盖。", currentRevision: beforeRevision };
      }
      const checked = validateConfigPatch(beforeNormalized, patch);
      if (!checked.ok) {
        return { ok: false, code: "validation_error", httpStatus: 400, error: "validation_error", message: checked.message || "配置校验失败", fieldErrors: checked.fieldErrors, warnings: checked.warnings || [] };
      }
      const next = checked.patch;
      const changedKeys = Object.keys(next).filter((k) => JSON.stringify(beforeRaw[k]) !== JSON.stringify(next[k]));
      const afterPredicted = normalizeConfig({ ...beforeRaw, ...next });
      const impact = analyzeConfigImpact(beforeNormalized, afterPredicted, changedKeys);
      const warnings = checked.warnings || [];
      const endpointChanged = publicEndpointChange(beforeNormalized, afterPredicted, { tailscaleDnsName: supervisor.status().tailscaleDnsName || "" });
      const endpointChangedHint = endpointChanged
        ? "隧道方案或公网地址已变化：请在对话中运行 gemlatch_setup action=guide 获取新地址并在 Gemini Developer Mode 更新（本机密钥未变，完整地址不会显示在本页或日志中）。"
        : "";
      const nowIso = () => new Date().toISOString();
      settingsFormSaving = true;
      let persisted = false;
      let restartAttempted = false;
      let restarted = false;
      const appliedFieldKeys = Object.keys(afterPredicted).filter((k) => JSON.stringify(beforeNormalized[k]) !== JSON.stringify(afterPredicted[k]));
      try {
        try {
          await editor.edit(entry, (current) => ({ ...current, ...next }));
        } catch (err) {
          const message = "写入 DSH 配置失败：" + shortPublicError(err);
          setApplyState({ status: "failed", updatedAt: nowIso(), lastError: message, savedAt: applyState.savedAt });
          return { ok: false, code: "save_failed", httpStatus: 500, message, error: "save_failed" };
        }
        persisted = true;
        await new Promise((resolve) => setTimeout(resolve, 250));
        refresh();
        invalidateTailscaleInspectCache();
        healthAggregator.invalidate();
        const afterRaw = rawEditableValues();
        const revision = computeConfigRevision(afterRaw);
        let st = await inspectSetup(config);
        let stateStatus = "applied";
        let lastError = "";
        const pendingKeys = [];
        const requiresStack = impact.needsStackRestart;
        const requiresBrowser = impact.needsBrowserRestart;
        if (requiresStack) {
          const wasRunning = Boolean(supervisor.status().startedAt);
          const canTryRestart = restartRequested && (wasRunning || config.autoStart !== false || source === "tool");
          if (canTryRestart) {
            restartAttempted = true;
            settingsFormSaving = true;
            setApplyState({ status: "applying", updatedAt: nowIso(), savedAt: nowIso(), lastError: "", pendingKeys, needsBrowserRestart: requiresBrowser });
            const applied = await applySavedConfig("config-updated", source === "tool" ? true : config.autoStart !== false || wasRunning);
            st = applied.st;
            restarted = Boolean(applied.started) && isStartResultOk(applied.started, config);
            if (!restarted) {
              stateStatus = "failed";
              lastError = supervisor.status().lastError || ("托管栈未如预期启动（stage=" + st.stage + "）；配置已保存但尚未正常运行。");
            } else if (requiresBrowser) {
              stateStatus = "applied";
            }
          } else {
            pendingKeys.push(...changedKeys.filter((k) => {
              const d = settingsSchema().fields.find((f) => f.key === k);
              return d && (d.effectScope === "stack_restart" || d.effectScope === "provision_and_stack_restart");
            }));
            stateStatus = "pending_restart";
          }
        } else if (requiresBrowser) {
          stateStatus = "pending_restart";
        }
        if (requiresBrowser) pendingKeys.push(...changedKeys.filter((k) => {
          const d = settingsSchema().fields.find((f) => f.key === k);
          return d && d.effectScope === "browser_restart";
        }));
        const uniquePending = [...new Set(pendingKeys)];
        const needsBrowserRestart = requiresBrowser;
        setApplyState({ status: stateStatus, updatedAt: nowIso(), savedAt: nowIso(), lastError, pendingKeys: uniquePending, needsBrowserRestart: requiresBrowser, pendingRestart: requiresBrowser || uniquePending.length > 0 });
        let savedState = stateStatus === "failed" ? "saved_stack_failed" : needsBrowserRestart ? "saved_needs_browser_restart" : stateStatus === "pending_restart" ? "saved_pending_restart" : "saved_applied";
        const health = await healthAggregator.collect("fast");
        const downloads = getDownloadStatus();
        const out = {
          ok: true,
          code: "saved",
          saved: next,
          changedKeys,
          revision,
          restarted,
          restartRequested,
          restartAttempted,
          stage: st.stage,
          warnings,
          impact,
          endpointChanged,
          endpointChangedHint,
          needsBrowserRestart,
          applyState: publicApplyState(),
          savedState,
          health,
          downloads,
        };
        if (source === "tool") {
          out.setup = maskSetup(st, false);
          out.supervisor = supervisor.status();
          out.nextAction = nextActionText(st.stage, config, st.endpoint);
        }
        // A restart flow stamps the snapshot itself (applySavedConfig). A non-restarting
        // save acknowledges only the fields it actually persisted and checked.
        if (!restartAttempted) confirmPersistedFields(appliedFieldKeys, afterPredicted);
        log("settings-saved", { source, keys: changedKeys, restartRequested, restartAttempted, restarted, savedState });
        return out;
      } catch (err) {
        const message = (persisted ? "配置已写入，但应用过程中出错：" : "保存配置失败：") + shortPublicError(err);
        setApplyState({ status: "failed", updatedAt: nowIso(), savedAt: applyState.savedAt, lastError: message, pendingRestart: false, needsBrowserRestart: false, pendingKeys: [] });
        if (persisted) {
          // Persisted, but application did not converge. Never stamp the snapshot here:
          // leave the 2s watcher free to retry after the transient failure clears.
          try { refresh(); } catch {}
          invalidateTailscaleInspectCache();
          healthAggregator.invalidate();
          let st; try { st = await inspectSetup(config); } catch { st = { stage: "unknown" }; }
          let health = null; try { health = await healthAggregator.collect("fast"); } catch {}
          return { ok: true, code: "saved", saved: next, revision: currentRevision(), restarted, restartRequested, restartAttempted, stage: st.stage, warnings, impact, endpointChanged, endpointChangedHint, needsBrowserRestart: Boolean(impact.needsBrowserRestart), applyState: publicApplyState(), savedState: "saved_stack_failed", health, downloads: getDownloadStatus() };
        }
        return { ok: false, code: "save_failed", httpStatus: 500, message, error: "save_failed" };
      } finally {
        settingsFormSaving = false;
      }
    };
    const run = settingsSaveChain.then(task, task);
    settingsSaveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function saveSettingsFromApi(input = {}) {
    return saveSettingsInput({ ...input, source: "settings_page", expectedRevision: input.revision });
  }

  async function doConfigure(patch, restart = true) {
    return saveSettingsInput({ patch, restart, source: "tool" });
  }

  function buildTools() {
    return [
      {
        name: "gemlatch_stack",
        description:
          "Manage the GemLatch stack (gateway, annotation-preserving proxy, named tunnel, watchdog). Actions: status, start, stop, restart, url, ensure_browser.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: ["status", "start", "stop", "restart", "url", "ensure_browser"],
              description: "Lifecycle action to run.",
            },
          },
        },
        output: { schema: {}, render: textRender },
        async execute(args) {
          refresh();
          if (args.action === "url") {
            return jsonSafe({ hostname: config.effectiveTunnelProvider === "tailscale" ? (config.tailscaleHostname || supervisor.status().tailscaleDnsName || "") : config.hostname, tunnelProvider: config.effectiveTunnelProvider, providerSource: config.providerSource, enableTunnel: config.enableTunnel, endpoint: supervisor.endpoint() });
          }
          if (args.action === "ensure_browser") {
            try { return jsonSafe({ browser: await supervisor.ensureBrowserCdp(), cdpPort: config.cdpPort }); } finally { healthAggregator.invalidate(); }
          }
          if (args.action === "start") {
            const started = await supervisor.start("tool");
            healthAggregator.invalidate();
            return jsonSafe({ started, status: supervisor.status() });
          }
          if (args.action === "stop") {
            const stopped = await supervisor.stop();
            healthAggregator.invalidate();
            return jsonSafe({ stopped, status: supervisor.status() });
          }
          if (args.action === "restart") {
            await supervisor.stop();
            refresh();
            const restarted = await supervisor.start("tool-restart");
            healthAggregator.invalidate();
            return jsonSafe({ restarted, status: supervisor.status() });
          }
          return jsonSafe(supervisor.status());
        },
      },
      {
        name: "gemlatch_doctor",
        description:
          "Run the 11-point GemLatch diagnostics (files, gateway health, proxy stats, security boundary /health=403, tools/list readOnlyHint preservation, active tunnel provider, optional public probe, CDP Gemini probe, rogue approve-agent check, config consistency, key consistency).",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            includePublic: { type: "boolean", description: "Also probe the public HTTPS hostname (default false)." },
            includeCdp: { type: "boolean", description: "Also probe browser CDP and Gemini login/input state (default true)." },
          },
        },
        output: { schema: {}, render: textRender },
        async execute(args = {}) {
          refresh();
          const res = await runDoctor(config, {
            includePublic: Boolean(args.includePublic),
            includeCdp: args.includeCdp === undefined ? true : Boolean(args.includeCdp),
          });
          return jsonSafe(res);
        },
      },
      {
        name: "gemlatch_delegate",
        description:
          "Ask Gemini via GemLatch: dispatch a prompt (new chat default, or continue) with readiness wait, CDP and short rate-limit recovery. Returns the Gemini answer report. To choose the destination explicitly, pass conversation as a full https://gemini.google.com/app/<id> URL (opens a new tab if needed) or the exact title of one currently open Gemini conversation tab; mode=continue without conversation reuses the saved chat and repairs stale tab pointers after a browser restart. Ambiguous or missing destinations return an error without sending. On a fresh install call gemlatch_setup action=auto once first. Pass async:true to get {jobId,status:\"running\"} immediately and poll the same tool with jobId for a long task.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            prompt: { type: "string", description: "Inline task prompt (provide either prompt or taskFile)." },
            taskFile: { type: "string", description: "Path to a task markdown file." },
            mode: { type: "string", enum: ["new", "continue"], description: "Start a new chat or continue the saved/last chat (default new). Omit when passing conversation; mode=new conflicts with conversation." },
            conversation: { type: "string", description: "Optional explicit destination: a full https://gemini.google.com/app/<id> chat URL (opened in a new tab if not currently open) or the exact title of one currently open Gemini conversation tab (case/spacing-insensitive, ignores a trailing - Google Gemini suffix). Missing or ambiguous titles are rejected with available candidates and nothing is sent. Implies continue; do not combine with mode=new." },
            force: { type: "boolean", description: "Pass --force to supersede an active task." },
            template: { type: "string", enum: ["recon", "build", "test", "review"], description: "Optional GemLatch task template." },
            workspace: { type: "string", description: "Optional workspace path to hot-switch before delegating." },
            uiMode: { type: "string", description: "Override configured --ui-mode gate (e.g. task)." },
            webModel: { type: "string", description: "Override configured --web-model gate (e.g. Neon or Pro,Thinking)." },
            timeoutSec: { type: "integer", description: "Delegate timeout in seconds (default 600)." },
            "async": { type: "boolean", description: "Start this delegate as an independent background job and return {jobId,status:\"running\"} immediately (default false). Poll with jobId." },
            jobId: { type: "string", description: "Query a background job started by async:true; returns status running/completed/failed, and the full delegate result once finished." },
          },
        },
        output: { schema: {}, render: textRender },
        async execute(args = {}) {
          refresh();
          if (args.jobId !== undefined) return jsonSafe(getDelegateJobStatus(config.runtimeDir, args.jobId));
          const st = await inspectSetup(config);
          if (st.stage !== "ready") {
            return jsonSafe({
              ok: false,
              needsSetup: true,
              stage: st.stage,
              setup: maskSetup(st, false),
              nextAction: nextActionText(st.stage, config, st.endpoint),
              hint: "Call gemlatch_setup with action=auto, then follow its nextAction instructions.",
            });
          }
          if (args["async"] === true) {
            const jobArgs = { ...args };
            delete jobArgs["async"];
            delete jobArgs.jobId;
            try {
              return jsonSafe(startDelegateJob(config, jobArgs));
            } catch (err) {
              return jsonSafe({ ok: false, status: "failed", error: String(err && err.message ? err.message : err) });
            }
          }
          return jsonSafe(await dispatchDelegate(config, supervisor, args));
        },
      },
      {
        name: "gemlatch_setup",
        description:
          "One-time first-run setup and setup status for dsh-gemlatch. New installs default to Tailscale Funnel; existing Cloudflare identities stay on Cloudflare; provider is configurable in the settings page. Actions: status (what is missing), auto (download the core binaries, verify checksums, create allowlist + key, then for the effective provider: Tailscale requires the installed/logged-in official client and Funnel approval, or Cloudflare guides login/provisioning; start the stack and browser), cloudflare_login/provision (explicit Cloudflare only), open_browser, guide, warmup, adopt_key, configure.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: ["status", "auto", "cloudflare_login", "provision", "open_browser", "warmup", "adopt_key", "guide", "configure"],
              description: "Setup action.",
            },
            patch: {
              type: "object",
              additionalProperties: true,
              description: "For action=configure: config fields to save through the DSH config editor, e.g. { hostname, workspace, mention }. All fields are volatile; the stack is restarted when restart is true.",
            },
            restart: { type: "boolean", description: "For action=configure: restart the managed stack after saving (default true)." },
            keyPrefix: {
              type: "string",
              description:
                "For action=adopt_key: the 6 leading characters of the rejected MCP key (doctor check 11). Never the full key.",
            },
            run: {
              type: "boolean",
              description: "For action=warmup: actually run the delegate (default true); false only returns the prompt.",
            },
            forceVisible: {
              type: "boolean",
              description: "For action=open_browser: bring the browser window to the foreground (needed to answer a card).",
            },
            timeoutSec: { type: "number", description: "For action=warmup: delegate timeout in seconds (default 600)." },
          },
        },
        output: { schema: {}, render: textRender },
        async execute(args) {
          refresh();
          if (args.action === "auto") return jsonSafe(await doAuto());
          if (args.action === "cloudflare_login") {
            return jsonSafe(await cloudflareLogin(config, 15000));
          }
          if (args.action === "provision") {
            const p = await provisionCloudflare(config);
            if (p && p.ok) refresh();
            return jsonSafe(p);
          }
          if (args.action === "open_browser") return jsonSafe(await doOpenBrowser(args.forceVisible === true));
          if (args.action === "warmup") return jsonSafe(await doWarmup(args));
          if (args.action === "adopt_key") return jsonSafe(await doAdoptKey(args));
          if (args.action === "configure") {
            return jsonSafe(await doConfigure(args.patch, args.restart === undefined ? true : Boolean(args.restart)));
          }
          if (args.action === "guide") {
            const guide = getSetupGuide(config, "all");
            const st = await inspectSetup(config);
            guide.firstRun = config.effectiveTunnelProvider === "tailscale"
              ? [
                  "1. 新安装默认 Tailscale Funnel：插件只下载 gemlatch.exe（校验 SHA-256），生成 allowlist.toml 与 secret.key；不要求自有域名、Cloudflare 账号或 cloudflared.exe。",
                  "2. 请先在本机安装官方 Tailscale 客户端并用个人 SSO 登录加入 tailnet（当前仍由人工安装/登录；插件不会自动安装、不会绕过登录）。保持 DSH 在管理员权限下运行可配置 Funnel。",
                  "3. 打开 DSH → 设置 → GemLatch，在核心接入确认 workspace（授权目录）与 mention。隧道方案保持 auto 即新装默认 Tailscale；有旧 Cloudflare 身份时 auto 会沿用；可显式选 tailscale。",
                  "4. 调用 gemlatch_setup action=auto（或 gemlatch_stack action=start）：首次使用 Funnel 时按官方提示打开批准链接，由 tailnet 管理员在浏览器同意启用；插件会核验映射并记录归属。",
                  "5. 打开 https://gemini.google.com/devmode → Developer Mode → 新建 Custom MCP App，名称填 mention，URL 填下面本次 guide 返回的 endpoint（Streamable HTTP）；切换隧道方案后旧地址会改变，需要更新这里。应显示 18 个工具（与 /health 的 tools 一致）。",
                  "6. 回到 DSH 调用 gemlatch_delegate。Tailscale Funnel 是公网入口，访问凭据在完整 URL 中，请勿截图/公开或粘贴到日志；可在设置页只读查看健康状态。",
                ]
              : [
                  "1. 你选择了 Cloudflare Tunnel：插件会下载 gemlatch.exe 与 cloudflared.exe（校验 SHA-256），生成 allowlist.toml 与 secret.key。未选择 Cloudflare 时不会下载 cloudflared.exe。",
                  "2. 在 DSH 设置 → GemLatch 确认 Cloudflare 公网域名 hostname（在 Cloudflare 托管的一枚子域名）、workspace 与 mention；或让助手调用 gemlatch_setup action=configure 保存。",
                  "3. 调用 gemlatch_setup action=auto：Cloudflare 首次需浏览器授权选择域名 zone，随后创建/复用命名隧道、写 DNS 和受管 cloudflared 配置并启动。",
                  "4. 浏览器会自动打开 Gemini。用 Google 账号登录（必须 English (US) 界面语言、美国地区且 18+、个人 Gmail、已开启 Gemini 应用活动）。",
                  "5. 打开 https://gemini.google.com/devmode → Developer Mode → 新建 Custom MCP App，名称填 mention，URL 填下面 endpoint（Streamable HTTP）；应显示 18 个工具（与 /health 的 tools 一致）。",
                  "6. 回到 DSH 调用 gemlatch_delegate。以后重启 DSH 会自动拉起整套链路。",
                ];
            guide.endpoint = st.endpoint;
            guide.currentStage = st.stage;
            guide.nextAction = nextActionText(st.stage, config, st.endpoint);
            guide.devmodeUrl = "https://gemini.google.com/devmode";
            return jsonSafe(guide);
          }
          return jsonSafe(await firstRunReport());
        },
      },
      {
        name: "gemlatch_setup_guide",
        description:
          "Return step-by-step instructions, warmup prompt, and DSH CUA Level-4 automation recipe for Gemini Developer Mode schema sync and one-time Always allow warmup.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            step: {
              type: "string",
              enum: ["all", "devmode_sync", "warmup"],
              description: "Which guide section to retrieve (default all).",
            },
          },
        },
        output: { schema: {}, render: textRender },
        async execute(args = {}) {
          refresh();
          return jsonSafe(getSetupGuide(config, args.step || "all"));
        },
      },
    ];
  }

  ctx.effect(() => {
    let disposed = false;
    if (config.autoStart) {
      (async () => {
        try {
          await ensureLocalAssets(config, (m) => log("bootstrap-asset", { message: m }));
          if (disposed) return;
          refresh();
          let st = await inspectSetup(config);
          if (disposed) return;
          if (st.stage === "cloudflare_provision") {
            const p = await provisionCloudflare(config);
            log("bootstrap-provision", { ok: p && p.ok });
            if (disposed) return;
            if (p && p.ok) {
              refresh();
              st = await inspectSetup(config);
            }
          }
          if (disposed) return;
          if (st.stage === "ready") {
            await supervisor.start("plugin-activate");
          } else {
            log("setup-incomplete", { stage: st.stage, next: nextActionText(st.stage, config, st.endpoint) });
          }
        } catch (err) {
          supervisor.log("activate-failed", { err: String(err) });
        }
      })();
    }
    return () => {
      disposed = true;
      cancelCloudflareLogin();
      return supervisor.stop();
    };
  }, "dsh-gemlatch: managed stack lifecycle");

  for (const def of buildTools()) {
    ctx.effect(() => ctx.tools.register(def), "dsh-gemlatch: register tool " + def.name);
  }

  const settingsApi = {
    getState: () => getSettingsState(),
    getHealth: (mode) => getSettingsHealth(mode),
    saveConfig: (input) => saveSettingsFromApi(input),
  };
  // Optional host service: fake/minimal Contexts without inject keep working. Routes are
  // authenticated by DSH (auth:"required") and live under the local GUI origin, never behind the MCP proxy.
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webCtx) => {
      webCtx.effect(() => registerGemlatchRoutes(webCtx.webServer, settingsApi), "dsh-gemlatch: authenticated settings and health routes");
    });
  }

  // Optional embedded skill: same pattern as webServer below. A minimal/test host without
  // skills still runs the plugin; the provider is unregistered with this effect's lifetime.
  if (typeof ctx.inject === "function") {
    ctx.inject(["skills"], (skillsCtx) => {
      if (!skillsCtx || typeof skillsCtx.effect !== "function") return;
      skillsCtx.effect(() => {
        let dispose = null;
        try {
          dispose = registerSetupSkill(skillsCtx.skills);
        } catch (err) {
          log("setup-skill-register-failed", { err: String(err) });
        }
        setupSkillAvailable = Boolean(dispose);
        return () => {
          setupSkillAvailable = false;
          if (typeof dispose === "function") dispose();
        };
      }, "dsh-gemlatch: embedded gemlatch-setup skill");
    });
  }

  // DSH applies volatile field edits in place (without re-running apply). Watch for
  // settings-form saves and reconverge the managed stack on the new configuration.
  ctx.effect(() => {
    let reconfiguring = false;
    const timer = setInterval(async () => {
      if (reconfiguring || settingsFormSaving) return;
      try {
        refresh();
      } catch (err) {
        log("config-refresh-failed", { err: String(err) });
        return;
      }
      // Compare against the snapshot we actually converged on, not against the
      // previous value of config (a tool handler may have refreshed it already).
      if (JSON.stringify(config) === lastAppliedSnapshot) return;
      reconfiguring = true;
      setApplyState({ status: "applying", updatedAt: new Date().toISOString(), lastError: "" });
      try {
        log("settings-changed", { reason: "volatile settings form" });
        await applySavedConfig("settings-changed", false);
        healthAggregator.invalidate();
        const st = supervisor.status();
        setApplyState({ status: st.lastError && st.gateway !== "gateway:owned" ? "failed" : "applied", updatedAt: new Date().toISOString(), lastError: st.lastError || "" });
      } catch (err) {
        setApplyState({ status: "failed", updatedAt: new Date().toISOString(), lastError: String(err && err.message ? err.message : err) });
        log("settings-reconfigure-failed", { err: String(err) });
      } finally {
        reconfiguring = false;
      }
    }, 2000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, "dsh-gemlatch: reconverge after settings form saves");
}

// Standalone worker entry used only by startDelegateJob(): node index.js --gemlatch-job <spec>.
if (isDelegateJobInvocation()) {
  runDelegateJobSpec(String(process.argv[3] || "")).then(
    () => process.exit(0),
    (err) => {
      try { process.stderr.write(String(err && err.stack ? err.stack : err) + "\n"); } catch {}
      process.exit(1);
    },
  );
}
