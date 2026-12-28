window.__ModuleLoader__.load({
  id: "dsh-gemlatch",
  factory: function (require) {
    "use strict";
    const React = require("react");
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const useMemo = React.useMemo;

    // Pure save feedback; kept top-level so each branch can be exercised without a browser.
  function savedFeedback(savedState, data) {
    const stateName = savedState || "";
    const lastError = data.applyState && data.applyState.lastError ? data.applyState.lastError : "";
    const endpointNote = data && data.endpointChanged && data.endpointChangedHint ? " " + data.endpointChangedHint : "";
    if (stateName === "saved_stack_failed") {
      return { kind: "error", title: "配置已保存，但托管栈未能启动", message: (lastError ? "原因：" + lastError + " " : "") + "配置本身已安全落盘。请查看下方健康状态与提示，问题修复后可重新启动托管栈。" + endpointNote };
    }
    if (stateName === "saved_needs_browser_restart") {
      return { kind: "warning", title: "已保存；需要重开专用浏览器", message: (data.restarted ? "托管栈已重启。" : "") + "浏览器启动模式、无头或路径相关设置不会随托管栈重启生效；请关闭专用浏览器后重新启动 GemLatch 栈。自动点卡与其它配置仍按已保存状态工作。" + endpointNote };
    }
    if (stateName === "saved_pending_restart") {
      return { kind: "info", title: "已保存；更改尚未应用", message: "新配置已保存，但需要重启托管栈才能生效。再次编辑并保存时可勾选“保存后自动应用并重启托管栈”，或稍后手动重启 GemLatch 栈。" + endpointNote };
    }
    if (data.restarted) return { kind: "success", title: "已保存并应用", message: "托管栈已按新配置重启，下方状态已刷新。" + endpointNote };
    return { kind: "success", title: "已保存", message: "配置已保存；下次派单或后续读取时生效，无需重启托管栈。" + endpointNote };
  }

  const API_PREFIX = "/api/plugins/dsh-gemlatch";
    const POLL_MS = 10000;
    const PUBLIC_COOLDOWN_MS = 5000;
    const STATUS_META = {
      ok: { label: "正常", glyph: "✓", tone: "ok" },
      degraded: { label: "降级", glyph: "!", tone: "warn" },
      fail: { label: "异常", glyph: "×", tone: "error" },
      idle: { label: "未运行", glyph: "–", tone: "idle" },
      unknown: { label: "未知", glyph: "?", tone: "unknown" },
    };
    const OVERALL_COPY = {
      ok: "核心机制均已就绪。",
      degraded: "有机制降级，或仍有状态尚未确认，请查看下方建议。",
      fail: "存在异常，请优先处理下方标记为异常的项目。",
      idle: "托管栈当前未运行；配置仍然可以查看和编辑。",
      unknown: "状态尚未确认，请稍后刷新或检查连接。",
    };
    const SAVED_STATE_COPY = {
      saved_applied: "已保存并应用。",
      saved_pending_restart: "已保存，等待应用。",
      saved_needs_browser_restart: "已保存；专用浏览器需要重开。",
      saved_stack_failed: "已保存，但托管栈没有成功启动。",
    };

    function statusMeta(status) {
      return STATUS_META[status] || STATUS_META.unknown;
    }

    function errorMessage(error) {
      if (!error) return "未知错误";
      if (typeof error === "string") return error;
      return error.message || String(error);
    }

    function fmtTime(value) {
      if (!value) return "尚未";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return "尚未";
      return date.toLocaleTimeString("zh-CN", { hour12: false });
    }

    function fmtBytes(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return "0 B";
      if (n < 1024) return Math.round(n) + " B";
      if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
      if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
      return (n / 1073741824).toFixed(2) + " GB";
    }

    function isActiveDownload(d) {
      return Boolean(d && (d.phase === "starting" || d.phase === "downloading"));
    }

    async function getJson(path, signal) {
      const response = await fetch(API_PREFIX + path, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: signal,
      });
      let body = null;
      try { body = await response.json(); } catch (_) { body = null; }
      if (!response.ok || !body || body.ok === false) {
        const err = new Error((body && (body.message || body.error)) || ("HTTP " + response.status));
        err.status = response.status;
        err.body = body;
        throw err;
      }
      return body;
    }

    async function postConfig(payload) {
      let response;
      try {
        response = await fetch(API_PREFIX + "/config", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch (error) {
        return { status: 0, body: null, networkError: errorMessage(error) };
      }
      let body = null;
      try { body = await response.json(); } catch (_) { body = null; }
      return { status: response.status, body: body, networkError: body ? "" : "服务返回了无法解析的响应" };
    }

    const SETUP_SKILL_COMMAND = "/gemlatch-setup";
    const SETUP_LAUNCH_TTL_MS = 15000;
    const setupLaunchBridge = { pending: null, listeners: new Set() };
    let setupWorkspaceApi = null;
    function notifySetupLaunch(event) {
      setupLaunchBridge.listeners.forEach(function (listener) { try { listener(event); } catch (_) { /* a closed settings view must not affect the coordinator */ } });
    }
    function clearSetupLaunch(entry) {
      const pending = setupLaunchBridge.pending;
      if (!pending || (entry && pending !== entry)) return;
      if (pending.timer) clearTimeout(pending.timer);
      setupLaunchBridge.pending = null;
    }
    function createSetupNonce() {
      const bytes = new Uint8Array(4);
      const source = typeof globalThis !== "undefined" ? globalThis.crypto : null;
      if (source && typeof source.getRandomValues === "function") source.getRandomValues(bytes);
      else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
      return Array.prototype.map.call(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    }
    function beginSetupLaunch() {
      clearSetupLaunch();
      const now = Date.now();
      const nonce = createSetupNonce();
      const entry = { id: nonce, prompt: SETUP_SKILL_COMMAND + " 请引导我完成 GemLatch 初次配置（会话标识: " + nonce + "）", createdAt: now, expiresAt: now + SETUP_LAUNCH_TTL_MS, consumed: false, timer: null };
      setupLaunchBridge.pending = entry;
      entry.timer = setTimeout(function () {
        if (setupLaunchBridge.pending !== entry) return;
        setupLaunchBridge.pending = null;
        notifySetupLaunch({ type: "expired", id: entry.id });
      }, SETUP_LAUNCH_TTL_MS);
      if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
      return entry;
    }
    function subscribeSetupLaunch(listener) {
      setupLaunchBridge.listeners.add(listener);
      return function () { setupLaunchBridge.listeners.delete(listener); };
    }
    function GemLatchSetupLaunchCoordinator(props) {
      const rawInput = typeof props.useInput === "function" ? props.useInput(function (state) { return state; }) : null;
      const draft = rawInput && typeof rawInput.draft === "string" ? rawInput.draft : "";
      const phase = rawInput && rawInput.phase ? rawInput.phase : "plain";
      const attachmentCount = rawInput && Array.isArray(rawInput.attachmentIds) ? rawInput.attachmentIds.length : 0;
      const actions = props.inputActions;
      useEffect(function () {
        const pending = setupLaunchBridge.pending;
        if (!pending || pending.consumed) return;
        if (Date.now() > pending.expiresAt) {
          clearSetupLaunch(pending);
          notifySetupLaunch({ type: "expired", id: pending.id });
          return;
        }
        // Only our exact, untouched draft in its reusable blank may be submitted. Any other draft or attachment is never modified.
        if (phase !== "plain" || attachmentCount > 0) return;
        if (!actions || typeof actions.submit !== "function") return;
        if (draft !== pending.prompt) return;
        pending.consumed = true;
        clearSetupLaunch(pending);
        try {
          actions.submit();
          notifySetupLaunch({ type: "submitted", id: pending.id });
        } catch (error) {
          notifySetupLaunch({ type: "failed", id: pending.id, message: errorMessage(error) });
        }
      }, [draft, phase, attachmentCount, actions]);
      return null;
    }

    const GL_CSS = `
      .gl-root, .gl-root * { box-sizing: border-box; }
      .gl-root { width: 100%; max-width: 100%; min-width: 0; color: var(--dsw-alias-label-primary, #1d2430); font-family: inherit; font-size: 13px; line-height: 1.55; display: flex; flex-direction: column; gap: 18px; padding: 6px 0 18px; overflow-wrap: anywhere; }
      .gl-root button, .gl-root input, .gl-root select { font-family: inherit; }
      .gl-root button:focus-visible, .gl-root input:focus-visible, .gl-root select:focus-visible, .gl-root summary:focus-visible { outline: 2px solid var(--dsw-alias-link, #2f6feb); outline-offset: 2px; }
      .gl-hero { position: relative; overflow: hidden; border-radius: 16px; border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1, rgba(128,128,128,.24))); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-card-fill, rgba(127,127,127,.08))); background-image: linear-gradient(135deg, color-mix(in srgb, var(--gl-accent, #3970c9) 11%, transparent), transparent 58%); padding: 18px 18px 16px; display: flex; flex-direction: column; gap: 14px; --gl-accent: var(--dsw-alias-state-success-primary, #2b8a55); }
      .gl-hero.gl-accent-degraded { --gl-accent: var(--dsw-alias-state-warn-primary, #b7791f); }
      .gl-hero.gl-accent-fail { --gl-accent: var(--dsw-alias-state-error-primary, #c43d3d); }
      .gl-hero.gl-accent-idle, .gl-hero.gl-accent-unknown { --gl-accent: var(--dsw-alias-state-idle-primary, #6d7784); }
      .gl-heroTop { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .gl-titleBlock { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .gl-titleLine { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0; }
      .gl-title { font-size: 21px; line-height: 28px; font-weight: 650; letter-spacing: -0.02em; margin: 0; }
      .gl-subtitle { margin: 0; color: var(--dsw-alias-label-secondary, #5c6674); font-size: 12.5px; }
      .gl-version { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); color: var(--dsw-alias-label-secondary, #5c6674); font-size: 11px; font-weight: 550; white-space: nowrap; }
      .gl-overallRow { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .gl-overallOrb { width: 38px; height: 38px; flex: none; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; font-size: 19px; font-weight: 650; color: var(--gl-tone, var(--dsw-alias-state-success-primary, #2b8a55)); background: var(--gl-tone-bg, color-mix(in srgb, var(--gl-tone, #2b8a55) 14%, transparent)); border: 1px solid var(--gl-tone-border, color-mix(in srgb, var(--gl-tone, #2b8a55) 28%, transparent)); }
      .gl-overallText { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
      .gl-overallLabel { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 15px; font-weight: 650; line-height: 22px; }
      .gl-overallDesc { color: var(--dsw-alias-label-secondary, #5c6674); font-size: 12.5px; }
      .gl-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .gl-btn { appearance: none; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3)); border-radius: 9px; padding: 6px 11px; min-height: 32px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit); font-size: 12.5px; font-weight: 550; line-height: 18px; cursor: pointer; white-space: nowrap; transition: background .15s ease, border-color .15s ease, opacity .15s ease; }
      .gl-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1)); }
      .gl-btn:disabled { opacity: .48; cursor: not-allowed; }
      .gl-btnPrimary { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-link, #2f6feb)); border-color: transparent; color: var(--dsw-alias-label-primary-foreground, #fff); }
      .gl-btnPrimary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-link, #2f6feb)); filter: brightness(1.04); }
      .gl-btnGhost { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary, #5c6674); }
      .gl-btnDanger { color: var(--dsw-alias-state-error-primary, #c43d3d); }
      .gl-btnSmall { min-height: 26px; padding: 2px 8px; font-size: 11.5px; border-radius: 7px; }
      .gl-tone { --gl-tone: var(--dsw-alias-state-success-primary, #2b8a55); --gl-tone-bg: color-mix(in srgb, var(--gl-tone) 13%, transparent); --gl-tone-border: color-mix(in srgb, var(--gl-tone) 30%, transparent); }
      .gl-tone-ok { --gl-tone: var(--dsw-alias-state-success-primary, #2b8a55); --gl-tone-bg: color-mix(in srgb, var(--gl-tone) 13%, transparent); --gl-tone-border: color-mix(in srgb, var(--gl-tone) 30%, transparent); }
      .gl-tone-warn { --gl-tone: var(--dsw-alias-state-warn-primary, #b7791f); --gl-tone-bg: color-mix(in srgb, var(--gl-tone) 14%, transparent); --gl-tone-border: color-mix(in srgb, var(--gl-tone) 32%, transparent); }
      .gl-tone-error { --gl-tone: var(--dsw-alias-state-error-primary, #c43d3d); --gl-tone-bg: color-mix(in srgb, var(--gl-tone) 12%, transparent); --gl-tone-border: color-mix(in srgb, var(--gl-tone) 30%, transparent); }
      .gl-tone-idle, .gl-tone-unknown { --gl-tone: var(--dsw-alias-state-idle-primary, #6d7784); --gl-tone-bg: color-mix(in srgb, var(--gl-tone) 12%, transparent); --gl-tone-border: color-mix(in srgb, var(--gl-tone) 28%, transparent); }
      .gl-meta { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11.5px; }
      .gl-meta strong { color: var(--dsw-alias-label-secondary, #5c6674); font-weight: 550; }
      .gl-chip { display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.2)); color: var(--dsw-alias-label-secondary, #5c6674); font-size: 11px; line-height: 18px; white-space: nowrap; }
      .gl-banner { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.22)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06)); color: var(--dsw-alias-label-primary, inherit); font-size: 12.5px; }
      .gl-banner-icon { flex: none; width: 19px; height: 19px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; font-size: 12px; font-weight: 700; background: var(--gl-tone-bg); color: var(--gl-tone); margin-top: 1px; }
      .gl-bannerBody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
      .gl-bannerTitle { font-weight: 650; }
      .gl-bannerText { color: var(--dsw-alias-label-secondary, #5c6674); }
      .gl-bannerActions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
      .gl-banner.gl-kind-error { border-color: var(--dsw-alias-state-error-secondary, color-mix(in srgb, var(--dsw-alias-state-error-primary, #c43d3d) 36%, transparent)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c43d3d) 7%, var(--dsw-alias-bg-layer-1, transparent)); }
      .gl-banner.gl-kind-warning { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b7791f) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b7791f) 8%, var(--dsw-alias-bg-layer-1, transparent)); }
      .gl-banner.gl-kind-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2b8a55) 36%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2b8a55) 7%, var(--dsw-alias-bg-layer-1, transparent)); }
      .gl-banner.gl-kind-info { border-color: color-mix(in srgb, var(--dsw-alias-link, #2f6feb) 30%, transparent); background: color-mix(in srgb, var(--dsw-alias-link, #2f6feb) 6%, var(--dsw-alias-bg-layer-1, transparent)); }
      .gl-downloads { display: flex; flex-direction: column; gap: 8px; }
      .gl-download { padding: 10px 12px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22)); background: var(--dsw-alias-card-fill, rgba(127,127,127,.06)); display: flex; flex-direction: column; gap: 6px; }
      .gl-downloadTop { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; flex-wrap: wrap; }
      .gl-downloadMeta { color: var(--dsw-alias-label-tertiary, #7d8794); }
      .gl-progress { height: 6px; border-radius: 999px; overflow: hidden; background: var(--dsw-alias-border-l1, rgba(128,128,128,.2)); }
      .gl-progress > span { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-link, #2f6feb); transition: width .35s ease; }
      .gl-skeleton { border-radius: 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2)); background: linear-gradient(100deg, var(--dsw-alias-bg-layer-1, rgba(127,127,127,.05)) 25%, var(--dsw-alias-card-fill, rgba(127,127,127,.12)) 40%, var(--dsw-alias-bg-layer-1, rgba(127,127,127,.05)) 55%); background-size: 300% 100%; animation: gl-shimmer 1.7s infinite linear; }
      @keyframes gl-shimmer { from { background-position: 100% 0; } to { background-position: 0 0; } }
      @media (prefers-reduced-motion: reduce) { .gl-skeleton { animation: none; } .gl-root * { scroll-behavior: auto !important; transition: none !important; } }
      .gl-skelTitle { height: 74px; }
      .gl-skelCard { height: 118px; }
      .gl-sectionHead { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
      .gl-h2 { margin: 0; font-size: 16.5px; line-height: 24px; font-weight: 650; letter-spacing: -0.01em; display: flex; align-items: center; gap: 7px; }
      .gl-sectionNote { margin: 3px 0 0; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 12px; }
      .gl-legend { display: flex; align-items: center; gap: 5px 10px; flex-wrap: wrap; max-width: 310px; justify-content: flex-end; }
      .gl-legendItem { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-secondary, #5c6674); font-size: 11.5px; white-space: nowrap; }
      .gl-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--gl-tone, #7d8794); flex: none; }
      .gl-healthGrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 232px), 1fr)); gap: 10px; align-items: stretch; }
      .gl-healthCard { min-width: 0; display: flex; flex-direction: column; gap: 8px; padding: 13px 14px 11px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22)); border-top: 3px solid var(--gl-tone, #7d8794); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-card-fill, rgba(127,127,127,.06))); }
      .gl-healthCard.gl-state-fail { border-color: var(--gl-tone-border, rgba(196,61,61,.3)); border-top-color: var(--gl-tone, #c43d3d); }
      .gl-healthCard.gl-state-degraded { border-color: var(--gl-tone-border, rgba(183,121,31,.3)); border-top-color: var(--gl-tone, #b7791f); }
      .gl-cardTop { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
      .gl-cardTitleWrap { display: flex; align-items: center; gap: 7px; min-width: 0; }
      .gl-cardTitle { margin: 0; font-size: 13.5px; line-height: 20px; font-weight: 650; }
      .gl-badge { display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 999px; white-space: nowrap; flex: none; background: var(--gl-tone-bg, rgba(127,127,127,.1)); color: var(--gl-tone, #5c6674); font-size: 11px; line-height: 19px; font-weight: 600; }
      .gl-cardSummary { margin: 0; color: var(--dsw-alias-label-primary, inherit); font-size: 12.5px; line-height: 1.55; min-height: 38px; }
      .gl-hint { color: var(--dsw-alias-label-secondary, #5c6674); font-size: 11.5px; line-height: 1.55; padding: 7px 8px; border-radius: 8px; background: var(--gl-tone-bg, rgba(127,127,127,.07)); }
      .gl-hintLabel { font-weight: 650; color: var(--gl-tone, inherit); margin-right: 3px; }
      .gl-cardMeta { display: flex; gap: 5px 10px; flex-wrap: wrap; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11px; }
      .gl-details { margin-top: 1px; padding-top: 7px; border-top: 1px dashed var(--dsw-alias-border-l1, rgba(128,128,128,.22)); }
      .gl-details > summary { cursor: pointer; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11.5px; user-select: none; width: fit-content; }
      .gl-details pre { margin: 8px 0 0; max-height: 220px; overflow: auto; padding: 9px 10px; border-radius: 8px; background: var(--dsw-alias-bg-base, rgba(127,127,127,.08)); color: var(--dsw-alias-label-secondary, #5c6674); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
      .gl-configTools { display: flex; flex-direction: column; gap: 10px; margin-bottom: 12px; }
      .gl-configToolRow { display: flex; align-items: center; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; }
      .gl-anchors { display: flex; flex-wrap: wrap; gap: 5px; }
      .gl-anchor { appearance: none; border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary, #5c6674); border-radius: 7px; padding: 3px 7px; font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; line-height: 18px; }
      .gl-anchor:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1)); color: var(--dsw-alias-label-primary, inherit); }
      .gl-anchorDot { width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary, #b7791f); }
      .gl-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, #5c6674); cursor: pointer; user-select: none; }
      .gl-check input { accent-color: var(--dsw-alias-link, #2f6feb); width: 14px; height: 14px; margin: 0; }
      .gl-groups { display: flex; flex-direction: column; gap: 12px; }
      .gl-group { border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1, rgba(128,128,128,.22))); border-radius: 13px; background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-card-fill, rgba(127,127,127,.05))); overflow: hidden; scroll-margin-top: 12px; }
      .gl-groupHead { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; }
      .gl-groupToggle { display: flex; align-items: center; gap: 8px; min-width: 0; text-align: left; flex: 1; appearance: none; background: transparent; border: 0; padding: 0; color: inherit; cursor: pointer; }
      .gl-chevron { width: 16px; height: 16px; flex: none; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary, #7d8794); transition: transform .16s ease; }
      .gl-chevron.is-open { transform: rotate(90deg); }
      .gl-groupTitles { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .gl-groupTitleLine { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .gl-groupTitle { margin: 0; font-size: 13.5px; line-height: 20px; font-weight: 650; }
      .gl-groupDesc { margin: 0; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11.5px; line-height: 1.5; }
      .gl-groupCount { display: inline-flex; padding: 0 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 10.5px; line-height: 17px; white-space: nowrap; }
      .gl-groupCount.is-dirty { background: var(--dsw-alias-state-warn-tertiary, rgba(183,121,31,.16)); color: var(--dsw-alias-state-warn-primary, #b7791f); }
      .gl-fields { border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18)); padding: 0 12px 2px; }
      .gl-field { display: grid; grid-template-columns: minmax(0, 1fr) minmax(130px, 172px) auto; gap: 6px 10px; align-items: start; padding: 12px 0; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16)); }
      .gl-field:last-child { border-bottom: 0; }
      .gl-fieldInfo { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .gl-fieldLabelRow { display: flex; align-items: center; gap: 5px 6px; flex-wrap: wrap; }
      .gl-fieldLabel { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary, inherit); line-height: 20px; cursor: pointer; }
      .gl-fieldKey { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px; color: var(--dsw-alias-label-tertiary, #7d8794); line-height: 17px; padding: 0 4px; border-radius: 4px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); }
      .gl-scope { display: inline-flex; align-items: center; padding: 0 6px; border-radius: 999px; font-size: 10.5px; line-height: 17px; white-space: nowrap; color: var(--dsw-alias-label-secondary, #5c6674); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18)); }
      .gl-scope.scope-browser, .gl-scope.scope-stack, .gl-scope.scope-provision { color: var(--dsw-alias-state-warn-primary, #9a651a); }
      .gl-unsaved { color: var(--dsw-alias-state-warn-primary, #b7791f); font-size: 10.5px; white-space: nowrap; }
      .gl-fieldHelp { margin: 0; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11.5px; line-height: 1.5; }
      .gl-fieldError { margin: 2px 0 0; color: var(--dsw-alias-state-error-primary, #c43d3d); font-size: 11.5px; line-height: 1.45; display: flex; gap: 4px; align-items: flex-start; }
      .gl-fieldWarning { margin: 2px 0 0; color: var(--dsw-alias-state-warn-primary, #b7791f); font-size: 11.5px; line-height: 1.45; }
      .gl-control { width: 100%; min-width: 0; display: flex; align-items: center; justify-content: flex-end; }
      .gl-input, .gl-select { width: 100%; height: 32px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.34)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06)); color: var(--dsw-alias-label-primary, inherit); padding: 0 9px; font-size: 12.5px; line-height: 20px; box-shadow: inset 0 1px 0 rgba(0,0,0,.02); }
      .gl-input::placeholder { color: var(--dsw-alias-label-tertiary, #98a1ad); opacity: .8; }
      .gl-input:hover:not(:disabled), .gl-select:hover:not(:disabled) { border-color: var(--dsw-alias-label-tertiary, #8f98a5); }
      .gl-input:disabled, .gl-select:disabled { opacity: .6; cursor: not-allowed; }
      .gl-select { padding-right: 5px; }
      .gl-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary, #c43d3d); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-error-primary, #c43d3d) 12%, transparent); }
      .gl-switch {
        appearance: none; position: relative; display: inline-flex; align-items: center;
        flex: none; width: 32px; height: 18px; min-height: 18px; padding: 0;
        border: 0; border-radius: 999px; background: var(--dsw-alias-border-l2, #cfd5df);
        color: transparent; font-size: 0; line-height: 0; cursor: pointer; box-sizing: border-box;
        vertical-align: middle; transition: background-color 160ms ease, opacity 160ms ease;
      }
      .gl-switch[aria-checked="true"] { background: var(--dpt-brand, var(--dsw-alias-link, #3370ff)); }
      .gl-switch:disabled { opacity: .5; cursor: not-allowed; }
      .gl-switch:focus-visible { outline: 2px solid var(--dsw-alias-link, #3370ff); outline-offset: 2px; }
      .gl-switchKnob {
        position: absolute; top: 2px; left: 2px; display: block; width: 14px; height: 14px;
        border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(16, 24, 40, .28);
        transform: translateX(0); pointer-events: none; transition: transform 160ms ease;
      }
      .gl-switch[aria-checked="true"] .gl-switchKnob { transform: translateX(14px); }
      .gl-onboarding { display: flex; align-items: flex-start; gap: 13px; padding: 16px 17px; border-radius: 14px; border: 1px solid color-mix(in srgb, var(--dsw-alias-link, #3370ff) 30%, transparent); background: linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-link, #3370ff) 11%, var(--dsw-alias-bg-layer-1, transparent)), var(--dsw-alias-bg-layer-1, transparent) 72%); }
      .gl-onboardingIcon { flex: none; width: 36px; height: 36px; display: inline-flex; align-items: center; justify-content: center; border-radius: 11px; background: color-mix(in srgb, var(--dsw-alias-link, #3370ff) 14%, transparent); color: var(--dsw-alias-link, #3370ff); }
      .gl-onboardingBody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
      .gl-onboardingKicker { color: var(--dsw-alias-link, #3370ff); font-size: 11px; font-weight: 650; letter-spacing: .04em; }
      .gl-onboardingTitle { color: var(--dsw-alias-label-primary, inherit); font-size: 15px; line-height: 22px; font-weight: 650; }
      .gl-onboardingText { margin: 0; color: var(--dsw-alias-label-secondary, #5c6674); font-size: 12.5px; line-height: 1.65; }
      .gl-onboardingActions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 7px; }
      .gl-onboardingNote { color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11.5px; line-height: 1.55; }
      .gl-onboarding .gl-banner { width: 100%; margin-top: 5px; box-sizing: border-box; }
      .gl-reset { appearance: none; background: transparent; border: 0; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11px; line-height: 16px; padding: 5px 2px; cursor: pointer; white-space: nowrap; border-radius: 5px; }
      .gl-reset:hover:not(:disabled) { color: var(--dsw-alias-link, #2f6feb); text-decoration: underline; }
      .gl-reset:disabled { opacity: .35; cursor: not-allowed; }
      .gl-empty { padding: 20px 14px; border: 1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,.3)); border-radius: 12px; text-align: center; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 12.5px; }
      .gl-confirm { margin: 0 0 10px; padding: 9px 10px; border-radius: 9px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b7791f) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b7791f) 8%, transparent); font-size: 12px; line-height: 1.55; display: flex; flex-direction: column; gap: 7px; }
      .gl-confirmText { color: var(--dsw-alias-label-primary, inherit); }
      .gl-confirmActions { display: flex; flex-direction: row; gap: 7px; }
      .gl-dirtyBar { position: sticky; bottom: 0; z-index: 5; margin: 0 -2px -6px; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3)); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #fff)); box-shadow: 0 -6px 20px color-mix(in srgb, var(--dsw-alias-bg-base, #000) 12%, transparent); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
      .gl-dirtyInfo { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 230px; }
      .gl-dirtyTitle { font-size: 12.5px; font-weight: 650; line-height: 19px; }
      .gl-dirtyImpact { margin: 0; color: var(--dsw-alias-label-secondary, #5c6674); font-size: 11.5px; line-height: 1.5; }
      .gl-dirtyWarn { margin: 0; color: var(--dsw-alias-state-warn-primary, #9a651a); font-size: 11.5px; line-height: 1.5; }
      .gl-dirtyActions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .gl-footerNote { padding-top: 2px; color: var(--dsw-alias-label-tertiary, #7d8794); font-size: 11px; line-height: 1.55; }
      @media (max-width: 700px) {
        .gl-hero { padding: 15px 14px 13px; }
        .gl-title { font-size: 19px; }
        .gl-legend { justify-content: flex-start; max-width: none; }
        .gl-field { grid-template-columns: minmax(0, 1fr); gap: 5px; padding: 11px 0; }
        .gl-control { justify-content: flex-start; max-width: 100%; }
        .gl-input, .gl-select { max-width: 100%; }
        .gl-groupHead { align-items: flex-start; }
        .gl-groups { gap: 10px; }
        .gl-dirtyBar { align-items: stretch; }
        .gl-dirtyActions { justify-content: flex-end; }
      }
      @media (max-width: 430px) {
        .gl-root { gap: 15px; }
        .gl-actions { width: 100%; }
        .gl-actions .gl-btn { flex: 1; }
        .gl-healthGrid { gap: 8px; }
        .gl-dirtyActions { width: 100%; }
        .gl-dirtyActions .gl-btn { flex: 1; }
      }
    `;
    function GemLatchIcon(props) {
      const size = props && Number(props.size) ? Number(props.size) : 16;
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" },
        h("path", { d: "M13.2 2.8 4.9 13.6c-.3.4 0 .9.5.9h5.3l-1 6.4c-.1.5.5.8.8.4l8.5-10.9c.3-.4 0-.9-.5-.9h-5.4l1-6.2c.1-.5-.5-.8-.9-.5Z", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" })
      );
    }

    function HealthCard(props) {
      const item = props.item || {};
      const meta = statusMeta(item.status);
      const metrics = item.metrics && typeof item.metrics === "object" ? item.metrics : null;
      const hasMetrics = Boolean(metrics && Object.keys(metrics).length > 0);
      return h("article", { className: "gl-healthCard gl-tone gl-tone-" + meta.tone + " gl-state-" + (item.status || "unknown"), "data-testid": "gl-health-" + item.id, "data-health-id": item.id, "data-status": item.status || "unknown" },
        h("div", { className: "gl-cardTop" },
          h("div", { className: "gl-cardTitleWrap" },
            h("span", { className: "gl-dot", "aria-hidden": "true" }),
            h("h3", { className: "gl-cardTitle" }, item.title || item.id || "机制")
          ),
          h("span", { className: "gl-badge", "aria-label": "状态：" + meta.label }, meta.glyph + " " + meta.label)
        ),
        h("p", { className: "gl-cardSummary" }, item.summary || "暂无状态摘要。"),
        item.hint ? h("div", { className: "gl-hint" }, h("span", { className: "gl-hintLabel" }, "建议"), String(item.hint)) : null,
        (item.stale || item.checkedAt) ? h("div", { className: "gl-cardMeta" },
          item.checkedAt ? h("span", null, "检查于 " + fmtTime(item.checkedAt)) : null,
          item.stale ? h("span", { className: "gl-chip" }, "上次结果 · 已过期") : null
        ) : null,
        hasMetrics ? h("details", { className: "gl-details" },
          h("summary", null, "查看指标"),
          h("pre", null, JSON.stringify(metrics, null, 2))
        ) : null
      );
    }

    function DownloadList(props) {
      const active = (props.downloads || []).filter(isActiveDownload);
      if (!active.length) return null;
      return h("div", { className: "gl-downloads", "data-testid": "gl-downloads", "aria-live": "polite" }, active.map(function (d) {
        const percent = Number.isFinite(Number(d.percent)) ? Math.max(0, Math.min(100, Number(d.percent))) : null;
        const speed = Number(d.bytesPerSec) > 0 ? fmtBytes(d.bytesPerSec) + "/s" : "";
        const eta = Number.isFinite(Number(d.etaSec)) && Number(d.etaSec) >= 0 ? " · 约剩 " + Math.round(Number(d.etaSec)) + " 秒" : "";
        return h("div", { className: "gl-download", key: d.asset || "download" },
          h("div", { className: "gl-downloadTop" },
            h("strong", null, "正在下载 " + (d.asset || "组件") + (d.phase === "starting" ? "（准备中）" : "")),
            h("span", { className: "gl-downloadMeta", "data-testid": "gl-download-percent" }, percent === null ? "" : percent.toFixed(1) + "%")
          ),
          h("div", { className: "gl-progress", role: "progressbar", "aria-label": "下载 " + (d.asset || "组件"), "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": percent === null ? 0 : Math.round(percent) },
            h("span", { style: { width: (percent === null ? 3 : percent) + "%" } })
          ),
          h("div", { className: "gl-downloadMeta" }, [
            d.bytes !== undefined && d.totalBytes ? fmtBytes(d.bytes) + " / " + fmtBytes(d.totalBytes) : "",
            speed,
            eta,
            d.attempt && Number(d.attempt) > 1 ? "第 " + d.attempt + " 次尝试" : "",
            d.resumedFromBytes ? "已续传 " + fmtBytes(d.resumedFromBytes) : "",
          ].filter(Boolean).join(" · "))
        );
      }));
    }

    function GemLatchSettingsPage() {
      const [server, setServer] = useState(null);
      const [health, setHealth] = useState(null);
      const [downloads, setDownloads] = useState([]);
      const [initialLoading, setInitialLoading] = useState(true);
      const [initialError, setInitialError] = useState("");
      const [lastSyncAt, setLastSyncAt] = useState(null);
      const [pollError, setPollError] = useState("");
      const [refreshing, setRefreshing] = useState("");
      const [healthProbeError, setHealthProbeError] = useState("");
      const [draft, setDraft] = useState({});
      const [fieldErrors, setFieldErrors] = useState({});
      const [warnings, setWarnings] = useState([]);
      const [feedback, setFeedback] = useState(null);
      const [conflict, setConflict] = useState(null);
      const [externalChanged, setExternalChanged] = useState(false);
      const [saving, setSaving] = useState(false);
      const [autoApply, setAutoApply] = useState(true);
      const [onlyDirty, setOnlyDirty] = useState(false);
      const [collapsed, setCollapsed] = useState({});
      const [confirmReset, setConfirmReset] = useState(null);
      const [publicUntil, setPublicUntil] = useState(0);
      const [clockNow, setClockNow] = useState(Date.now());
      const [launchNotice, setLaunchNotice] = useState(null);
      const [launching, setLaunching] = useState(false);

      const mounted = useRef(true);
      const refreshingRef = useRef(false);
      const savingRef = useRef(false);
      const autoDeepStarted = useRef(false);
      const collapsedInit = useRef(false);
      const latest = useRef({});
      const fns = useRef({});

      const schemaMeta = server && server.schemaMeta ? server.schemaMeta : null;
      const fields = useMemo(function () { return schemaMeta && Array.isArray(schemaMeta.fields) ? schemaMeta.fields : []; }, [schemaMeta]);
      const groups = useMemo(function () { return schemaMeta && Array.isArray(schemaMeta.groups) ? schemaMeta.groups : []; }, [schemaMeta]);
      const fieldMap = useMemo(function () {
        const map = {};
        fields.forEach(function (field) { map[field.key] = field; });
        return map;
      }, [fields]);
      const effectLabels = schemaMeta && schemaMeta.effectScopeLabels ? schemaMeta.effectScopeLabels : {};
      const baseConfig = server && server.config ? server.config : {};
      const effective = server && server.effective ? server.effective : {};
      const defaults = server && server.defaults ? server.defaults : {};
      const draftHas = function (key) { return Object.prototype.hasOwnProperty.call(draft, key); };
      const providerSelector = String(draftHas("tunnelProvider") ? draft.tunnelProvider : (baseConfig.tunnelProvider || "auto"));
      const tunnelEnabledPreview = draftHas("enableTunnel") ? draft.enableTunnel === true : baseConfig.enableTunnel !== false;
      let predictedProvider = "none";
      if (tunnelEnabledPreview) {
        if (providerSelector === "tailscale" || providerSelector === "cloudflare") predictedProvider = providerSelector;
        else {
          const previewHost = String(draftHas("hostname") ? draft.hostname : (baseConfig.hostname || "")).trim().toLowerCase();
          const previewId = String(draftHas("tunnelId") ? draft.tunnelId : (baseConfig.tunnelId || "")).trim();
          predictedProvider = (previewHost && !previewHost.endsWith(".ts.net")) || previewId ? "cloudflare" : (effective.autoTunnelProvider || effective.effectiveTunnelProvider || "tailscale");
        }
      }
      const isFieldVisibleFor = function (field) {
        const rule = field && field.visibleWhen ? field.visibleWhen : null;
        return !rule || !Array.isArray(rule.effectiveProvider) || rule.effectiveProvider.indexOf(predictedProvider) >= 0;
      };
      const dirtyKeys = Object.keys(draft).filter(function (key) { return Boolean(fieldMap[key]); });
      const dirtyCount = dirtyKeys.length;
      const dirtySet = {}; dirtyKeys.forEach(function (key) { dirtySet[key] = true; });
      const scopeList = [];
      let needsStackRestart = false;
      let needsBrowserRestart = false;
      let needsProvision = false;
      dirtyKeys.forEach(function (key) {
        const scope = fieldMap[key].effectScope;
        if (scope && scopeList.indexOf(scope) < 0) scopeList.push(scope);
        if (scope === "stack_restart" || scope === "provision_and_stack_restart") needsStackRestart = true;
        if (scope === "browser_restart") needsBrowserRestart = true;
        if (scope === "provision_and_stack_restart") needsProvision = true;
      });
      const writable = Boolean(server && server.writable);
      const applying = Boolean(server && server.applyState && server.applyState.status === "applying");
      const busy = saving || applying;
      const cooldownSec = publicUntil > clockNow ? Math.max(1, Math.ceil((publicUntil - clockNow) / 1000)) : 0;
      const activeDownloads = downloads.filter(isActiveDownload);
      const warningByField = {};
      warnings.forEach(function (w) { if (w && w.field && !warningByField[w.field]) warningByField[w.field] = w.message || w.code || "请检查此项"; });
      const activeTaskId = health && health.activeTaskId ? String(health.activeTaskId) : "";
      const onboardingInfo = server && server.onboarding && server.onboarding.needsSetup === true ? server.onboarding : null;

      latest.current = { server: server, health: health, draft: draft, saving: saving, refreshing: refreshing, externalChanged: externalChanged };

      function applyHealthPayload(data) {
        if (!data) return;
        if (data.health) setHealth(data.health);
        if (Array.isArray(data.downloads)) setDownloads(data.downloads);
        if (data.generatedAt) setLastSyncAt(data.generatedAt);
        if (data.applyState) {
          setServer(function (prev) { return prev ? Object.assign({}, prev, { applyState: data.applyState }) : prev; });
        }
        const current = latest.current;
        const nextRevision = data.serverRevision;
        if (nextRevision && current.server && nextRevision !== current.server.revision && !current.saving && !current.refreshing) {
          if (Object.keys(current.draft || {}).length === 0) {
            if (fns.current.loadState) void fns.current.loadState({ silent: true });
          } else {
            setExternalChanged(true);
          }
        }
      }

      async function loadState(options) {
        const opts = options || {};
        if (!opts.silent && mounted.current) setInitialLoading(true);
        try {
          const data = await getJson("/state");
          if (!mounted.current) return false;
          setServer(data);
          if (data.health) setHealth(data.health);
          setDownloads(Array.isArray(data.downloads) ? data.downloads : []);
          setLastSyncAt(data.generatedAt || new Date().toISOString());
          setInitialError("");
          if (!opts.silent) setPollError("");
          return true;
        } catch (error) {
          if (!mounted.current) return false;
          if (opts.silent) setPollError("刷新配置失败：" + errorMessage(error));
          else setInitialError(errorMessage(error));
          return false;
        } finally {
          if (!opts.silent && mounted.current) setInitialLoading(false);
        }
      }

      async function refreshHealth(mode) {
        if (refreshingRef.current) return;
        const wanted = mode === "public" ? "public" : "deep";
        refreshingRef.current = wanted;
        setRefreshing(wanted);
        if (wanted === "public") {
          setPublicUntil(Date.now() + PUBLIC_COOLDOWN_MS);
          setClockNow(Date.now());
        }
        try {
          const data = await getJson("/health?mode=" + wanted);
          if (!mounted.current) return;
          applyHealthPayload(data);
          setHealthProbeError("");
        } catch (error) {
          if (!mounted.current) return;
          setHealthProbeError((wanted === "public" ? "公网探活" : "深度健康检查") + "未完成：" + errorMessage(error));
        } finally {
          refreshingRef.current = "";
          if (mounted.current) setRefreshing("");
        }
      }

      function handleStartSetup() {
        const info = server && server.onboarding;
        if (!info || info.needsSetup !== true || info.skillAvailable !== true) return;
        if (setupLaunchBridge.pending && Date.now() < setupLaunchBridge.pending.expiresAt) return;
        setLaunchNotice(null);
        setLaunching(true);
        const workspace = setupWorkspaceApi;
        if (!workspace || typeof workspace.startSession !== "function") {
          setLaunching(false);
          setLaunchNotice({ kind: "info", title: "请在新会话中手动启动向导", text: "当前没有可用的新会话接口。请新建会话，在输入框输入 " + SETUP_SKILL_COMMAND + " 并按 Enter。" });
          return;
        }
        let entry = null;
        try {
          entry = beginSetupLaunch();
          workspace.startSession(undefined, { prompt: entry.prompt, whenDraftExists: "keep" });
        } catch (error) {
          if (entry) clearSetupLaunch(entry);
          setLaunching(false);
          setLaunchNotice({ kind: "error", title: "未能自动打开新会话", text: "请新建会话，输入 " + SETUP_SKILL_COMMAND + " 并按 Enter。" + (error && error.message ? "（" + error.message + "）" : "") });
        }
      }

      fns.current.loadState = loadState;
      fns.current.refreshHealth = refreshHealth;
      fns.current.applyHealthPayload = applyHealthPayload;

      useEffect(function () {
        return subscribeSetupLaunch(function (event) {
          if (!mounted.current) return;
          if (event.type === "submitted") {
            setLaunching(false);
            setLaunchNotice({ kind: "success", title: "已在新会话启动配置向导", text: "GemLatch 已在新会话中提交引导请求。请按那里的步骤确认配置；若设置页仍遮挡画面，关闭它即可看到新会话。" });
          } else if (event.type === "expired") {
            setLaunching(false);
            setLaunchNotice({ kind: "info", title: "新会话已准备好，等待你发送", text: "请切到刚才的新会话，确认输入框内容后按 Enter，或回到这里重新点击“引导 AI 完成初始配置”。" });
          } else if (event.type === "failed") {
            setLaunching(false);
            setLaunchNotice({ kind: "error", title: "未能自动发送引导请求", text: "请切到刚才的新会话，确认输入框内容后按 Enter；你的其他草稿不会被改动。" });
          }
        });
      }, []);

      useEffect(function () {
        mounted.current = true;
        let alive = true;
        (async function () {
          const ok = await loadState();
          if (alive && ok && !autoDeepStarted.current) {
            autoDeepStarted.current = true;
            void fns.current.refreshHealth("deep");
          }
        })();
        return function () { alive = false; mounted.current = false; };
      }, []);

      useEffect(function () {
        if (!server || !schemaMeta || collapsedInit.current) return;
        collapsedInit.current = true;
        const initial = {};
        groups.forEach(function (group) { if (group.defaultCollapsed) initial[group.id] = true; });
        setCollapsed(initial);
      }, [server, schemaMeta, groups]);

      useEffect(function () {
        let timer = null;
        let controller = null;
        let disposed = false;
        function stopTimer() { if (timer !== null) { window.clearInterval(timer); timer = null; } }
        async function poll() {
          if (disposed || document.hidden) return;
          if (controller) controller.abort();
          controller = new AbortController();
          try {
            const data = await getJson("/health?mode=fast", controller.signal);
            if (disposed) return;
            fns.current.applyHealthPayload(data);
            setPollError("");
          } catch (error) {
            if (disposed || (error && error.name === "AbortError")) return;
            setPollError(errorMessage(error));
          }
        }
        function start() { stopTimer(); timer = window.setInterval(poll, POLL_MS); }
        function onVisibility() {
          if (document.hidden) { stopTimer(); if (controller) controller.abort(); }
          else { stopTimer(); void poll(); start(); }
        }
        start();
        document.addEventListener("visibilitychange", onVisibility);
        return function () {
          disposed = true; stopTimer(); if (controller) controller.abort();
          document.removeEventListener("visibilitychange", onVisibility);
        };
      }, []);

      useEffect(function () {
        if (!publicUntil || publicUntil <= Date.now()) return;
        const id = window.setInterval(function () {
          const now = Date.now();
          setClockNow(now);
          if (now >= publicUntil) {
            window.clearInterval(id);
            setPublicUntil(0);
          }
        }, 250);
        return function () { window.clearInterval(id); };
      }, [publicUntil]);
      function focusField(key) {
        if (!key || typeof document === "undefined") return;
        window.setTimeout(function () {
          const el = document.getElementById("gl-field-" + key);
          if (el) { if (el.focus) el.focus(); if (el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" }); }
        }, 30);
      }

      function setFieldValue(key, value) {
        const field = fieldMap[key];
        if (!field || !writable || busy) return;
        setDraft(function (prev) {
          const next = Object.assign({}, prev);
          const base = baseConfig[key];
          const same = field.control === "number" || field.control === "select" ? String(value) === String(base) : value === base;
          if (same) delete next[key]; else next[key] = value;
          return next;
        });
        setFieldErrors(function (prev) {
          if (!prev || !prev[key]) return prev;
          const next = Object.assign({}, prev); delete next[key]; return next;
        });
        setWarnings(function (prev) { return prev && prev.length ? prev.filter(function (w) { return !w || w.field !== key; }) : prev; });
        setFeedback(null);
      }

      function currentValue(field) {
        const has = Object.prototype.hasOwnProperty.call(draft, field.key);
        const raw = has ? draft[field.key] : baseConfig[field.key];
        if (field.control === "number") return raw === undefined || raw === null ? "" : String(raw);
        if (field.control === "switch") return Boolean(raw);
        return raw === undefined || raw === null ? (field.default === undefined ? "" : field.default) : raw;
      }

      function applyResetKeys(keys) {
        setDraft(function (prev) {
          const next = Object.assign({}, prev);
          keys.forEach(function (key) {
            const field = fieldMap[key];
            if (!field) return;
            const base = baseConfig[key];
            const same = field.control === "number" || field.control === "select" ? String(base) === String(field.default) : base === field.default;
            if (same) delete next[key]; else next[key] = field.default;
          });
          return next;
        });
        setFieldErrors(function (prev) {
          const next = Object.assign({}, prev); keys.forEach(function (key) { delete next[key]; }); return next;
        });
        setWarnings(function (prev) { return prev && prev.length ? prev.filter(function (w) { return !w || keys.indexOf(w.field) < 0; }) : prev; });
        setFeedback(null);
        setConfirmReset(null);
      }

      function isRiskyResetValue(key, value) {
        return (key === "hostname" || key === "workspace") && value !== "" && value !== null && value !== undefined;
      }

      function requestFieldReset(field) {
        if (!writable || busy) return;
        const value = currentValue(field);
        if (isRiskyResetValue(field.key, value) && field.default !== value) {
          setConfirmReset({ kind: "field", groupId: field.group, keys: [field.key], message: "将「" + field.label + "」恢复为默认值（空）会影响 Gemini 接入或授权工作区。变更先进入草稿，保存后才会生效。" });
          return;
        }
        applyResetKeys([field.key]);
      }

      function requestGroupReset(group) {
        if (!writable || busy) return;
        const keys = fields.filter(function (f) { return f.group === group.id; }).map(function (f) { return f.key; });
        const risky = keys.some(function (key) { const f = fieldMap[key]; return f && isRiskyResetValue(key, currentValue(f)) && f.default !== currentValue(f); });
        if (risky) {
          setConfirmReset({ kind: "group", groupId: group.id, keys: keys, message: "恢复「" + group.title + "」的默认值会清空公网域名或授权工作区等接入配置。变更先进入草稿，保存后才会生效。" });
          return;
        }
        applyResetKeys(keys);
      }

      function undoDraft() {
        if (saving) return;
        setDraft({}); setFieldErrors({}); setWarnings([]); setFeedback(null); setConflict(null); setConfirmReset(null); setExternalChanged(false); setAutoApply(true);
      }

      function buildPatch() {
        const patch = {};
        const errors = {};
        dirtyKeys.forEach(function (key) {
          const field = fieldMap[key];
          let value = draft[key];
          if (field.control === "number") {
            const text = String(value).trim();
            if (!/^-?\d+$/.test(text)) { errors[key] = "请输入整数。"; return; }
            const number = Number(text);
            if (!Number.isSafeInteger(number)) { errors[key] = "这个数字超出了安全范围。"; return; }
            if (field.min !== undefined && number < Number(field.min)) { errors[key] = "不能小于 " + field.min + "。"; return; }
            if (field.max !== undefined && number > Number(field.max)) { errors[key] = "不能大于 " + field.max + "。"; return; }
            value = number;
          }
          patch[key] = value;
        });
        return { ok: Object.keys(errors).length === 0, patch: patch, errors: errors };
      }


      async function handleSave(forceOverride) {
        if (savingRef.current || !writable || !server) return;
        const built = buildPatch();
        if (!built.ok) {
          setFieldErrors(built.errors); setWarnings([]);
          setFeedback({ kind: "error", title: "未保存：请修正标出的字段", message: "草稿仍保留，修正后再次保存。" });
          focusField(Object.keys(built.errors)[0]);
          return;
        }
        savingRef.current = true; setSaving(true); setFeedback(null); setFieldErrors({}); setConfirmReset(null);
        try {
          const res = await postConfig({ patch: built.patch, revision: server.revision, restart: needsStackRestart ? Boolean(autoApply) : false, forceOverwrite: Boolean(forceOverride) });
          if (!mounted.current) return;
          const data = res.body || {};
          if (res.status === 0) {
            setFeedback({ kind: "error", title: "无法连接到 DSH 服务", message: "草稿已保留。请检查连接后重试。" + (res.networkError ? "（" + res.networkError + "）" : "") });
            return;
          }
          if (res.status === 200 && data.ok) {
            setDraft({}); setFieldErrors({}); setWarnings(Array.isArray(data.warnings) ? data.warnings : []); setConflict(null); setExternalChanged(false); setAutoApply(true);
            setFeedback(savedFeedback(data.savedState, data));
            setServer(function (prev) {
              if (!prev) return prev;
              const next = Object.assign({}, prev);
              if (data.saved && typeof data.saved === "object") next.config = Object.assign({}, prev.config, data.saved);
              if (data.revision) next.revision = data.revision;
              if (data.applyState) next.applyState = data.applyState;
              return next;
            });
            if (data.health || data.downloads) applyHealthPayload({ health: data.health, downloads: data.downloads, applyState: data.applyState, generatedAt: new Date().toISOString() });
            await loadState({ silent: true });
            return;
          }
          if (res.status === 400 && data.code === "validation_error") {
            setFieldErrors(data.fieldErrors || {}); setWarnings(Array.isArray(data.warnings) ? data.warnings : []);
            setFeedback({ kind: "error", title: "未保存：请修正标出的字段", message: "草稿仍保留，修正后再次保存。" });
            const firstKey = Object.keys(data.fieldErrors || {})[0];
            if (firstKey) focusField(firstKey);
            return;
          }
          if (res.status === 409 && data.code === "revision_conflict") {
            setConflict({ currentRevision: data.currentRevision || "", message: data.message || "配置已在其他窗口或工具中被修改。" });
            setFeedback(null);
            return;
          }
          if (res.status === 428 && data.code === "revision_required") {
            setFeedback({ kind: "error", title: "未保存", message: data.message || "缺少配置版本，请刷新后重试。" }); return;
          }
          if (res.status === 503 && data.code === "config_editor_unavailable") {
            setFeedback({ kind: "error", title: "当前无法保存配置", message: data.message || "DSH 配置编辑器暂时不可用，草稿已保留。" }); return;
          }
          setFeedback({ kind: "error", title: "保存失败", message: (data.message || res.networkError || ("HTTP " + res.status)) + " 草稿仍保留。" });
        } catch (error) {
          if (mounted.current) setFeedback({ kind: "error", title: "保存失败", message: errorMessage(error) + " 草稿仍保留。" });
        } finally {
          savingRef.current = false;
          if (mounted.current) setSaving(false);
        }
      }

      async function adoptLatest() {
        if (savingRef.current) return;
        setFeedback(null);
        const ok = await loadState({ silent: true });
        if (!ok || !mounted.current) {
          if (mounted.current) setFeedback({ kind: "error", title: "无法载入最新配置", message: "草稿仍保留，请稍后重试。" });
          return;
        }
        setDraft({}); setFieldErrors({}); setWarnings([]); setConflict(null); setExternalChanged(false); setConfirmReset(null); setAutoApply(true);
        setFeedback({ kind: "info", title: "已载入最新配置", message: "服务器上的最新值已同步，旧草稿已放弃。" });
      }

      async function retryInitialLoad() {
        setInitialError("");
        const ok = await loadState();
        if (ok && !autoDeepStarted.current) { autoDeepStarted.current = true; void fns.current.refreshHealth("deep"); }
      }

      function toggleGroup(groupId) {
        setCollapsed(function (prev) { const next = Object.assign({}, prev); next[groupId] = !next[groupId]; return next; });
      }

      function jumpToGroup(groupId) {
        if (onlyDirty) {
          const hasDirty = fields.some(function (f) { return f.group === groupId && dirtySet[f.key]; });
          if (!hasDirty) setOnlyDirty(false);
        }
        setCollapsed(function (prev) { const next = Object.assign({}, prev); next[groupId] = false; return next; });
        window.setTimeout(function () {
          const el = document.getElementById("gl-group-" + groupId);
          if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 40);
      }
      const overall = health && health.overall ? health.overall : "unknown";
      const overallMeta = statusMeta(overall);
      const applyState = (server && server.applyState) || {};
      const applyLabelMap = { idle: "本次启动后尚无保存操作", applying: "正在应用", applied: "已应用", pending_restart: "等待重启托管栈", failed: "应用失败" };
      const applyLabel = applyLabelMap[applyState.status] || "未知";
      const healthItems = health && Array.isArray(health.items) ? health.items : [];
      const overallStale = Boolean(health && health.stale);

      if (initialLoading && !server) {
        return h("div", { className: "gl-root", "data-testid": "gl-settings" },
          h("style", null, GL_CSS),
          h("div", { className: "gl-skeleton gl-skelTitle", "aria-hidden": "true" }),
          h("div", { className: "gl-skeleton gl-skelCard", "aria-hidden": "true" }),
          h("div", { className: "gl-skeleton gl-skelCard", "aria-hidden": "true" }),
          h("p", { className: "gl-subtitle", role: "status" }, "正在读取 GemLatch 配置与运行状态…")
        );
      }

      if (!server) {
        return h("div", { className: "gl-root", "data-testid": "gl-settings" },
          h("style", null, GL_CSS),
          h("div", { className: "gl-hero" },
            h("div", { className: "gl-titleBlock" },
              h("h1", { className: "gl-title" }, "GemLatch"),
              h("p", { className: "gl-subtitle" }, "设置与机制健康")
            ),
            h("div", { className: "gl-banner gl-kind-error gl-tone gl-tone-error", role: "alert", "data-testid": "gl-initial-error" },
              h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
              h("div", { className: "gl-bannerBody" },
                h("div", { className: "gl-bannerTitle" }, "无法读取 GemLatch 设置"),
                h("div", { className: "gl-bannerText" }, errorMessage(initialError || "DSH 服务暂时没有返回设置状态。")),
                h("div", { className: "gl-bannerText" }, "请确认 DSH 仍在运行且插件已启用；页面不会丢失任何未保存内容。"),
                h("div", { className: "gl-bannerActions" },
                  h("button", { type: "button", className: "gl-btn gl-btnPrimary", "data-testid": "gl-retry-initial", onClick: function () { void retryInitialLoad(); } }, "重新读取")
                )
              )
            )
          )
        );
      }

      return h("div", { className: "gl-root", "data-testid": "gl-settings", "data-version": server.version || "" },
        h("style", null, GL_CSS),
        h("header", { className: "gl-hero gl-accent-" + overall },
          h("div", { className: "gl-heroTop" },
            h("div", { className: "gl-titleBlock" },
              h("h1", { className: "gl-titleLine" },
                h("span", { className: "gl-title" }, "GemLatch"),
                h("span", { className: "gl-version", "data-testid": "gl-version" }, "v" + (server.version || "?")),
                h("span", { className: "gl-chip" }, "设置与机制健康")
              ),
              h("p", { className: "gl-subtitle" }, "把隧道、网关、浏览器与 Gemini 的连接状态，连同所有可调参数，都放到明面上。")
            ),
            h("div", { className: "gl-actions", role: "group", "aria-label": "状态刷新" },
              h("button", { type: "button", className: "gl-btn", disabled: Boolean(refreshing) || saving, "data-testid": "gl-refresh-deep", title: "运行包含 Gemini 登录与输入就绪的深度只读检查（结果缓存 60 秒）", onClick: function () { void refreshHealth("deep"); } }, refreshing === "deep" ? "检查中…" : "刷新状态"),
              h("button", { type: "button", className: "gl-btn", disabled: Boolean(refreshing) || saving || cooldownSec > 0, "data-testid": "gl-refresh-public", title: "通过公网地址只读验证隧道转发，不发送任务；点击后冷却 5 秒", onClick: function () { void refreshHealth("public"); } }, refreshing === "public" ? "公网探活中…" : cooldownSec > 0 ? "公网探活（" + cooldownSec + "s）" : "公网探活")
            )
          ),
          h("div", { className: "gl-overallRow" },
            h("div", { className: "gl-overallOrb gl-tone-" + overallMeta.tone, "aria-hidden": "true" }, overallMeta.glyph),
            h("div", { className: "gl-overallText" },
              h("div", { className: "gl-overallLabel", "data-testid": "gl-overall-status", "data-status": overall, "aria-live": "polite" },
                h("span", null, "总体状态：" + overallMeta.label),
                h("span", { className: "gl-chip gl-tone gl-tone-" + overallMeta.tone }, "8 项机制"),
                applying ? h("span", { className: "gl-chip" }, "正在应用配置…") : null,
                saving ? h("span", { className: "gl-chip" }, "正在保存…") : null,
                overallStale ? h("span", { className: "gl-chip" }, "部分结果已过期") : null
              ),
              h("div", { className: "gl-overallDesc" }, OVERALL_COPY[overall] || OVERALL_COPY.unknown)
            )
          ),
          h("div", { className: "gl-meta" },
            h("span", null, "状态读取 ", h("strong", null, fmtTime(lastSyncAt || (health && health.checkedAt)))),
            h("span", null, "深度检查 ", h("strong", null, fmtTime(health && health.deepCheckedAt))),
            h("span", null, "公网探活 ", h("strong", null, fmtTime(health && health.publicCheckedAt))),
            h("span", null, "自动刷新每 10 秒 · 隐藏时暂停"),
            h("span", { className: "gl-chip", "data-testid": "gl-apply-state", "data-state": applyState.status || "idle", title: applyState.lastError || "" }, "应用状态：" + applyLabel + (applyState.needsBrowserRestart ? " · 需重开专用浏览器" : ""))
          )
        ),

        activeDownloads.length ? h(DownloadList, { downloads: downloads }) : null,

        pollError ? h("div", { className: "gl-banner gl-kind-warning gl-tone gl-tone-warn", role: "status", "data-testid": "gl-poll-error" },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, "自动刷新暂时失败，显示上次状态"),
            h("div", { className: "gl-bannerText" }, pollError + " · 页面不会清空已有状态或你的草稿，稍后会自动重试。")
          )
        ) : null,

        healthProbeError ? h("div", { className: "gl-banner gl-kind-warning gl-tone gl-tone-warn", role: "status", "data-testid": "gl-probe-error" },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, "健康探针未完成"),
            h("div", { className: "gl-bannerText" }, healthProbeError + " · 已保留上次结果，可稍后点击“刷新状态”重试。")
          )
        ) : null,

        !writable ? h("div", { className: "gl-banner gl-kind-warning gl-tone gl-tone-warn", role: "status", "data-testid": "gl-readonly-banner" },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, "当前为只读视图"),
            h("div", { className: "gl-bannerText" }, server.writableReason || "DSH 配置编辑器暂时不可用；仍可查看全部配置与运行健康。")
          )
        ) : null,

        externalChanged && dirtyCount > 0 ? h("div", { className: "gl-banner gl-kind-warning gl-tone gl-tone-warn", role: "status", "data-testid": "gl-external-change" },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, "配置已在其他窗口或工具中更新"),
            h("div", { className: "gl-bannerText" }, "你的草稿仍完整保留，没有被自动覆盖。载入最新值会放弃当前草稿。"),
            h("div", { className: "gl-bannerActions" },
              h("button", { type: "button", className: "gl-btn gl-btnSmall", disabled: busy, "data-testid": "gl-adopt-external", onClick: function () { void adoptLatest(); } }, "载入最新值（放弃草稿）")
            )
          )
        ) : null,

        conflict ? h("div", { className: "gl-banner gl-kind-error gl-tone gl-tone-error", role: "alert", "data-testid": "gl-conflict" },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, "保存被拒绝：配置版本已过期"),
            h("div", { className: "gl-bannerText" }, conflict.message + " 你的草稿仍完整保留，没有写入服务器。请选择采用最新配置，或确认后用草稿覆盖。"),
            h("div", { className: "gl-bannerActions" },
              h("button", { type: "button", className: "gl-btn gl-btnSmall", disabled: busy, "data-testid": "gl-adopt-latest", onClick: function () { void adoptLatest(); } }, "载入最新值（放弃草稿）"),
              h("button", { type: "button", className: "gl-btn gl-btnSmall gl-btnDanger", disabled: busy || !writable, "data-testid": "gl-force-overwrite", onClick: function () { void handleSave(true); } }, "用我的草稿覆盖")
            )
          )
        ) : null,

        feedback ? h("div", { className: "gl-banner gl-kind-" + feedback.kind + " gl-tone gl-tone-" + (feedback.kind === "error" ? "error" : feedback.kind === "warning" ? "warn" : feedback.kind === "success" ? "ok" : "unknown"), role: feedback.kind === "error" ? "alert" : "status", "data-testid": "gl-feedback", "data-kind": feedback.kind },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, feedback.kind === "error" ? "!" : feedback.kind === "success" ? "✓" : "i"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, feedback.title),
            h("div", { className: "gl-bannerText" }, feedback.message),
            warnings && warnings.length ? h("div", { className: "gl-bannerText", "data-testid": "gl-warnings" }, warnings.map(function (w, i) { const label = w && w.field && fieldMap[w.field] ? fieldMap[w.field].label + "：" : ""; return h("div", { key: (w && w.field) || i }, "提示 · " + label + ((w && (w.message || w.code)) || "请检查此项")); })) : null
          )
        ) : null,

        (applyState.status === "failed" && (!feedback || feedback.kind !== "error")) ? h("div", { className: "gl-banner gl-kind-error gl-tone gl-tone-error", role: "alert", "data-testid": "gl-apply-failed" },
          h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, "!"),
          h("div", { className: "gl-bannerBody" },
            h("div", { className: "gl-bannerTitle" }, "上次保存的配置已落盘，但托管栈未能启动"),
            h("div", { className: "gl-bannerText" }, (applyState.lastError || "请查看健康状态中的异常项。") + " 配置不会因此回滚；修复问题后可重新启动托管栈。")
          )
        ) : null,

        onboardingInfo ? h("section", { className: "gl-onboarding", "data-testid": "gl-onboarding-banner", "aria-labelledby": "gl-onboarding-title" },
          h("span", { className: "gl-onboardingIcon", "aria-hidden": "true" }, h(GemLatchIcon, { size: 19 })),
          h("div", { className: "gl-onboardingBody" },
            h("div", { className: "gl-onboardingKicker" }, "初次配置 · AI 引导"),
            h("div", { className: "gl-onboardingTitle", id: "gl-onboarding-title" }, "尚未完成初次配置"),
            h("p", { className: "gl-onboardingText" }, "让 AI 在新会话里带你完成：先检查现有状态，再按你的选择配置工作区、隧道与浏览器。默认使用 Tailscale，不需要购买域名；只有选择 Cloudflare 时才会下载其组件。"),
            launchNotice ? h("div", { className: "gl-banner gl-kind-" + launchNotice.kind + " gl-tone gl-tone-" + (launchNotice.kind === "error" ? "error" : launchNotice.kind === "success" ? "ok" : "unknown"), role: launchNotice.kind === "error" ? "alert" : "status", "data-testid": "gl-setup-launch-notice", "data-kind": launchNotice.kind },
              h("span", { className: "gl-banner-icon", "aria-hidden": "true" }, launchNotice.kind === "success" ? "✓" : launchNotice.kind === "error" ? "!" : "i"),
              h("div", { className: "gl-bannerBody" },
                h("div", { className: "gl-bannerTitle" }, launchNotice.title),
                h("div", { className: "gl-bannerText" }, launchNotice.text)
              )
            ) : null,
            h("div", { className: "gl-onboardingActions" },
              h("button", { type: "button", className: "gl-btn gl-btnPrimary", "data-testid": "gl-start-setup-skill", disabled: !onboardingInfo.skillAvailable || launching, title: onboardingInfo.skillAvailable ? "打开新会话并调用内嵌的 gemlatch-setup 技能" : "内嵌的配置技能当前未加载", onClick: handleStartSetup }, launching ? "正在打开新会话…" : "引导 AI 完成初始配置"),
              h("span", { className: "gl-onboardingNote", "data-testid": "gl-onboarding-skill-state" }, onboardingInfo.skillAvailable ? "会在新会话中调用 gemlatch-setup，不会覆盖你已有的草稿。" : "内嵌的 gemlatch-setup 引导当前未加载，请刷新页面或检查插件状态。")
            ),
            h("div", { className: "gl-onboardingNote", "data-testid": "gl-onboarding-summary" }, "当前阶段：" + (onboardingInfo.summary || onboardingInfo.stage || "待配置").replace(/[。.]+$/, "") + "。完整的公网地址与密钥不会显示在设置页。")
          )
        ) : null,

        h("section", { "aria-labelledby": "gl-health-heading", "data-testid": "gl-health" },
          h("div", { className: "gl-sectionHead" },
            h("div", null,
              h("h2", { className: "gl-h2", id: "gl-health-heading" }, "机制健康"),
              h("p", { className: "gl-sectionNote" }, "只读探测，不会启动、停止或修复服务，也不会触碰你正在使用的浏览器。")
            ),
            h("div", { className: "gl-legend", role: "list", "aria-label": "状态图例" },
              ["ok", "degraded", "fail", "idle", "unknown"].map(function (key) { const m = STATUS_META[key]; return h("span", { className: "gl-legendItem gl-tone gl-tone-" + m.tone, role: "listitem", key: key }, h("span", { className: "gl-dot", "aria-hidden": "true" }), m.label); })
            )
          ),
          h("div", { className: "gl-healthGrid", "data-testid": "gl-health-grid" },
            healthItems.length ? healthItems.map(function (item) { return h(HealthCard, { key: item.id, item: item }); }) : h("div", { className: "gl-empty" }, "正在等待第一次健康检查结果…")
          )
        ),
        h("section", { "aria-labelledby": "gl-config-heading", "data-testid": "gl-config" },
          h("div", { className: "gl-sectionHead" },
            h("div", null,
              h("h2", { className: "gl-h2", id: "gl-config-heading" }, "配置"),
              h("p", { className: "gl-sectionNote" }, "共 " + fields.length + " 项 · 修改先进入草稿，只有点击“保存设置”才会写入；未保存草稿不会被轮询刷新覆盖。")
            ),
            h("label", { className: "gl-check" },
              h("input", { type: "checkbox", "data-testid": "gl-only-dirty", checked: onlyDirty, onChange: function (e) { setOnlyDirty(Boolean(e.target.checked)); } }),
              "仅看已修改"
            )
          ),
          h("div", { className: "gl-configTools" },
            h("nav", { className: "gl-anchors", "aria-label": "配置分组" },
              groups.map(function (g) {
                const hasDirty = fields.some(function (f) { return f.group === g.id && dirtySet[f.key]; });
                return h("button", { type: "button", className: "gl-anchor", key: g.id, "data-testid": "gl-anchor-" + g.id, onClick: function () { jumpToGroup(g.id); } },
                  (g.title || g.id),
                  hasDirty ? h("span", { className: "gl-anchorDot", title: "有未保存修改", "aria-label": "有未保存修改" }) : null
                );
              })
            )
          ),
          h("div", { className: "gl-groups", "data-testid": "gl-groups" },
            onlyDirty && dirtyCount === 0 ? h("div", { className: "gl-empty", "data-testid": "gl-no-dirty" }, "当前没有未保存的修改。取消勾选“仅看已修改”可查看全部 " + fields.length + " 项配置。") :
            groups.filter(function (g) { return fields.some(function (f) { return f.group === g.id && (onlyDirty ? Boolean(dirtySet[f.key]) : isFieldVisibleFor(f)); }); }).map(function (g) {
              const allGroupFields = fields.filter(function (f) { return f.group === g.id; });
              const visibleGroupFields = allGroupFields.filter(isFieldVisibleFor);
              const groupFields = onlyDirty ? allGroupFields.filter(function (f) { return dirtySet[f.key]; }) : visibleGroupFields;
              const groupDirty = allGroupFields.filter(function (f) { return dirtySet[f.key]; }).length;
              const isCollapsed = Boolean(collapsed[g.id]);
              return h("section", { key: g.id, id: "gl-group-" + g.id, className: "gl-group", "data-testid": "gl-group-" + g.id, "data-group-id": g.id },
                h("div", { className: "gl-groupHead" },
                  h("button", { type: "button", className: "gl-groupToggle", "aria-expanded": !isCollapsed, "aria-controls": "gl-fields-" + g.id, "data-testid": "gl-group-toggle-" + g.id, onClick: function () { toggleGroup(g.id); } },
                    h("span", { className: "gl-chevron" + (isCollapsed ? "" : " is-open"), "aria-hidden": "true" }, "›"),
                    h("span", { className: "gl-groupTitles" },
                      h("span", { className: "gl-groupTitleLine" },
                        h("span", { className: "gl-groupTitle" }, g.title || g.id),
                        h("span", { className: "gl-groupCount" + (groupDirty > 0 ? " is-dirty" : ""), "data-testid": "gl-group-count-" + g.id }, onlyDirty ? groupFields.length + " 项" : visibleGroupFields.length + " 项" + (groupDirty > 0 ? " · 已修改 " + groupDirty + " 项" : "") + (visibleGroupFields.length < allGroupFields.length ? " · 隐藏 " + (allGroupFields.length - visibleGroupFields.length) + " 项" : ""))
                      ),
                      g.description ? h("span", { className: "gl-groupDesc" }, g.description) : null
                    )
                  ),
                  h("button", { type: "button", className: "gl-btn gl-btnGhost gl-btnSmall", disabled: !writable || busy, "data-testid": "gl-group-reset-" + g.id, title: "把本组所有字段恢复为默认值（只改草稿，不立即保存）", onClick: function () { requestGroupReset(g); } }, "恢复本组默认")
                ),
                !isCollapsed ? h("div", { className: "gl-fields", id: "gl-fields-" + g.id, "data-testid": "gl-fields-" + g.id },
                  (confirmReset && confirmReset.groupId === g.id) ? h("div", { className: "gl-confirm", role: "alert", "data-testid": "gl-reset-confirm" },
                    h("div", { className: "gl-confirmText" }, confirmReset.message),
                    h("div", { className: "gl-confirmActions" },
                      h("button", { type: "button", className: "gl-btn gl-btnSmall gl-btnDanger", "data-testid": "gl-confirm-reset", onClick: function () { applyResetKeys(confirmReset.keys); } }, "确认恢复默认"),
                      h("button", { type: "button", className: "gl-btn gl-btnSmall", "data-testid": "gl-cancel-reset", onClick: function () { setConfirmReset(null); } }, "取消")
                    )
                  ) : null,
                  groupFields.length ? groupFields.map(function (field) {
                    const key = field.key;
                    const id = "gl-field-" + key;
                    const value = currentValue(field);
                    const dirty = Boolean(dirtySet[key]);
                    const err = fieldErrors[key] || "";
                    const warning = warningByField[key] || "";
                    const scopeLabel = effectLabels[field.effectScope] || field.effectScope || "";
                    const scopeClass = field.effectScope === "browser_restart" ? "browser" : field.effectScope === "stack_restart" ? "stack" : field.effectScope === "provision_and_stack_restart" ? "provision" : "next";
                    const helpers = ["gl-help-" + key, err ? "gl-error-" + key : "", warning ? "gl-warning-" + key : ""].filter(Boolean).join(" ");
                    const disabled = !writable || busy;
                    let control = null;
                    if (field.control === "switch") {
                      const checked = Boolean(value);
                      control = h("button", { type: "button", id: id, className: "gl-switch", role: "switch", "aria-checked": checked, "aria-label": field.label, title: field.label, "aria-describedby": helpers || undefined, "data-testid": "gl-field-" + key, disabled: disabled, onClick: function () { setFieldValue(key, !checked); } },
                        h("span", { className: "gl-switchKnob", "aria-hidden": "true" })
                      );
                    } else if (field.control === "select") {
                      control = h("select", { id: id, className: "gl-select", value: value === undefined || value === null ? "" : String(value), "aria-describedby": helpers || undefined, "aria-invalid": err ? "true" : undefined, "data-testid": "gl-field-" + key, disabled: disabled, onChange: function (e) { const rawVal = e.target.value; const matchedOpt = (field.options || []).find(function (opt) { return String(opt.value) === rawVal; }); setFieldValue(key, matchedOpt ? matchedOpt.value : rawVal); } },
                        (field.options || []).map(function (opt) { return h("option", { key: opt.value, value: opt.value }, opt.label || opt.value); })
                      );
                    } else if (field.control === "number") {
                      control = h("input", { id: id, className: "gl-input", type: "number", inputMode: "numeric", value: String(value), placeholder: field.placeholder === undefined ? "" : String(field.placeholder), min: field.min, max: field.max, step: field.step === undefined ? 1 : field.step, "aria-describedby": helpers || undefined, "aria-invalid": err ? "true" : undefined, "data-testid": "gl-field-" + key, disabled: disabled, onChange: function (e) { setFieldValue(key, e.target.value); } });
                    } else {
                      control = h("input", { id: id, className: "gl-input", type: "text", value: value === undefined || value === null ? "" : String(value), placeholder: field.placeholder === undefined ? "" : String(field.placeholder), "aria-describedby": helpers || undefined, "aria-invalid": err ? "true" : undefined, "data-testid": "gl-field-" + key, disabled: disabled, autoComplete: "off", spellCheck: false, onChange: function (e) { setFieldValue(key, e.target.value); } });
                    }
                    const defaultComparable = field.control === "number" || field.control === "select" ? String(field.default) : field.default;
                    const valueComparable = field.control === "number" || field.control === "select" ? String(value) : value;
                    const resetDisabled = disabled || (!dirty && valueComparable === defaultComparable);
                    return h("div", { className: "gl-field", key: key, "data-field": key, "data-dirty": dirty ? "true" : "false" },
                      h("div", { className: "gl-fieldInfo" },
                        h("div", { className: "gl-fieldLabelRow" },
                          h("label", { className: "gl-fieldLabel", htmlFor: id }, field.label || key),
                          h("code", { className: "gl-fieldKey" }, key),
                          scopeLabel ? h("span", { className: "gl-scope scope-" + scopeClass, title: "生效时机：" + scopeLabel }, scopeLabel) : null,
                          dirty ? h("span", { className: "gl-unsaved", "data-testid": "gl-unsaved-" + key }, "● 未保存") : null
                        ),
                        field.help ? h("p", { className: "gl-fieldHelp", id: "gl-help-" + key }, field.help) : null,
                        key === "tunnelProvider" && String(value) === "auto" ? h("p", { className: "gl-autoProviderHint", id: "gl-auto-provider-hint", "data-testid": "gl-auto-provider-hint", "aria-live": "polite" }, predictedProvider === "tailscale" ? "当前自动选择：Tailscale（新装默认）" : predictedProvider === "cloudflare" ? (String(effective.autoProviderSource || effective.providerSource || "").indexOf("auto-legacy") >= 0 ? "当前自动沿用：Cloudflare（检测到已有配置）" : "当前自动选择：Cloudflare（检测到已有公网域名或隧道配置）") : "当前自动选择：无（隧道已关闭）") : null,
                        err ? h("div", { className: "gl-fieldError", id: "gl-error-" + key, role: "alert", "data-testid": "gl-error-" + key }, h("span", { "aria-hidden": "true" }, "!"), h("span", null, err)) : null,
                        warning ? h("div", { className: "gl-fieldWarning", id: "gl-warning-" + key, "data-testid": "gl-warning-" + key }, "提示：" + warning) : null
                      ),
                      h("div", { className: "gl-control" }, control),
                      h("button", { type: "button", className: "gl-reset", disabled: resetDisabled, "data-testid": "gl-field-reset-" + key, title: "把此字段恢复为默认值（只改草稿，不立即保存）", onClick: function () { requestFieldReset(field); } }, "恢复默认")
                    );
                  }) : h("div", { className: "gl-empty" }, "本组没有符合条件的字段。")
                ) : null
              );
            })
          )
        ),

        (dirtyCount > 0 || saving) ? h("div", { className: "gl-dirtyBar", role: "region", "aria-label": "未保存的更改", "data-testid": "gl-dirty-bar" },
          h("div", { className: "gl-dirtyInfo" },
            h("div", { className: "gl-dirtyTitle", "data-testid": "gl-dirty-count" }, saving && dirtyCount === 0 ? "正在确认保存结果…" : "已修改 " + dirtyCount + " 项"),
            h("p", { className: "gl-dirtyImpact", "data-testid": "gl-impact" }, "生效时机：" + (scopeList.length ? scopeList.map(function (s) { return effectLabels[s] || s; }).join("；") : "保存后生效")),
            activeTaskId ? h("p", { className: "gl-dirtyWarn", "data-testid": "gl-active-task-warning" }, "检测到活动任务 " + activeTaskId + "。重启托管栈可能中断它，请先确认任务已完成。") : null,
            needsBrowserRestart ? h("p", { className: "gl-dirtyImpact" }, "重启托管栈不会重开专用浏览器；保存后还需关闭并重新拉起专用浏览器。") : null,
            needsStackRestart ? h("label", { className: "gl-check" },
              h("input", { type: "checkbox", "data-testid": "gl-auto-apply", checked: autoApply, disabled: saving || applying, onChange: function (e) { setAutoApply(Boolean(e.target.checked)); } }),
              "保存后自动应用并重启托管栈"
            ) : h("p", { className: "gl-dirtyImpact" }, "此更改不需要重启托管栈，保存后不会中断正在运行的服务。"),
            savesWarn(warnings, fieldMap)
          ),
          h("div", { className: "gl-dirtyActions" },
            h("button", { type: "button", className: "gl-btn gl-btnGhost", disabled: saving || !writable, "data-testid": "gl-undo", onClick: undoDraft }, "撤销修改"),
            h("button", { type: "button", className: "gl-btn gl-btnPrimary", disabled: saving || applying || !writable, "data-testid": "gl-save", title: !writable ? "当前只读，无法保存" : "校验并保存草稿中的更改", onClick: function () { void handleSave(false); } }, saving ? "保存中…" : applying ? "正在应用…" : "保存设置")
          )
        ) : null,

        h("div", { className: "gl-footerNote" }, "提示：保存会写入 DSH 的真实插件配置；重启托管栈与重开专用浏览器是两件事。健康检查完全只读；完整密钥、完整 MCP 地址与登录凭据不会出现在此页面。")
      );
    }

    function savesWarn(warnings, fieldMap) {
      if (!warnings || !warnings.length) return null;
      return h("div", { className: "gl-dirtyWarn", "data-testid": "gl-dirty-warning" }, warnings.map(function (w, i) {
        const label = w && w.field && fieldMap[w.field] ? fieldMap[w.field].label + "：" : "";
        return h("div", { key: (w && w.field) || i }, "提示 · " + label + ((w && (w.message || w.code)) || "请检查此项"));
      }));
    }

    function GemLatchLegacyEntry(props) {
      const view = props && props.view;
      if (view === "summary") {
        return h("span", null, "GemLatch 配置与机制健康已迁至独立设置页。");
      }
      const style = { display: "flex", flexDirection: "column", gap: "4px", padding: "2px 0", color: "var(--dsw-alias-label-secondary, inherit)", fontSize: "12px", lineHeight: "1.6" };
      return h("div", { style: style, "data-testid": "gl-legacy-pointer" },
        h("strong", { style: { color: "var(--dsw-alias-label-primary, inherit)", fontSize: "13px" } }, "GemLatch 已有专用设置页"),
        h("span", null, "打开 DSH 设置，在左侧选择「GemLatch」：可编辑全部参数、查看八项机制健康，并安全处理校验错误与版本冲突。")
      );
    }

    function apply(ctx) {
      ctx.slots.inject("conversation.input.overlay", function () {
        return ctx.slots.register({ name: "conversation.input.overlay", id: "gemlatch-setup-launch", order: 900 }, GemLatchSetupLaunchCoordinator);
      });
      if (typeof ctx.inject === "function") {
        ctx.inject(["uiWorkspace"], function (scoped) {
          const workspace = scoped && scoped.uiWorkspace ? scoped.uiWorkspace : null;
          if (!workspace) return;
          const release = function () { if (setupWorkspaceApi === workspace) setupWorkspaceApi = null; };
          setupWorkspaceApi = workspace;
          if (scoped && typeof scoped.effect === "function") scoped.effect(function () { return release; }, "dsh-gemlatch: setup guide session launcher");
        });
      }
      ctx.slots.inject("plugins.row.config", function () {
        return ctx.slots.register({ name: "plugins.row.config", key: "dsh-gemlatch#dsh-gemlatch" }, GemLatchLegacyEntry);
      });
      ctx.slots.inject("settings.section", function () {
        return ctx.slots.register({ name: "settings.section", id: "gemlatch", order: 80, label: "GemLatch" }, GemLatchSettingsPage);
      });
      ctx.slots.inject("settings.section.icon", function () {
        return ctx.slots.register({ name: "settings.section.icon", id: "gemlatch", order: 80 }, GemLatchIcon);
      });
    }

    return {
      name: "dsh-gemlatch-client",
      inject: ["slots"],
      apply: apply,
    };
  },
});
