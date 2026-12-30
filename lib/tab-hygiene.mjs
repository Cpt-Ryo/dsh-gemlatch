// Bounded Gemini tab hygiene for the plugin-owned browser.
//
// Gemini Web opens one tab per delegated run and never reuses a conversation
// tab that already exists at the same canonical URL. Long-running sessions
// therefore pile up tabs until the dedicated browser is starved of memory.
// This module keeps that population bounded with two sweep points: an
// emergency pre-dispatch sweep at a high-water mark, and a post-dispatch
// sweep once a run has finished and its approval watchdog is stopped.
//
// Design invariants:
//  * never close a tab that is generating, holding a draft, showing an
//    Allow/Deny card, or focused in a visible browser (fail-closed);
//  * never close the saved conversation, the tab this dispatch used, or the
//    last Gemini tab (always keep >= 1);
//  * never close anything while another async job or gateway task is active;
//  * a sweep failure never changes the result of the delegation that ran it.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { closeCdpTarget, connectCdp, evaluate, listCdpTargets } from "./cdp.mjs";
import { normalizeGeminiConversationUrl } from "./conversations.mjs";

export const DEFAULT_MAX_GEMINI_TABS_HEADLESS = 2;
export const DEFAULT_MAX_GEMINI_TABS_HEADED = 4;
export const EMERGENCY_PRE_SWEEP_THRESHOLD = 10;
export const MAX_CLOSE_PER_SWEEP = 5;
export const TAB_PROBE_TIMEOUT_MS = 4000;
// Exit codes that mean "a human still has to look at this tab".
export const TAB_PROTECT_EXIT_CODES = new Set([3, 4, 5, 7, 15]);

let lastSweep = null;

export function getTabHygieneState() {
  return lastSweep ? { ...lastSweep } : null;
}

export function resetTabHygieneState() {
  lastSweep = null;
}

export function maxTabsForBrowserMode(mode) {
  return String(mode == null ? "" : mode).trim().toLowerCase() === "headless"
    ? DEFAULT_MAX_GEMINI_TABS_HEADLESS
    : DEFAULT_MAX_GEMINI_TABS_HEADED;
}

// Classify one CDP target. Only "conversation" and "landing" are ever eligible
// for closing; guard pages (captcha, /sorry) and foreign origins are left alone.
export function classifyGeminiTab(target) {
  const url = target && typeof target === "object" && typeof target.url === "string" ? target.url : "";
  const out = { kind: "other", canonicalUrl: null, url };
  if (!target || typeof target !== "object" || target.type !== "page") return out;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return out;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "gemini.google.com") return out;
  const canonicalUrl = normalizeGeminiConversationUrl(url);
  if (canonicalUrl) return { kind: "conversation", canonicalUrl, url };
  const segments = parsed.pathname.split("/").filter(Boolean);
  const landing =
    (segments.length === 1 && segments[0] === "app") ||
    (segments.length === 3 && segments[0] === "u" && /^\d+$/.test(segments[1]) && segments[2] === "app");
  return { kind: landing ? "landing" : "guard", canonicalUrl: null, url };
}

export function countGeminiTabs(targets) {
  const list = Array.isArray(targets) ? targets : [];
  let page = 0;
  let gemini = 0;
  const seen = new Set();
  for (const target of list) {
    if (!target || target.type !== "page") continue;
    page += 1;
    const cls = classifyGeminiTab(target);
    if (cls.kind !== "conversation" && cls.kind !== "landing") continue;
    const key = cls.canonicalUrl || "landing:" + (target.id || "");
    if (seen.has(key)) continue;
    seen.add(key);
    gemini += 1;
  }
  return { page, gemini };
}

// Pure planner. Keeps protected tabs, collapses duplicate conversations,
// reclaims extra landing tabs, then trims whatever still exceeds maxKeep.
export function planTabSweep(targets, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const maxKeep =
    Number.isFinite(opts.maxKeep) && opts.maxKeep > 0 ? Math.floor(opts.maxKeep) : maxTabsForBrowserMode(opts.browserMode);
  const maxClose =
    Number.isFinite(opts.maxClose) && opts.maxClose > 0 ? Math.floor(opts.maxClose) : MAX_CLOSE_PER_SWEEP;
  const protectedIds = new Set(
    (Array.isArray(opts.protectedIds) ? opts.protectedIds : []).filter((id) => typeof id === "string" && id !== "")
  );
  const protectedCanon = new Set(
    (Array.isArray(opts.protectedUrls) ? opts.protectedUrls : [])
      .map((url) => normalizeGeminiConversationUrl(url))
      .filter(Boolean)
  );
  const list = (Array.isArray(targets) ? targets : []).map((target) => ({ target, cls: classifyGeminiTab(target) }));
  const conversations = list.filter((entry) => entry.cls.kind === "conversation");
  const landings = list.filter((entry) => entry.cls.kind === "landing");
  const openGeminiTabs = conversations.length + landings.length;
  const candidates = [];
  const scheduled = new Set();
  const schedule = (entry, reason) => {
    if (!entry || !entry.target || !entry.target.id || scheduled.has(entry.target.id)) return;
    scheduled.add(entry.target.id);
    candidates.push({ target: entry.target, reason });
  };
  const isProtected = (entry) =>
    protectedIds.has(entry.target.id) ||
    (entry.cls.canonicalUrl != null && protectedCanon.has(entry.cls.canonicalUrl));

  const groups = new Map();
  for (const entry of conversations) {
    const key = entry.cls.canonicalUrl;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const survivors = [];
  for (const group of groups.values()) {
    const keeper = group.find(isProtected) || group[0];
    survivors.push(keeper);
    for (const entry of group) if (entry !== keeper) schedule(entry, "duplicate");
  }

  // A landing tab is pure overhead once a conversation tab exists.
  const landingKeeper = landings.find(isProtected) || landings[0] || null;
  if (survivors.length > 0) {
    for (const entry of landings) schedule(entry, "extra_landing");
  } else {
    for (const entry of landings) if (entry !== landingKeeper) schedule(entry, "duplicate");
  }

  if (survivors.length > maxKeep) {
    const protectedCount = survivors.filter(isProtected).length;
    const keepBudget = Math.max(maxKeep, protectedCount);
    const removable = survivors.filter((entry) => !isProtected(entry)).slice(keepBudget - protectedCount);
    for (const entry of removable) schedule(entry, "excess");
  }

  // Never leave the browser without a Gemini tab, and respect the per-sweep cap.
  const projected = candidates.slice(0, Math.min(maxClose, openGeminiTabs));
  while (projected.length > 0 && openGeminiTabs - projected.length < 1) projected.pop();
  return {
    openGeminiTabs,
    candidates: projected,
    keptCount: openGeminiTabs - projected.length,
    maxKeep,
    maxClose,
  };
}

// Runs inside the page. Kept as a plain function so the expression is built by
// toString(): no string escaping, no build step, and it stays readable.
function tabSafetyProbe() {
  const visible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const enabled = (el) => visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const buttons = Array.from(document.querySelectorAll("button"));
  const stop = buttons.some((b) => {
    if (!enabled(b)) return false;
    const label = b.getAttribute("aria-label") || b.getAttribute("data-test-id") || b.getAttribute("title") || "";
    return /stop|停止/i.test(String(label));
  });
  const editor = document.querySelector(
    'rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], .ql-editor[contenteditable="true"]'
  );
  const draft = editor ? String(editor.innerText || editor.textContent || "").trim().length > 0 : false;
  const pending = buttons.some(
    (b) => enabled(b) && /^(allow|always allow|deny)$/i.test(String(b.innerText || "").trim())
  );
  return {
    url: String(location.href || ""),
    generating: stop,
    hasDraft: draft,
    hasPendingCard: pending,
    isFocused: typeof document.hasFocus === "function" ? document.hasFocus() : false,
    readyState: String(document.readyState || ""),
  };
}

export function buildTabSafetyExpression() {
  return "(" + tabSafetyProbe.toString() + ")()";
}

export function evaluateTabSafetyResult(raw, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { safe: false, reason: "probe_failed" };
  const url = typeof raw.url === "string" ? raw.url : "";
  if (!/^https:\/\/gemini\.google\.com\//.test(url)) return { safe: false, reason: "guard_page" };
  if (raw.generating === true) return { safe: false, reason: "generating" };
  if (raw.hasDraft === true) return { safe: false, reason: "draft" };
  if (raw.hasPendingCard === true) return { safe: false, reason: "pending_card" };
  if (String(raw.readyState || "") === "loading") return { safe: false, reason: "loading" };
  const visibleMode = String(opts.browserMode == null ? "" : opts.browserMode).toLowerCase() !== "headless";
  if (visibleMode && raw.isFocused === true) return { safe: false, reason: "focused" };
  return { safe: true, reason: "ok" };
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("tab probe timed out")), Math.max(1, timeoutMs));
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export async function inspectTabSafety(target, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : TAB_PROBE_TIMEOUT_MS;
  const wsUrl = target && typeof target === "object" ? target.webSocketDebuggerUrl : "";
  if (typeof wsUrl !== "string" || wsUrl === "") return { safe: false, reason: "probe_failed" };
  const connect = typeof opts.connect === "function" ? opts.connect : connectCdp;
  const evalFn = typeof opts.evalFn === "function" ? opts.evalFn : evaluate;
  // Chromium may freeze a background Gemini tab; its first Runtime.evaluate then
  // waits for the renderer to resume and can exceed a short timeout. One retry
  // absorbs that wake-up without weakening the fail-closed verdict: a tab is
  // only ever closed after a positive "safe" answer from the page itself.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let session = null;
    const pendingConnect = Promise.resolve().then(() => connect(wsUrl, { timeoutMs }));
    try {
      session = await withTimeout(pendingConnect, timeoutMs);
      const raw = await withTimeout(
        evalFn(session, buildTabSafetyExpression(), { timeoutMs, returnByValue: true }),
        timeoutMs
      );
      const verdict = evaluateTabSafetyResult(raw, { browserMode: opts.browserMode });
      if (verdict.reason !== "probe_failed") return verdict;
    } catch {
      // A connect that resolves after our deadline must not leak its socket.
      pendingConnect.then(
        (late) => {
          if (late && late !== session && typeof late.close === "function") {
            try { late.close(); } catch {}
          }
        },
        () => {}
      );
    } finally {
      if (session && typeof session.close === "function") {
        try {
          session.close();
        } catch {}
      }
    }
  }
  return { safe: false, reason: "probe_failed" };
}

// Another async delegate worker still owns a tab of its own; sweeping now could
// close the tab it is driving. Completed jobs are also collected here.
export function hasOtherActiveAsyncJobs(runtimeDir, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const currentPid = Number.isInteger(opts.currentPid) && opts.currentPid > 0 ? opts.currentPid : process.pid;
  const isAlive = typeof opts.isAlive === "function" ? opts.isAlive : pidAlive;
  const dir = path.join(String(runtimeDir == null ? "" : runtimeDir), "delegate-jobs");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of names) {
    if (!name.endsWith(".pid")) continue;
    const id = name.slice(0, -4);
    if (fs.existsSync(path.join(dir, id + ".result.json"))) continue;
    let pid = 0;
    try {
      pid = Number.parseInt(String(fs.readFileSync(path.join(dir, name), "utf8")).trim(), 10);
    } catch {
      continue;
    }
    if (!Number.isInteger(pid) || pid <= 0 || pid === currentPid) continue;
    if (isAlive(pid) === true) return true;
  }
  return false;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

function gatewayHasActiveTask(gatewayPort, timeoutMs = 500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const port = Number(gatewayPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return finish(false);
    try {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/health", method: "GET", agent: false, timeout: timeoutMs },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            if (body.length < 64 * 1024) body += chunk;
          });
          res.on("end", () => {
            try {
              const health = JSON.parse(body);
              finish(Boolean(health && health.active_task_id));
            } catch {
              finish(false);
            }
          });
        }
      );
      req.on("timeout", () => {
        req.destroy();
        finish(false);
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

function appendSuiteLog(config, result) {
  const logDir = config && typeof config.logDir === "string" ? config.logDir : "";
  if (!logDir) return;
  const line = {
    t: result.checkedAt,
    message: "tab-hygiene-sweep",
    trigger: result.trigger,
    beforeCount: result.beforeCount,
    closed: result.closed,
    skipped: result.skipped,
    skippedReasons: result.skippedReasons,
    afterCount: result.afterCount,
  };
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, "gemlatch-suite.log"), JSON.stringify(line) + "\n", "utf8");
  } catch {}
}

export async function sweepGeminiTabs(config, options = {}) {
  const cfg = config && typeof config === "object" ? config : {};
  const opts = options && typeof options === "object" ? options : {};
  const trigger = opts.trigger === "pre_delegate_emergency" ? "pre_delegate_emergency" : "post_delegate";
  const nowFn = typeof opts.now === "function" ? opts.now : Date.now;
  const base = { trigger, checkedAt: new Date(nowFn()).toISOString() };
  const skip = (reason) => {
    lastSweep = {
      ...base,
      ran: false,
      skippedReason: reason,
      beforeCount: null,
      closed: 0,
      skipped: 0,
      skippedReasons: [],
      afterCount: null,
    };
    return lastSweep;
  };

  if (trigger === "post_delegate" && opts.exitCode != null && TAB_PROTECT_EXIT_CODES.has(Number(opts.exitCode))) {
    return skip("protected_exit_code");
  }

  const checkAsyncBusy =
    typeof opts.checkAsyncBusy === "function"
      ? opts.checkAsyncBusy
      : () => hasOtherActiveAsyncJobs(cfg.runtimeDir, { currentPid: process.pid });
  try {
    if (checkAsyncBusy() === true) return skip("active_async_job");
  } catch {}

  if (trigger === "pre_delegate_emergency") {
    const busy = typeof opts.checkGatewayBusy === "function" ? opts.checkGatewayBusy : () => gatewayHasActiveTask(cfg.gatewayPort);
    let active = false;
    try {
      active = (await busy()) === true;
    } catch {}
    if (active) return skip("active_gateway_task");
  }

  const listTargets = typeof opts.listTargets === "function" ? opts.listTargets : listCdpTargets;
  let targets = Array.isArray(opts.targets) ? opts.targets : null;
  if (!targets) {
    try {
      targets = await listTargets(cfg.cdpPort, 2000);
    } catch {
      targets = [];
    }
  }
  const plan = planTabSweep(targets, {
    maxKeep: maxTabsForBrowserMode(cfg.browserMode),
    maxClose: opts.maxClose,
    protectedIds: opts.protectedIds,
    protectedUrls: opts.protectedUrls,
  });
  const result = {
    ...base,
    ran: true,
    beforeCount: plan.openGeminiTabs,
    closed: 0,
    skipped: 0,
    skippedReasons: [],
    afterCount: plan.openGeminiTabs,
    maxKeep: plan.maxKeep,
  };
  if (plan.candidates.length === 0) {
    lastSweep = result;
    return result;
  }

  const closeTarget = typeof opts.closeTarget === "function" ? opts.closeTarget : closeCdpTarget;
  const closedIds = [];
  const probeTab = typeof opts.probeTab === "function" ? opts.probeTab : inspectTabSafety;
  for (const candidate of plan.candidates) {
    let safety;
    try {
      safety = await probeTab(candidate.target, { browserMode: cfg.browserMode, timeoutMs: opts.probeTimeoutMs });
    } catch {
      safety = { safe: false, reason: "probe_failed" };
    }
    if (!safety || safety.safe !== true) {
      result.skipped += 1;
      result.skippedReasons.push(safety && safety.reason ? String(safety.reason) : "probe_failed");
      continue;
    }
    let closedOk = false;
    try {
      closedOk = (await closeTarget(cfg.cdpPort, candidate.target.id, opts.closeTimeoutMs)) === true;
    } catch {}
    if (closedOk) {
      result.closed += 1;
      closedIds.push(candidate.target.id);
    } else {
      result.skipped += 1;
      result.skippedReasons.push("close_failed");
    }
  }
  if (result.closed > 0) {
    try {
      // /json/close answers before the target disappears from /json/list.
      const deadline = Date.now() + 1500;
      let after = await listTargets(cfg.cdpPort, 2000);
      while (Date.now() < deadline && after.some((tab) => tab && closedIds.includes(tab.id))) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        after = await listTargets(cfg.cdpPort, 2000);
      }
      result.afterCount = countGeminiTabs(after).gemini;
    } catch {}
  }
  result.skippedReasons = result.skippedReasons.slice(0, 8);
  lastSweep = result;
  if (result.closed > 0 || result.skipped > 0) appendSuiteLog(cfg, result);
  return result;
}
