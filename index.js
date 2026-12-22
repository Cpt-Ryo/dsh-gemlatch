import z from "@deepseek-ai/schemastery";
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
  enableBrowserAutoLaunch: z.boolean().default(true).volatile(),
  browserMode: z.string().default("background").volatile(),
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
  "runtimeDir", "enableTunnel", "enableBrowserAutoLaunch",
  "browserMode", "autoApproveCards", "autoApproveMode", "tunnelProtocol", "downloadMirrorBase",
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
  const markApplied = () => {
    lastAppliedSnapshot = JSON.stringify(config);
  };
  const refresh = () => {
    Object.assign(config, normalizeConfig(toPlain(rawConfig)));
  };
  const supervisor = new GemLatchSupervisor(config);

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
      markApplied();
    }
  }

  async function doOpenBrowser(forceVisible = false) {
    refresh();
    const browser = await supervisor.ensureBrowserCdp(forceVisible);
    let ready = false;
    if (browser === "launched" || browser === "already-open") {
      ready = await supervisor.waitGeminiReady(30000, { notLoggedInGraceProbes: 3 });
    }
    const probe = await probeCdp(config);
    return { browser, geminiReady: ready, probe, cdpPort: config.cdpPort };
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
    const delegateEnabled = allowlistCfg.enableDelegate === true;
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

  async function doConfigure(patch, restart = true) {
    refresh();
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return { ok: false, error: "patch must be an object of dsh-gemlatch config fields" };
    }
    const allowed = new Set(FIELDS);
    const next = {};
    for (const [key, value] of Object.entries(patch)) {
      if (allowed.has(key)) next[key] = value;
    }
    if (Object.keys(next).length === 0) return { ok: false, error: "no recognised config fields in patch" };
    if (Object.prototype.hasOwnProperty.call(next, "hostname")) next.hostname = normalizeHostname(next.hostname);
    const editor = ctx.get("configEditor");
    const entry = ctx.fiber && ctx.fiber.entry;
    if (!editor || typeof editor.edit !== "function" || !entry) {
      return { ok: false, error: "configEditor is unavailable in this DSH profile" };
    }
    settingsFormSaving = true;
    try {
      await editor.edit(entry, (current) => ({ ...current, ...next }));
      await new Promise((resolve) => setTimeout(resolve, 250));
      refresh();
      let restarted = false;
      let st = await inspectSetup(config);
      if (restart) {
        const applied = await applySavedConfig("config-updated", true);
        st = applied.st;
        restarted = isStartResultOk(applied.started, config);
      } else {
        markApplied();
      }
      return {
        ok: true,
        saved: next,
        restarted,
        stage: st.stage,
        setup: maskSetup(st, false),
        supervisor: supervisor.status(),
        nextAction: nextActionText(st.stage, config, st.endpoint),
      };
    } finally {
      settingsFormSaving = false;
    }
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
            return jsonSafe({ hostname: config.hostname, enableTunnel: config.enableTunnel, endpoint: supervisor.endpoint() });
          }
          if (args.action === "ensure_browser") {
            return jsonSafe({ browser: await supervisor.ensureBrowserCdp(), cdpPort: config.cdpPort });
          }
          if (args.action === "start") {
            return jsonSafe({ started: await supervisor.start("tool"), status: supervisor.status() });
          }
          if (args.action === "stop") {
            return jsonSafe({ stopped: await supervisor.stop(), status: supervisor.status() });
          }
          if (args.action === "restart") {
            await supervisor.stop();
            refresh();
            return jsonSafe({ restarted: await supervisor.start("tool-restart"), status: supervisor.status() });
          }
          return jsonSafe(supervisor.status());
        },
      },
      {
        name: "gemlatch_doctor",
        description:
          "Run the 10-point GemLatch diagnostics (files, gateway health, proxy stats, security boundary /health=403, tools/list readOnlyHint preservation, tunnel, optional public probe, CDP Gemini probe, rogue approve-agent check, config consistency).",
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
          "Ask Gemini via GemLatch: dispatch a prompt (new chat default, or continue) with readiness wait, CDP and short rate-limit recovery. Returns the Gemini answer report. On a fresh install call gemlatch_setup action=auto once first.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            prompt: { type: "string", description: "Inline task prompt (provide either prompt or taskFile)." },
            taskFile: { type: "string", description: "Path to a task markdown file." },
            mode: { type: "string", enum: ["new", "continue"], description: "Start a new chat or continue the active chat (default new)." },
            force: { type: "boolean", description: "Pass --force to supersede an active task." },
            template: { type: "string", enum: ["recon", "build", "test", "review"], description: "Optional GemLatch task template." },
            workspace: { type: "string", description: "Optional workspace path to hot-switch before delegating." },
            uiMode: { type: "string", description: "Override configured --ui-mode gate (e.g. task)." },
            webModel: { type: "string", description: "Override configured --web-model gate (e.g. Neon or Pro,Thinking)." },
            timeoutSec: { type: "integer", description: "Delegate timeout in seconds (default 600)." },
          },
        },
        output: { schema: {}, render: textRender },
        async execute(args = {}) {
          refresh();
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
          return jsonSafe(await dispatchDelegate(config, supervisor, args));
        },
      },
      {
        name: "gemlatch_setup",
        description:
          "One-time first-run setup and setup status for dsh-gemlatch. Actions: status (what is missing), auto (download binaries, verify checksums, create allowlist + key, request Cloudflare login, provision named tunnel + DNS + config, start the stack and browser), cloudflare_login, provision, open_browser, guide (step-by-step Chinese instructions for Google login and Gemini Developer Mode MCP App registration).",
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
            guide.firstRun = [
              "1. 安装插件后，插件会自动下载 gemlatch.exe、cloudflared.exe（校验 SHA-256），生成 allowlist.toml 与 secret.key。",
              "2. 打开 DSH → 插件 → dsh-gemlatch → 配置（Configure）：填 hostname（你在 Cloudflare 托管的一枚子域名，如 gemini.example.com）、workspace（授权 Gemini 读写的目录）、mention（给 Gemini 里这个 MCP App 起的名字，默认 Gemlatch），保存。",
              "3. 让 DSH 助手调用 gemlatch_setup action=auto：会打开 Cloudflare 授权页，选择域名所在的 zone → Authorize，接下来自动创建 tunnel、写 DNS 和 cloudflared 配置并启动。",
              "4. 浏览器会自动打开 Gemini。用 Google 账号登录（必须 English (US) 界面语言、美国地区且 18+、个人 Gmail、已开启 Gemini 应用活动）。",
              "5. 打开 https://gemini.google.com/devmode → Developer Mode → 新建 Custom MCP App，名称填 mention 的值，URL 填下面的 endpoint（Streamable HTTP）→ 应显示 10 个工具 → 保存。",
              "6. 回到 DSH，直接让助手调用 gemlatch_delegate 就行。以后重启 DSH 会自动拉起整套链路，无需再配置。",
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
    if (config.autoStart) {
      (async () => {
        try {
          await ensureLocalAssets(config, (m) => log("bootstrap-asset", { message: m }));
          refresh();
          let st = await inspectSetup(config);
          if (st.stage === "cloudflare_provision") {
            const p = await provisionCloudflare(config);
            log("bootstrap-provision", { ok: p && p.ok });
            if (p && p.ok) {
              refresh();
              st = await inspectSetup(config);
            }
          }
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
      cancelCloudflareLogin();
      return supervisor.stop();
    };
  }, "dsh-gemlatch: managed stack lifecycle");

  for (const def of buildTools()) {
    ctx.effect(() => ctx.tools.register(def), "dsh-gemlatch: register tool " + def.name);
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
      try {
        log("settings-changed", { reason: "volatile settings form" });
        await applySavedConfig("settings-changed", false);
      } catch (err) {
        log("settings-reconfigure-failed", { err: String(err) });
      } finally {
        reconfiguring = false;
      }
    }, 2000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, "dsh-gemlatch: reconverge after settings form saves");
}
