import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { connectCdp, evaluate, getCdpVersion, normalizePort } from "./cdp.mjs";
import { appendLogWithRotate } from "./proxy.mjs";

// Opt-in auto-approval for Gemini MCP tool cards, scoped to a single delegate.
//
// The recognizer is deliberately paranoid. A click requires ALL of:
//   1. page guard: gemini.google.com, not a login/consent/CAPTCHA page;
//   2. identity guard: the card text mentions the configured app (word
//      boundary) and names a known, non-forbidden tool;
//   3. button guard: a visible denial button anchors the card, positive
//      text is filtered against negatives, and Always allow is preferred
//      (Allow once is only a fallback outside mode=once);
//   4. post-click guard: the same card must disappear, and the caller
//      enforces the click budget plus the "did not dismiss" circuit breaker.
//
// The module never writes to stdout. Audit entries go through the caller's
// logDir, and no credential is ever read or logged.

const AUDIT_FILE = "approval-audit.jsonl";
const DEFAULT_CLICK_COOLDOWN_MS = 1500;
// Gemini keeps the answered banner in the DOM for a moment and disables its buttons
// asynchronously; resuming the chat before that settles re-prompts the same tool.
const DISMISS_WAIT_MS = 6000;
const DISMISS_POLL_MS = 350;
const DEFAULT_SCAN_TIMEOUT_MS = 8000;
const MOUSE_SETTLE_MS = 30;
const MAX_CARD_TEXT = 4000;
const MAX_NOTICES = 20;
const MAX_NOTICE_TEXT = 1000;

/** Hard wall-clock budget for one live approval scan (a hung renderer must not stall the loop). */
export const HARD_SCAN_TIMEOUT_MS = 5000;

export const DEFAULT_FORBIDDEN_TOOLS = Object.freeze(["shell_exec"]);

/** Official Gemini wording for a response stopped by its thinking-time limit. */
export const THINKING_CUTOFF_RE = /思考时间已达上限|思考时间过长|已停止思考|思考超时|响应已中断|回复已停止|已达到最大长度|Thinking time limit|stopped thinking|thinking took too long|response was stopped|reached the maximum|You stopped this response/i;

const DENY_PATTERNS = [
  /^don'?t allow\b/,
  /^do not allow\b/,
  /^deny\b/,
  /^cancel\b/,
  /^不允许/,
  /^拒绝/,
  /^取消/,
];

const NEGATIVE_FRAGMENTS = [
  "don't",
  "do not",
  "not allow",
  "deny",
  "block",
  "delete",
  "remove",
  "sign in",
  "cookie",
  "不允许",
  "拒绝",
  "取消",
];

const ALWAYS_ALLOW_PATTERNS = [/^always allow(?:\b.*)?$/, /^始终允许(?:[（(].*)?$/];
const ALLOW_ONCE_PATTERNS = [/^allow once$/, /^allow$/, /^仅允许一次(?:[（(].*)?$/];

const REGEX_SPECIALS = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);

function escapeRegExp(value) {
  let out = "";
  for (const ch of String(value == null ? "" : value)) {
    out += REGEX_SPECIALS.has(ch) ? "\\" + ch : ch;
  }
  return out;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Pure text helpers
// ---------------------------------------------------------------------------

export function normalizeButtonText(value) {
  return String(value == null ? "" : value)
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function isDenyButton(value) {
  const text = normalizeButtonText(value);
  if (!text) return false;
  return DENY_PATTERNS.some((pattern) => pattern.test(text));
}

export function isNegativeButtonText(value) {
  const text = normalizeButtonText(value);
  if (!text) return true;
  if (isDenyButton(text)) return true;
  return NEGATIVE_FRAGMENTS.some((fragment) => text.includes(fragment));
}

export function matchAllowButton(value, mode = "always") {
  const text = normalizeButtonText(value);
  if (!text || isNegativeButtonText(text)) return null;
  if (mode !== "once" && ALWAYS_ALLOW_PATTERNS.some((pattern) => pattern.test(text))) {
    return "always_allow";
  }
  if (ALLOW_ONCE_PATTERNS.some((pattern) => pattern.test(text))) return "allow_once";
  return null;
}

export function containerMentions(text, mention) {
  const needle = String(mention == null ? "" : mention).trim();
  if (!needle) return false;
  const pattern = new RegExp(
    "(?<![\\p{L}\\p{N}_])" + escapeRegExp(needle) + "(?![\\p{L}\\p{N}_])",
    "iu",
  );
  return pattern.test(String(text == null ? "" : text));
}

/**
 * Google renders our tool ids with spaces: a card for `rollback_last` says
 * "Let Gemini use rollback last?". Flatten separators before matching, but keep
 * the underscore form as the primary form so `code search` prose alone never
 * promotes an unrelated button.
 */
export function normalizeToolText(value) {
  return String(value == null ? "" : value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectToolName(text, knownTools = []) {
  const haystack = String(text == null ? "" : text).toLowerCase();
  if (!haystack) return null;
  const names = (Array.isArray(knownTools) ? knownTools : [])
    .filter((name) => typeof name === "string" && name.trim() !== "")
    .map((name) => name.trim());
  const unique = Array.from(new Set(names)).sort((a, b) => b.length - a.length);
  const flat = normalizeToolText(text);
  for (const name of unique) {
    const pattern = new RegExp(
      "(?<![a-z0-9_])" + escapeRegExp(name.toLowerCase()) + "(?![a-z0-9_])",
    );
    if (pattern.test(haystack)) return name;
    const flatName = normalizeToolText(name);
    if (flatName && flatName !== name.toLowerCase()) {
      const flatPattern = new RegExp(
        "(?<![\\p{L}\\p{N}])" + escapeRegExp(flatName) + "(?![\\p{L}\\p{N}])",
        "u",
      );
      if (flatPattern.test(flat)) return name;
    }
  }
  return null;
}

export function isCandidateVisible(candidate) {
  if (!candidate || typeof candidate !== "object") return false;
  if (candidate.disabled === true || candidate.hidden === true || candidate.visible === false) return false;
  const rect = candidate.rect;
  if (!rect || typeof rect !== "object") return false;
  const width = Number(rect.width);
  const height = Number(rect.height);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

// ---------------------------------------------------------------------------
// Button selection (pure)
// ---------------------------------------------------------------------------

export function pickApprovalButton(candidates, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const list = Array.isArray(candidates) ? candidates : [];
  const mode = opts.mode === "once" ? "once" : "always";
  const mention = typeof opts.mention === "string" ? opts.mention.trim() : "";
  const knownTools = Array.isArray(opts.knownTools) ? opts.knownTools : [];
  const forbidden = new Set(
    [...DEFAULT_FORBIDDEN_TOOLS, ...(Array.isArray(opts.forbiddenTools) ? opts.forbiddenTools : [])]
      .filter((name) => typeof name === "string" && name.trim() !== "")
      .map((name) => name.trim().toLowerCase()),
  );
  if (list.length === 0 || !mention) return null;

  // The card text carries the app identity; callers that only have button
  // candidates can attach the container text to any candidate as cardText.
  const containerText =
    typeof opts.containerText === "string" && opts.containerText !== ""
      ? opts.containerText
      : list
          .map((candidate) => {
            if (!candidate || typeof candidate !== "object") return "";
            return [candidate.text, candidate.ariaLabel, candidate.cardText]
              .filter((part) => typeof part === "string")
              .join(" ");
          })
          .join(" ");
  if (!containerMentions(containerText, mention)) return null;

  const visible = list
    .map((candidate, index) => ({ candidate, index }))
    .filter((entry) => isCandidateVisible(entry.candidate));
  if (visible.length === 0) return null;

  const hasDenyAnchor = visible.some(
    (entry) => isDenyButton(entry.candidate.text) || isDenyButton(entry.candidate.ariaLabel),
  );
  if (!hasDenyAnchor) return null;

  // Hard red line: never auto-approve a forbidden tool, even when another
  // known tool name also appears on the card.
  const haystack = containerText.toLowerCase();
  for (const name of forbidden) {
    const pattern = new RegExp(
      "(?<![a-z0-9_])" + escapeRegExp(name) + "(?![a-z0-9_])",
    );
    if (pattern.test(haystack)) return null;
  }
  for (const entry of visible) {
    if (
      typeof entry.candidate.toolName === "string" &&
      forbidden.has(entry.candidate.toolName.trim().toLowerCase())
    ) {
      return null;
    }
  }

  let toolName = null;
  for (const entry of visible) {
    if (typeof entry.candidate.toolName === "string" && entry.candidate.toolName.trim() !== "") {
      toolName = entry.candidate.toolName.trim();
      break;
    }
  }
  if (!toolName) toolName = detectToolName(containerText, knownTools);
  if (!toolName) return null;

  const lowerTool = toolName.toLowerCase();
  if (forbidden.has(lowerTool)) return null;
  if (knownTools.length > 0) {
    const known = new Set(
      knownTools
        .filter((name) => typeof name === "string" && name.trim() !== "")
        .map((name) => name.trim().toLowerCase()),
    );
    if (!known.has(lowerTool)) return null;
  }

  const matches = [];
  for (const entry of visible) {
    const ariaText = normalizeButtonText(entry.candidate.ariaLabel);
    if (ariaText && isNegativeButtonText(ariaText)) continue;
    const kind =
      matchAllowButton(entry.candidate.text, mode) ||
      matchAllowButton(entry.candidate.ariaLabel, mode);
    if (kind) matches.push({ entry, kind });
  }
  if (matches.length === 0) return null;

  const always = matches.find((match) => match.kind === "always_allow");
  const once = matches.find((match) => match.kind === "allow_once");
  const chosen = mode === "once" ? once : always || once;
  if (!chosen) return null;

  return {
    buttonIndex: chosen.entry.index,
    buttonText: String(chosen.entry.candidate.text || chosen.entry.candidate.ariaLabel || "")
      .replace(/\s+/g, " ")
      .trim(),
    toolName,
    reason: chosen.kind,
  };
}

// ---------------------------------------------------------------------------
// Click geometry (pure)
// ---------------------------------------------------------------------------

export function buildClickPoint(rect) {
  const source = rect && typeof rect === "object" ? rect : {};
  const number = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const left = number(source.x != null ? source.x : source.left);
  const top = number(source.y != null ? source.y : source.top);
  const width = number(source.width);
  const height = number(source.height);
  if (left === null || top === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;
  return {
    x: Math.max(0, Math.round(left + width / 2)),
    y: Math.max(0, Math.round(top + height / 2)),
  };
}

export function buildClickEvents(rect, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const point = buildClickPoint(rect);
  if (!point) return null;
  const clickCount = Number.isInteger(opts.clickCount) && opts.clickCount > 0 ? opts.clickCount : 1;
  return [
    {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
      button: "none",
      buttons: 0,
      clickCount: 0,
      pointerType: "mouse",
    },
    {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 1,
      clickCount,
      pointerType: "mouse",
    },
    {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 0,
      clickCount,
      pointerType: "mouse",
    },
  ];
}

export function isPointInViewport(point, viewport) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const width = viewport && Number(viewport.width);
  const height = viewport && Number(viewport.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    // No viewport metadata: the element rect remains the visibility proof.
    return true;
  }
  return point.x >= 0 && point.y >= 0 && point.x <= width && point.y <= height;
}

// ---------------------------------------------------------------------------
// Page guard + card hashing
// ---------------------------------------------------------------------------

export function checkPageGuard(page) {
  const source = page && typeof page === "object" ? page : {};
  let origin = typeof source.origin === "string" ? source.origin : "";
  let pathname = typeof source.path === "string" ? source.path : "";
  if ((!origin || !pathname) && typeof source.url === "string" && source.url !== "") {
    try {
      const parsed = new URL(source.url);
      if (!origin) origin = parsed.origin;
      if (!pathname) pathname = parsed.pathname;
    } catch {
      // fall through to the origin check
    }
  }
  if (origin !== "https://gemini.google.com") return "not_gemini";
  if (/(?:^|\/)(?:signin|login|consent|captcha|accounts|devmode)(?:\/|$)/i.test(pathname)) {
    return "blocked_path";
  }
  if (source.hasRecaptcha === true) return "captcha";
  if (source.hasPassword === true) return "login_page";
  if (source.signInVisible === true) return "login_page";
  return null;
}

export function cardHash(text) {
  const normalized = String(text == null ? "" : text)
    .replace(/\s+/g, " ")
    .trim();
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8);
}

/** True when a visible notice/snackbar carries a Gemini thinking-cutoff message. */
export function detectThinkingCutoff(scan) {
  if (!scan || typeof scan !== "object") return false;
  const texts = [];
  if (Array.isArray(scan.notices)) texts.push(...scan.notices);
  if (scan.page && Array.isArray(scan.page.notices)) texts.push(...scan.page.notices);
  if (typeof scan.notice === "string") texts.push(scan.notice);
  for (const text of texts) {
    if (typeof text === "string" && THINKING_CUTOFF_RE.test(text)) return true;
  }
  return false;
}

/** Read a last-active timestamp from whatever spelling a Chromium build exposes. */
export function targetLastActiveMs(target) {
  if (!target || typeof target !== "object") return null;
  for (const key of ["lastActiveTime", "lastActive", "lastAccessed", "lastAccessedTime", "lastActivityTime"]) {
    const raw = target[key];
    if (raw == null || raw === "") continue;
    let value = NaN;
    if (typeof raw === "number") value = raw;
    else if (typeof raw === "string") {
      const trimmed = raw.trim();
      value = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
    }
    if (!Number.isFinite(value) || value <= 0) continue;
    // Some builds report Unix seconds; convert to milliseconds.
    if (value < 1e11) value *= 1000;
    return value;
  }
  return null;
}

/** A Gemini tab URL that names a saved conversation (not the blank /app landing page). */
export function isHistoricalGeminiConversationUrl(url) {
  try {
    const parsed = new URL(String(url == null ? "" : url));
    if (parsed.protocol !== "https:" || parsed.hostname !== "gemini.google.com") return false;
    const match = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/.exec(parsed.pathname);
    return Boolean(match && match[1] && match[1] !== "new");
  } catch {
    return false;
  }
}

/**
 * Decide whether an approval scan may look at a Gemini page tab.
 *  - With a baseline snapshot, ONLY tabs opened after that snapshot are eligible. This
 *    keeps human chats and older delegate tabs out of reach even if they show a banner.
 *  - Without a baseline, a tab already showing a saved conversation is skipped when its
 *    last-active time cannot prove it became active for this delegate. Chromium builds
 *    that omit lastActiveTime are handled conservatively: unknown means older.
 */
export function shouldScanApprovalTab(target, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  if (!target || typeof target !== "object" || typeof target.id !== "string" || target.id === "") return false;
  const baselineSet = opts.baselineIds instanceof Set
    ? opts.baselineIds
    : new Set(Array.isArray(opts.baselineIds) ? opts.baselineIds : []);
  if (baselineSet.size > 0) return !baselineSet.has(target.id);
  if (!isHistoricalGeminiConversationUrl(target.url)) return true;
  const started = Number(opts.startedAt);
  const delegateStartedAt = Number.isFinite(started) && started > 0 ? started : Date.now();
  const lastActive = targetLastActiveMs(target);
  return lastActive !== null && lastActive >= delegateStartedAt;
}

export function isCardGone(scan, target) {
  const containers = scan && Array.isArray(scan.containers) ? scan.containers : [];
  const wantedButton = normalizeButtonText(target && target.buttonText);
  const wantedHash = target && typeof target.hash === "string" ? target.hash : "";
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    if (wantedHash && cardHash(container.text || "") === wantedHash) {
      // Google keeps the answered banner in the DOM but disables every button on
      // it. That is a real dismissal, not a card still waiting for a click.
      const answered = (Array.isArray(container.buttons) ? container.buttons : []).filter(
        (button) => {
          const label = button && (button.text || button.ariaLabel);
          return Boolean(matchAllowButton(label)) || isDenyButton(label);
        },
      );
      const allAnswered = answered.length > 0 && answered.every((button) => button.disabled === true);
      if (!allAnswered) return false;
    }
    const buttons = Array.isArray(container.buttons) ? container.buttons : [];
    const sameButton = buttons.some(
      (button) =>
        isCandidateVisible(button) &&
        button.disabled !== true &&
        wantedButton !== "" &&
        normalizeButtonText(button.text || button.ariaLabel) === wantedButton,
    );
    if (sameButton) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

export function appendApprovalAudit(logDir, entry) {
  try {
    const dir = typeof logDir === "string" && logDir.trim() !== "" ? logDir.trim() : ".";
    fs.mkdirSync(dir, { recursive: true });
    const source = entry && typeof entry === "object" ? entry : {};
    const record = Object.assign({ t: new Date().toISOString() }, source);
    if (typeof record.t !== "string" || record.t === "") record.t = new Date().toISOString();
    appendLogWithRotate(path.join(dir, AUDIT_FILE), JSON.stringify(record) + "\n");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// In-page scanner (read-only, pierces open shadow roots)
// ---------------------------------------------------------------------------

export function buildScanExpression() {
  return String.raw`(() => {
  "use strict";
  const MAX_CONTAINERS = 8;
  const MAX_BUTTONS = 12;
  const MAX_TEXT = 4000;
  const MAX_NOTICES = 20;
  const MAX_NOTICE_TEXT = 1000;
  const MAX_ANCESTOR_STEPS = 12;
  const norm = (v) =>
    String(v == null ? "" : v)
      .replace(/[\u00a0\u2007\u202f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const visible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const roots = [];
  const seenRoots = new Set();
  const addRoot = (root) => {
    if (root && !seenRoots.has(root)) {
      seenRoots.add(root);
      roots.push(root);
    }
  };
  addRoot(document);
  for (let i = 0; i < roots.length && i < 200; i++) {
    let all = [];
    try {
      all = Array.from(roots[i].querySelectorAll("*"));
    } catch (e) {
      all = [];
    }
    for (const el of all) {
      if (el.shadowRoot) addRoot(el.shadowRoot);
    }
  }
  const parentOf = (el) => {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode && el.getRootNode();
    return root && root.host ? root.host : null;
  };
  const buttonsIn = (node) => {
    const out = [];
    const collect = (root) => {
      let nodes = [];
      try {
        nodes = Array.from(root.querySelectorAll('button,[role="button"]'));
      } catch (e) {
        nodes = [];
      }
      for (const el of nodes) {
        if (!out.includes(el)) out.push(el);
      }
    };
    if (node.querySelectorAll) collect(node);
    for (const root of roots) {
      if (root === document) continue;
      try {
        if (root.host && node.contains && node.contains(root.host)) collect(root);
      } catch (e) {}
    }
    return out;
  };
  const buttonRecord = (el) => {
    const ariaLabel = norm(el.getAttribute("aria-label"));
    const text = ariaLabel || norm(el.textContent);
    const rect = el.getBoundingClientRect();
    const disabled = !!(
      el.disabled ||
      el.hasAttribute("disabled") ||
      el.getAttribute("aria-disabled") === "true"
    );
    return {
      text,
      ariaLabel,
      disabled,
      mark: markButton(el),
      rect: {
        x: rect ? rect.left : 0,
        y: rect ? rect.top : 0,
        width: rect ? rect.width : 0,
        height: rect ? rect.height : 0,
      },
    };
  };
  const DENY = /^(?:don'?t allow\b|do not allow\b|deny\b|cancel\b|不允许|拒绝|取消)/i;
  const ALLOW = /^(?:always allow\b.*|allow once|allow|始终允许.*|仅允许一次.*|允许)$/i;
  const cards = [];
  const seenCards = new Set();
  let buttonSeq = 0;
  const scanId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  const markButton = (el) => {
    let mark = el.__gemlatchApprovalMark;
    if (typeof mark !== "string" || !mark.startsWith(scanId + ":")) {
      mark = scanId + ":" + (++buttonSeq);
      try { el.__gemlatchApprovalMark = mark; } catch (e) {}
    }
    return mark;
  };
  const addCard = (el) => {
    if (!el || seenCards.has(el) || cards.length >= MAX_CONTAINERS) return;
    if (!visible(el)) return;
    const rect = el.getBoundingClientRect();
    if (rect.height > 1400) return;
    const all = buttonsIn(el);
    if (all.length < 2) return;
    const texts = all.map((button) => buttonRecord(button).text);
    const hasDeny = texts.some((text) => DENY.test(text));
    const hasAllow = texts.some((text) => ALLOW.test(text));
    if (!hasDeny || !hasAllow) return;
    seenCards.add(el);
    cards.push({
      text: norm(el.innerText || el.textContent).slice(0, MAX_TEXT),
      buttons: all.slice(0, MAX_BUTTONS).map(buttonRecord),
      tag: String(el.tagName || "").toLowerCase(),
    });
  };
  const selector =
    '[role="dialog"],[role="alertdialog"],mat-card,[class*="tool-confirm"],[class*="confirmation"],[class*="consent"]';
  for (const root of roots) {
    let nodes = [];
    try {
      nodes = Array.from(root.querySelectorAll(selector));
    } catch (e) {
      nodes = [];
    }
    for (const el of nodes) addCard(el);
  }
  if (cards.length === 0) {
    const buttons = [];
    for (const root of roots) {
      let nodes = [];
      try {
        nodes = Array.from(root.querySelectorAll('button,[role="button"]'));
      } catch (e) {
        nodes = [];
      }
      for (const el of nodes) buttons.push(el);
    }
    for (const button of buttons) {
      const text = buttonRecord(button).text;
      if (!ALLOW.test(text) || DENY.test(text)) continue;
      let node = parentOf(button);
      for (let step = 0; step < MAX_ANCESTOR_STEPS && node; step++) {
        const siblings = buttonsIn(node);
        if (siblings.some((candidate) => DENY.test(buttonRecord(candidate).text))) {
          addCard(node);
          break;
        }
        node = parentOf(node);
      }
    }
  }
  // Collect visible snackbar / status / notice text only. The model conversation body is
  // deliberately excluded: it may quote a cutoff phrase in normal prose.
  const notices = [];
  const seenNotices = new Set();
  const seenNoticeTexts = new Set();
  const NOTICE_SELECTOR =
    '[role="alert"],[role="status"],mat-snack-bar-container,mat-snack-bar-container *,.mat-mdc-snack-bar-label,gem-snackbar,[class*="snackbar"],[class*="snack-bar"],[class*="toast"],[class*="notification"],[class*="notice"],[class*="banner"],[class*="warning"]';
  const CONVERSATION_BODY_SELECTOR = "model-response,user-query,.conversation-container,.response-content,.query-text";
  for (const root of roots) {
    if (notices.length >= MAX_NOTICES) break;
    let nodes = [];
    try {
      nodes = Array.from(root.querySelectorAll(NOTICE_SELECTOR));
    } catch (e) {
      nodes = [];
    }
    for (const el of nodes) {
      if (notices.length >= MAX_NOTICES) break;
      if (seenNotices.has(el) || !visible(el)) continue;
      seenNotices.add(el);
      let insideConversation = false;
      try {
        insideConversation = Boolean(el.closest && el.closest(CONVERSATION_BODY_SELECTOR));
      } catch (e) {}
      if (insideConversation) continue;
      const text = norm(el.innerText || el.textContent).slice(0, MAX_NOTICE_TEXT);
      if (!text || seenNoticeTexts.has(text)) continue;
      seenNoticeTexts.add(text);
      notices.push(text);
    }
  }
  const page = {
    url: String(location.href || ""),
    origin: String(location.origin || ""),
    path: String(location.pathname || ""),
    hasRecaptcha: !!document.querySelector('iframe[src*="recaptcha"]'),
    hasPassword: !!document.querySelector('input[type="password"]'),
    signInVisible: Array.from(document.querySelectorAll("button,a")).some(
      (el) => visible(el) && /^(?:sign in|log in|登录)$/i.test(norm(el.textContent)),
    ),
    viewportWidth: Number(window.innerWidth) || 0,
    viewportHeight: Number(window.innerHeight) || 0,
  };
  return { page, containers: cards, notices };
})()`;
}

// Scroll a matched, enabled approval button into the viewport before clicking it.
// The scan expression tags its DOM nodes with an unguessable per-scan marker so
// this helper addresses only the element that was just identified by the picker.
export function buildApprovalScrollExpression(mark) {
  if (typeof mark !== "string" || !/^[A-Za-z0-9-]+:[0-9]+$/.test(mark) || mark.length > 96) return "";
  return [
    "(() => {",
    '  "use strict";',
    "  const mark = " + JSON.stringify(mark) + ";",
    "  const roots = []; const seen = new Set();",
    "  const add = (root) => { if (root && !seen.has(root)) { seen.add(root); roots.push(root); } };",
    "  add(document);",
    "  for (let i = 0; i < roots.length && i < 200; i++) {",
    "    let nodes = []; try { nodes = Array.from(roots[i].querySelectorAll('*')); } catch (e) {}",
    "    for (const el of nodes) if (el.shadowRoot) add(el.shadowRoot);",
    "  }",
    "  let target = null;",
    "  for (const root of roots) {",
    "    let buttons = []; try { buttons = Array.from(root.querySelectorAll('button,[role=\"button\"]')); } catch (e) {}",
    "    for (const el of buttons) if (el && el.__gemlatchApprovalMark === mark) { target = el; break; }",
    "    if (target) break;",
    "  }",
    "  if (!target || typeof target.scrollIntoView !== 'function') return null;",
    "  target.scrollIntoView({ block: 'center', inline: 'nearest' });",
    "  const r = target.getBoundingClientRect();",
    "  return { mark, x: r.left, y: r.top, width: r.width, height: r.height, viewportWidth: Number(window.innerWidth) || 0, viewportHeight: Number(window.innerHeight) || 0 };",
    "})()",
  ].join("\n");
}

export const MAX_APPROVAL_SCROLL_ATTEMPTS = 2;
export const APPROVAL_SCROLL_SETTLE_MS = 150;

// ---------------------------------------------------------------------------
// One-shot scan + click
// ---------------------------------------------------------------------------

function emptyResult(reason) {
  return {
    clicked: false,
    toolName: null,
    buttonText: null,
    cardHash: null,
    reason,
    dismissed: false,
  };
}

export async function scanAndApproveOnce(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const port = Number(opts.cdpPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return emptyResult("invalid_cdp_port");
  const mention = typeof opts.mention === "string" ? opts.mention.trim() : "";
  if (!mention) return emptyResult("missing_mention");
  const mode = opts.mode === "once" ? "once" : "always";
  const knownTools = Array.isArray(opts.knownTools) ? opts.knownTools : [];
  const forbiddenTools = Array.isArray(opts.forbiddenTools) ? opts.forbiddenTools : [];
  const logDir = typeof opts.logDir === "string" ? opts.logDir : "";
  const clickBudget = Number.isInteger(opts.clickBudget) ? opts.clickBudget : 1;
  if (clickBudget < 1) return emptyResult("click_budget_exhausted");

  const version = await getCdpVersion(port);
  if (!version) return emptyResult("cdp_unreachable");

  const expression = buildScanExpression();
  const baseline = new Set(Array.isArray(opts.baselineIds) ? opts.baselineIds.filter(Boolean) : []);
  const startedRaw = Number(opts.startedAt);
  const startedAt = Number.isFinite(startedRaw) && startedRaw > 0 ? startedRaw : Date.now();
  const targets = await listTabTargets(port, baseline, startedAt);
  if (targets.length === 0) return emptyResult("gemini_tab_unavailable");

  // Gemini opens a fresh tab per delegate and older tabs keep their own (already
  // answered) banners, so every tab is checked and only an unanswered card is clicked.
  let lastReason = "no_card";
  for (const target of targets) {
    const result = await scanAndApproveTab({
      target,
      expression,
      mention,
      mode,
      knownTools,
      forbiddenTools,
      logDir,
      clickBudget,
    });
    if (result.clicked) return result;
    // A cutoff notice is terminal for this run: do not keep waiting or looking for a
    // card on other tabs after the UI told us the response was stopped.
    if (result.reason === "thinking_cutoff") return result;
    if (result.reason && result.reason !== "no_card" && result.reason !== "no_matching_card") {
      lastReason = result.reason;
    } else if (lastReason === "no_card") {
      lastReason = result.reason || lastReason;
    }
  }
  return emptyResult(lastReason);
}

// Read the raw /json/list entries rather than the normalized target list: only the raw
// objects can carry a lastActiveTime field on Chromium builds that expose one. The HTTP
// timeout bounds this discovery call even if the browser stalls.
function listRawCdpTargets(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let parsedPort;
    try {
      parsedPort = normalizePort(port);
    } catch {
      resolve([]);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.get(
        { host: "127.0.0.1", port: parsedPort, path: "/json/list", agent: false, headers: { Accept: "application/json" } },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            finish([]);
            return;
          }
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) {
              res.destroy();
              finish([]);
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              finish(Array.isArray(json) ? json : []);
            } catch {
              finish([]);
            }
          });
          res.on("error", () => finish([]));
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("CDP target list timed out"));
      });
      req.on("error", () => finish([]));
    } catch {
      finish([]);
    }
  });
}

async function listTabTargets(port, baseline, startedAt) {
  try {
    const targets = await listRawCdpTargets(port);
    const pages = (Array.isArray(targets) ? targets : []).filter(
      (target) =>
        target &&
        target.type === "page" &&
        typeof target.id === "string" &&
        target.id !== "" &&
        typeof target.webSocketDebuggerUrl === "string" &&
        target.webSocketDebuggerUrl !== "" &&
        typeof target.url === "string" &&
        /^https:\/\/gemini\.google\.com\//.test(target.url),
    );
    const baselineIds = baseline instanceof Set ? baseline : new Set();
    return pages.filter((target) => shouldScanApprovalTab(target, { baselineIds, startedAt }));
  } catch {
    return [];
  }
}

async function scanAndApproveTab(ctx) {
  const { target, expression, mention, mode, knownTools, forbiddenTools, logDir, clickBudget } = ctx;
  let session = null;
  try {
    session = await connectCdp(target.webSocketDebuggerUrl, { timeoutMs: 5000 });
  } catch {
    return emptyResult("cdp_connect_failed");
  }

  try {
    let scan = await evaluate(session, expression, { timeoutMs: DEFAULT_SCAN_TIMEOUT_MS });
    // A long first-use conversation can stack cards below the fold. Gemini only
    // answers a real pointer click inside the viewport, so scroll a card that the
    // strict picker already matched, then rescan and click only its fresh geometry.
    for (let scrollAttempts = 0; ; scrollAttempts++) {
      const pageReason = checkPageGuard(scan && scan.page);
      if (pageReason) return emptyResult(pageReason);
      if (detectThinkingCutoff(scan)) return emptyResult("thinking_cutoff");

      const viewport = {
        width: scan && scan.page ? Number(scan.page.viewportWidth) : 0,
        height: scan && scan.page ? Number(scan.page.viewportHeight) : 0,
      };
      const containers = scan && Array.isArray(scan.containers) ? scan.containers : [];
      if (containers.length === 0) return emptyResult("no_card");

      let clickable = null;
      let offscreenMark = null;
      for (const container of containers) {
        if (!container || typeof container !== "object") continue;
        const candidates = Array.isArray(container.buttons) ? container.buttons : [];
        const containerText = typeof container.text === "string" ? container.text : "";
        const pick = pickApprovalButton(candidates, {
          mention,
          mode,
          knownTools,
          forbiddenTools,
          containerText,
        });
        if (!pick) continue;

        const candidate = candidates[pick.buttonIndex];
        if (!candidate || candidate.disabled === true) continue;
        const rect = candidate.rect;
        const point = buildClickPoint(rect);
        if (!point) continue;
        if (isPointInViewport(point, viewport)) {
          const events = buildClickEvents(rect);
          if (!events) continue;
          clickable = { container, candidate, pick, rect, point, events };
          break;
        }
        if (!offscreenMark && typeof candidate.mark === "string" && candidate.mark) {
          offscreenMark = candidate.mark;
        }
      }

      if (!clickable) {
        if (!offscreenMark || scrollAttempts >= MAX_APPROVAL_SCROLL_ATTEMPTS) {
          return emptyResult("no_matching_card");
        }
        let moved = null;
        try {
          moved = await evaluate(session, buildApprovalScrollExpression(offscreenMark), {
            timeoutMs: DEFAULT_SCAN_TIMEOUT_MS,
          });
        } catch {
          return emptyResult("scan_failed");
        }
        if (!moved || typeof moved !== "object") return emptyResult("no_matching_card");
        await sleep(APPROVAL_SCROLL_SETTLE_MS);
        try {
          scan = await evaluate(session, expression, { timeoutMs: DEFAULT_SCAN_TIMEOUT_MS });
        } catch {
          return emptyResult("scan_failed");
        }
        continue;
      }

      const { container, candidate, pick, rect, point, events } = clickable;
      const hash = cardHash(container.text || pick.buttonText);
      for (const event of events) {
        await session.send("Input.dispatchMouseEvent", event, 3000);
        if (event.type === "mouseMoved") await sleep(MOUSE_SETTLE_MS);
        if (event.type === "mousePressed") await sleep(20);
      }

      await sleep(DEFAULT_CLICK_COOLDOWN_MS);

      let dismissed = false;
      const dismissDeadline = Date.now() + DISMISS_WAIT_MS;
      for (;;) {
        try {
          const after = await evaluate(session, expression, { timeoutMs: DEFAULT_SCAN_TIMEOUT_MS });
          dismissed = isCardGone(after, {
            hash,
            toolName: pick.toolName,
            buttonText: pick.buttonText,
          });
        } catch {
          dismissed = false;
        }
        if (dismissed) break;
        if (Date.now() >= dismissDeadline) break;
        await sleep(DISMISS_POLL_MS);
      }

      if (logDir) {
        appendApprovalAudit(logDir, {
          mention,
          toolName: pick.toolName,
          buttonClicked: pick.buttonText,
          mode,
          cardHash: hash,
          dismissed,
          tab: String(target.url || "").slice(-24),
        });
      }

      return {
        clicked: true,
        toolName: pick.toolName,
        buttonText: pick.buttonText,
        cardHash: hash,
        reason: pick.reason,
        dismissed,
      };
    }
  } catch {
    return emptyResult("scan_failed");
  } finally {
    if (session) session.close();
  }
}

// ---------------------------------------------------------------------------
// Bounded polling loop for one delegate lifecycle
// ---------------------------------------------------------------------------

export function startCardApprover(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const intervalMs = clampInt(opts.intervalMs, 800, 200, 10000);
  const maxClicks = clampInt(opts.maxClicks, 12, 1, 100);
  const mode = opts.mode === "once" ? "once" : "always";
  const mention = typeof opts.mention === "string" ? opts.mention.trim() : "";
  const knownTools = Array.isArray(opts.knownTools) ? opts.knownTools.slice() : [];
  const forbiddenTools = Array.isArray(opts.forbiddenTools) ? opts.forbiddenTools.slice() : undefined;
  const baselineIds = Array.isArray(opts.baselineIds) ? opts.baselineIds.slice() : undefined;
  const logDir = typeof opts.logDir === "string" ? opts.logDir : "";
  const signal = opts.signal;
  const startedRaw = Number(opts.startedAt);
  const startedAt = Number.isFinite(startedRaw) && startedRaw > 0 ? startedRaw : Date.now();
  // Defaults are the production values; the optional scanOnce/hardTimeoutMs seams are
  // only used by unit tests to exercise a hanging CDP call without waiting five seconds.
  const scanOnce = typeof opts.scanOnce === "function" ? opts.scanOnce : scanAndApproveOnce;
  const hardTimeoutMs = clampInt(opts.hardTimeoutMs, HARD_SCAN_TIMEOUT_MS, 10, 60000);

  const clicks = [];
  const misses = new Map();
  const stats = { scans: 0, lastReason: null };
  let stopped = false;
  let abortedReason = null;
  let timer = null;
  let active = null;
  // Single-flight gate: a tick that overruns its scan budget must not let a second
  // timer stack another scan / CDP request on top of the still-pending one.
  let inFlight = false;
  let pendingScan = null;

  function removeAbortListener() {

    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  }

  function onAbort() {
    finish("aborted");
  }

  function finish(reason) {
    if (!abortedReason) abortedReason = reason || null;
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    removeAbortListener();
  }

  if (signal) {
    if (signal.aborted) {
      finish("aborted");
    } else if (typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  function applyResult(result, { countScan = true } = {}) {
    if (countScan) stats.scans += 1;
    stats.lastReason = result && result.reason ? result.reason : null;
    if (result && result.reason === "thinking_cutoff") {
      finish("thinking_cutoff");
      return true;
    }
    if (result && result.clicked) {
      const key = String(result.toolName || "?") + ":" + String(result.cardHash || "?");
      clicks.push({
        t: new Date().toISOString(),
        mention,
        toolName: result.toolName,
        buttonClicked: result.buttonText,
        mode,
        cardHash: result.cardHash,
        dismissed: result.dismissed,
      });
      if (result.dismissed) {
        misses.delete(key);
      } else {
        const count = (misses.get(key) || 0) + 1;
        misses.set(key, count);
        if (count >= 2) {
          finish("card_did_not_dismiss");
          return true;
        }
      }
      if (clicks.length >= maxClicks) {
        finish("max_clicks_reached");
        return true;
      }
      return stopped;
    }
    return stopped;
  }

  async function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      if (stopped) return;
      if (clicks.length >= maxClicks) {
        finish("max_clicks_reached");
        return;
      }
      if (pendingScan) {
        // The previous scan exceeded hardTimeoutMs and its promise is still unsettled.
        // Skip this tick rather than pile up concurrent CDP requests; the late outcome
        // is still recorded by the .then handler below when it eventually arrives.
        stats.lastReason = "scan_timeout";
        schedule();
        return;
      }
      let timedOut = false;
      const pending = Promise.resolve().then(() => scanOnce({
        cdpPort: opts.cdpPort,
        mention,
        mode,
        knownTools,
        ...(forbiddenTools ? { forbiddenTools } : {}),
        ...(baselineIds ? { baselineIds } : {}),
        startedAt,
        logDir,
        clickBudget: Math.max(1, maxClicks - clicks.length),
      }));
      pendingScan = pending;
      pending.then(
        (late) => {
          if (pendingScan === pending) pendingScan = null;
          if (timedOut && !stopped && late) applyResult(late, { countScan: false });
        },
        () => {
          if (pendingScan === pending) pendingScan = null;
        },
      );
      let timeoutHandle = null;
      const timeout = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          resolve(emptyResult("scan_timeout"));
        }, hardTimeoutMs);
      });
      let result;
      try {
        result = await Promise.race([pending.catch(() => emptyResult("scan_error")), timeout]);
      } finally {
        clearTimeout(timeoutHandle);
      }
      if (timedOut) {
        stats.scans += 1;
        stats.lastReason = "scan_timeout";
        schedule();
        return;
      }
      const stoppedByResult = applyResult(result);
      if (stoppedByResult || stopped) return;
      schedule();
    } finally {
      inFlight = false;
    }
  }

  function runTick() {
    if (stopped) return Promise.resolve();
    const promise = tick()
      .catch(() => {})
      .finally(() => {
        if (active === promise) active = null;
      });
    active = promise;
    return promise;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void runTick();
    }, intervalMs);
  }

  if (!stopped) void runTick();

  return {
    stop() {
      finish("stopped");
      return active || Promise.resolve();
    },
    summary() {
      const list = clicks.slice();
      list.abortedReason = abortedReason;
      list.clickCount = list.length;
      return list;
    },
    getState() {
      return {
        scans: stats.scans,
        lastReason: stats.lastReason,
        abortedReason,
        stopped,
        clickCount: clicks.length,
        inFlight: Boolean(inFlight),
        scanPending: Boolean(pendingScan),
      };
    },
  };
}
