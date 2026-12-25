import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  DEFAULT_BROWSER_BOUNDS,
  buildEvaluateParams,
  buildNewTargetPath,
  isGeminiUrl,
  normalizePort,
  normalizeTarget,
  normalizeWindowState,
  openCdpTarget,
  parseCdpVersion,
  pickGeminiTarget,
  resolveCdpHttpUrl,
  resolveWindowBounds,
} from "../lib/cdp.mjs";
import {
  appendApprovalAudit,
  buildClickEvents,
  buildClickPoint,
  buildApprovalScrollExpression,
  buildScanExpression,
  cardHash,
  checkPageGuard,
  containerMentions,
  detectThinkingCutoff,
  detectToolName,
  HARD_SCAN_TIMEOUT_MS,
  isCardGone,
  isHistoricalGeminiConversationUrl,
  isPointInViewport,
  matchAllowButton,
  MAX_APPROVAL_SCROLL_ATTEMPTS,
  normalizeButtonText,
  pickApprovalButton,
  scanAndApproveOnce,
  shouldScanApprovalTab,
  startCardApprover,
  targetLastActiveMs,
  THINKING_CUTOFF_RE,
} from "../lib/card-approver.mjs";
import { buildWarmupPrompt, warmupExpectedTools } from "../lib/bootstrap.mjs";
import { approvalBaselineIds, dispatchDelegate } from "../lib/dispatcher.mjs";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function button(text, extra = {}) {
  return {
    text,
    ariaLabel: "",
    disabled: false,
    rect: { width: 120, height: 40 },
    ...extra,
  };
}

const CARD_TEXT = "Gemlatch wants to use the safe_patch tool in your workspace.";
const BASE = {
  mention: "Gemlatch",
  mode: "always",
  knownTools: ["safe_patch", "batch_read", "shell_exec"],
  forbiddenTools: [],
};

// ---------------------------------------------------------------------------
// pickApprovalButton: the eight required situations
// ---------------------------------------------------------------------------

test("pickApprovalButton prefers Always allow and reports the tool identity", () => {
  const result = pickApprovalButton(
    [button("Don't allow"), button("Always allow"), button("Allow once")],
    { ...BASE, containerText: CARD_TEXT },
  );
  assert.deepEqual(result, {
    buttonIndex: 1,
    buttonText: "Always allow",
    toolName: "safe_patch",
    reason: "always_allow",
  });
});

test("pickApprovalButton falls back to Allow once when the card has no Always option", () => {
  const result = pickApprovalButton([button("Don't allow"), button("Allow once")], {
    ...BASE,
    containerText: CARD_TEXT,
  });
  assert.equal(result.buttonIndex, 1);
  assert.equal(result.buttonText, "Allow once");
  assert.equal(result.reason, "allow_once");
  assert.equal(result.toolName, "safe_patch");
});

test("pickApprovalButton honours mode=once and never picks Always allow", () => {
  const candidates = [button("Don't allow"), button("Always allow"), button("Allow once")];
  const result = pickApprovalButton(candidates, {
    ...BASE,
    mode: "once",
    containerText: CARD_TEXT,
  });
  assert.equal(result.buttonIndex, 2);
  assert.equal(result.reason, "allow_once");
  assert.equal(
    pickApprovalButton([button("Don't allow"), button("Always allow")], {
      ...BASE,
      mode: "once",
      containerText: CARD_TEXT,
    }),
    null,
  );
});

test("pickApprovalButton recognises Chinese button labels", () => {
  const always = pickApprovalButton([button("不允许"), button("始终允许")], {
    ...BASE,
    containerText: CARD_TEXT,
  });
  assert.equal(always.buttonIndex, 1);
  assert.equal(always.buttonText, "始终允许");
  assert.equal(always.reason, "always_allow");

  const once = pickApprovalButton([button("拒绝"), button("仅允许一次")], {
    ...BASE,
    containerText: CARD_TEXT,
  });
  assert.equal(once.buttonText, "仅允许一次");
  assert.equal(once.reason, "allow_once");

  const oncePreferred = pickApprovalButton(
    [button("不允许"), button("始终允许"), button("仅允许一次")],
    { ...BASE, mode: "once", containerText: CARD_TEXT },
  );
  assert.equal(oncePreferred.buttonIndex, 2);
});

test("pickApprovalButton rejects cards that do not mention the configured app", () => {
  const candidates = [button("Don't allow"), button("Always allow")];
  assert.equal(
    pickApprovalButton(candidates, {
      ...BASE,
      containerText: "AnotherApp wants to use the safe_patch tool.",
    }),
    null,
  );
  assert.equal(
    pickApprovalButton(candidates, {
      ...BASE,
      containerText: "GemlatchX wants to use the safe_patch tool.",
    }),
    null,
  );
  assert.equal(
    pickApprovalButton(candidates, { ...BASE, mention: "", containerText: CARD_TEXT }),
    null,
  );
  // Identity may also ride on a candidate's cardText when no container text is supplied.
  const attached = candidates.map((candidate) => ({ ...candidate, cardText: CARD_TEXT }));
  assert.equal(pickApprovalButton(attached, { ...BASE }).buttonIndex, 1);
});

test("pickApprovalButton hard-excludes shell_exec and forbiddenTools", () => {
  const candidates = [button("Don't allow"), button("Always allow")];
  assert.equal(
    pickApprovalButton(candidates, {
      ...BASE,
      containerText: "Gemlatch wants to use shell_exec in your workspace.",
    }),
    null,
  );
  assert.equal(
    pickApprovalButton(candidates, {
      ...BASE,
      knownTools: ["safe_patch", "delete_file"],
      forbiddenTools: ["delete_file"],
      containerText: "Gemlatch wants to use delete_file in your workspace.",
    }),
    null,
  );
  assert.equal(
    pickApprovalButton(
      [
        button("Don't allow", { toolName: "shell_exec" }),
        button("Always allow", { toolName: "shell_exec" }),
      ],
      { ...BASE, containerText: CARD_TEXT },
    ),
    null,
  );
  // shell_exec is forbidden even when the gateway does not advertise it.
  assert.equal(
    pickApprovalButton(candidates, {
      ...BASE,
      knownTools: ["safe_patch"],
      containerText: "Gemlatch wants to use shell_exec in your workspace.",
    }),
    null,
  );
});

test("pickApprovalButton excludes disabled, hidden and zero-size buttons", () => {
  const deny = button("Don't allow");
  assert.equal(
    pickApprovalButton([deny, button("Always allow", { disabled: true })], {
      ...BASE,
      containerText: CARD_TEXT,
    }),
    null,
  );
  assert.equal(
    pickApprovalButton([deny, button("Always allow", { rect: { width: 0, height: 0 } }), button("Allow once")], {
      ...BASE,
      containerText: CARD_TEXT,
    }).buttonIndex,
    2,
  );
  assert.equal(
    pickApprovalButton([deny, button("Always allow", { hidden: true }), button("Allow once")], {
      ...BASE,
      containerText: CARD_TEXT,
    }).buttonIndex,
    2,
  );
  // A disabled denial button is not a usable anchor.
  assert.equal(
    pickApprovalButton([button("Don't allow", { disabled: true }), button("Always allow")], {
      ...BASE,
      containerText: CARD_TEXT,
    }),
    null,
  );
});

test("pickApprovalButton never returns the denial button", () => {
  const reversed = [button("Always allow"), button("Don't allow")];
  assert.equal(pickApprovalButton(reversed, { ...BASE, containerText: CARD_TEXT }).buttonIndex, 0);
  assert.equal(
    pickApprovalButton([button("Don't allow"), button("Cancel")], {
      ...BASE,
      containerText: CARD_TEXT,
    }),
    null,
  );
  // Positive blacklist: a destructive label must not be clicked.
  assert.equal(
    pickApprovalButton([button("Don't allow"), button("Always allow and delete files")], {
      ...BASE,
      containerText: CARD_TEXT,
    }),
    null,
  );
  assert.equal(
    pickApprovalButton([button("Do not allow"), button("Block safe_patch")], {
      ...BASE,
      containerText: CARD_TEXT,
    }),
    null,
  );
});

test("pickApprovalButton requires an enabled denial anchor", () => {
  assert.equal(
    pickApprovalButton([button("Always allow")], { ...BASE, containerText: CARD_TEXT }),
    null,
  );
  assert.equal(
    pickApprovalButton([button("Allow once")], { ...BASE, containerText: CARD_TEXT }),
    null,
  );
});

test("pickApprovalButton rejects unknown tools when a known set is provided", () => {
  const candidates = [button("Don't allow"), button("Always allow")];
  assert.equal(
    pickApprovalButton(candidates, {
      ...BASE,
      knownTools: ["safe_patch"],
      containerText: "Gemlatch wants to use mystery_tool in your workspace.",
    }),
    null,
  );
  assert.equal(
    pickApprovalButton(
      [
        button("Don't allow", { toolName: "mystery_tool" }),
        button("Always allow", { toolName: "mystery_tool" }),
      ],
      { ...BASE, knownTools: ["safe_patch"], containerText: CARD_TEXT },
    ),
    null,
  );
});

test("pickApprovalButton detects the tool name from card text or candidate toolName", () => {
  const fromText = pickApprovalButton([button("Don't allow"), button("Always allow")], {
    ...BASE,
    containerText: CARD_TEXT,
  });
  assert.equal(fromText.toolName, "safe_patch");
  const explicit = pickApprovalButton(
    [button("Don't allow"), button("Always allow", { toolName: "batch_read" })],
    { ...BASE, knownTools: ["batch_read"], containerText: CARD_TEXT.replace("safe_patch", "batch_read") },
  );
  assert.equal(explicit.toolName, "batch_read");
});

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

test("normalizeButtonText folds unicode spaces, curly apostrophes and case", () => {
  assert.equal(normalizeButtonText("  Don\u2019t\u00a0  ALLOW  "), "don't allow");
  assert.equal(normalizeButtonText("Always   allow"), "always allow");
  assert.equal(normalizeButtonText(null), "");
});

test("containerMentions applies unicode word boundaries and case folding", () => {
  assert.equal(containerMentions("gemlatch wants access", "Gemlatch"), true);
  assert.equal(containerMentions("The Gemlatch app asks", "Gemlatch"), true);
  assert.equal(containerMentions("GemlatchX wants access", "Gemlatch"), false);
  assert.equal(containerMentions("xGemlatch wants access", "Gemlatch"), false);
  assert.equal(containerMentions("Gemlatch", ""), false);
  assert.equal(containerMentions("use Gem.latch now", "Gem.latch"), true);
  assert.equal(containerMentions("use GemXlatch now", "Gem.latch"), false);
});

test("detectToolName prefers whole, longest tool names", () => {
  assert.equal(detectToolName("call safe_patch now", ["patch", "safe_patch"]), "safe_patch");
  assert.equal(detectToolName("call unsafe_patch now", ["patch", "safe_patch"]), null);
  assert.equal(detectToolName("call batch_read now", ["batch", "batch_read"]), "batch_read");
  assert.equal(detectToolName("nothing here", ["safe_patch"]), null);
});

test("matchAllowButton separates Always from Allow once and filters negatives", () => {
  assert.equal(matchAllowButton("Always allow", "always"), "always_allow");
  assert.equal(matchAllowButton("Always allow for this chat", "always"), "always_allow");
  assert.equal(matchAllowButton("Always allow", "once"), null);
  assert.equal(matchAllowButton("Allow once", "always"), "allow_once");
  assert.equal(matchAllowButton("Allow", "once"), "allow_once");
  assert.equal(matchAllowButton("Don't allow", "always"), null);
  assert.equal(matchAllowButton("Always allow and delete files", "always"), null);
});

// ---------------------------------------------------------------------------
// Click geometry and page guard
// ---------------------------------------------------------------------------

test("buildClickPoint targets the centre and rejects invisible rects", () => {
  assert.deepEqual(buildClickPoint({ x: 100, y: 50, width: 80, height: 40 }), { x: 140, y: 70 });
  assert.deepEqual(buildClickPoint({ left: 10, top: 20, width: 10, height: 10 }), { x: 15, y: 25 });
  assert.equal(buildClickPoint({ x: 1, y: 1, width: 0, height: 10 }), null);
  assert.equal(buildClickPoint(null), null);
});

test("buildClickEvents emits mouseMoved, mousePressed and mouseReleased in order", () => {
  const events = buildClickEvents({ x: 100, y: 50, width: 80, height: 40 });
  assert.deepEqual(events.map((event) => event.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.deepEqual(events.map((event) => [event.x, event.y]), [[140, 70], [140, 70], [140, 70]]);
  assert.equal(events[1].button, "left");
  assert.equal(events[1].buttons, 1);
  assert.equal(events[2].buttons, 0);
  assert.equal(buildClickEvents({ x: 0, y: 0, width: 0, height: 0 }), null);
});

test("isPointInViewport keeps clicks inside the visible page", () => {
  assert.equal(isPointInViewport({ x: 10, y: 10 }, { width: 100, height: 100 }), true);
  assert.equal(isPointInViewport({ x: 101, y: 10 }, { width: 100, height: 100 }), false);
  assert.equal(isPointInViewport({ x: -1, y: 10 }, { width: 100, height: 100 }), false);
  assert.equal(isPointInViewport({ x: 10, y: 10 }, null), true);
});

test("checkPageGuard accepts the Gemini app and blocks unsafe pages", () => {
  const app = {
    url: "https://gemini.google.com/app",
    origin: "https://gemini.google.com",
    path: "/app",
  };
  assert.equal(checkPageGuard(app), null);
  assert.equal(checkPageGuard({ ...app, origin: "https://example.com" }), "not_gemini");
  assert.equal(
    checkPageGuard({ ...app, url: "https://gemini.google.com/signin", path: "/signin" }),
    "blocked_path",
  );
  assert.equal(
    checkPageGuard({ ...app, url: "https://gemini.google.com/consent", path: "/consent" }),
    "blocked_path",
  );
  assert.equal(checkPageGuard({ ...app, hasRecaptcha: true }), "captcha");
  assert.equal(checkPageGuard({ ...app, hasPassword: true }), "login_page");
  assert.equal(checkPageGuard({ ...app, signInVisible: true }), "login_page");
});

test("isCardGone treats a persisting card or button as not dismissed", () => {
  const target = { hash: cardHash(CARD_TEXT), buttonText: "Always allow", toolName: "safe_patch" };
  const sameCard = { containers: [{ text: CARD_TEXT, buttons: [button("Don't allow"), button("Always allow")] }] };
  assert.equal(isCardGone(sameCard, target), false);
  const sameButton = { containers: [{ text: "Some other card", buttons: [button("Always allow")] }] };
  assert.equal(isCardGone(sameButton, target), false);
  const disabledButton = {
    containers: [{ text: "Some other card", buttons: [button("Always allow", { disabled: true })] }],
  };
  assert.equal(isCardGone(disabledButton, target), true);
  assert.equal(isCardGone({ containers: [] }, target), true);
});

// ---------------------------------------------------------------------------
// Hashing and audit log
// ---------------------------------------------------------------------------

test("cardHash is a stable 8-hex prefix of sha256", () => {
  assert.equal(cardHash(CARD_TEXT), cardHash("  " + CARD_TEXT.replace(" ", "   ") + "  "));
  assert.notEqual(cardHash(CARD_TEXT), cardHash(CARD_TEXT + " extra"));
  assert.match(cardHash(CARD_TEXT), /^[0-9a-f]{8}$/);
  assert.match(cardHash(null), /^[0-9a-f]{8}$/);
  assert.equal(cardHash(null), cardHash(""));
});

test("appendApprovalAudit appends one JSON line per click and stays silent on failure", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-approver-"));
  try {
    const first = appendApprovalAudit(dir, {
      mention: "Gemlatch",
      toolName: "safe_patch",
      buttonClicked: "Always allow",
      mode: "always",
      cardHash: "a1b2c3d4",
      dismissed: true,
    });
    const second = appendApprovalAudit(dir, {
      mention: "Gemlatch",
      toolName: "batch_read",
      buttonClicked: "Allow once",
      mode: "always",
      cardHash: "deadbeef",
      dismissed: false,
    });
    assert.equal(first, true);
    assert.equal(second, true);
    const lines = fs
      .readFileSync(path.join(dir, "approval-audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    assert.equal(lines.length, 2);
    const record = JSON.parse(lines[0]);
    assert.equal(record.mention, "Gemlatch");
    assert.equal(record.toolName, "safe_patch");
    assert.equal(record.buttonClicked, "Always allow");
    assert.equal(record.cardHash, "a1b2c3d4");
    assert.equal(record.dismissed, true);
    assert.equal(typeof record.t, "string");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const blocker = path.join(os.tmpdir(), "gemlatch-approver-blocker-" + process.pid);
  fs.writeFileSync(blocker, "not a directory");
  try {
    assert.equal(appendApprovalAudit(blocker, { toolName: "safe_patch" }), false);
  } finally {
    fs.rmSync(blocker, { force: true });
  }
});

test("buildScanExpression is a deterministic shadow-root piercing IIFE", () => {
  const expression = buildScanExpression();
  assert.equal(typeof expression, "string");
  assert.equal(expression, buildScanExpression());
  assert.ok(expression.startsWith("(() => {"));
  assert.ok(expression.endsWith("})()"));
  assert.ok(expression.includes("shadowRoot"));
  assert.ok(expression.includes("getBoundingClientRect"));
  assert.ok(expression.includes("Input") === false);
  assert.ok(expression.includes("BT") === false);
  assert.ok(expression.includes("notices"), "the scan returns visible notice text for cutoff detection");
  assert.ok(expression.includes("mat-snack-bar-container"));
  assert.ok(expression.includes("model-response"), "model conversation body is excluded from notice collection");
  assert.ok(expression.includes("[class*=\"banner\"]") || expression.includes("[class*=\"warning\"]"));
});

// ---------------------------------------------------------------------------
// lib/cdp.mjs pure builders
// ---------------------------------------------------------------------------

test("normalizePort accepts numbers and numeric strings and rejects junk", () => {
  assert.equal(normalizePort(9222), 9222);
  assert.equal(normalizePort("9222"), 9222);
  assert.equal(normalizePort(" 9222 "), 9222);
  assert.throws(() => normalizePort(0), TypeError);
  assert.throws(() => normalizePort(70000), TypeError);
  assert.throws(() => normalizePort("abc"), TypeError);
  assert.throws(() => normalizePort(null), TypeError);
});

test("resolveCdpHttpUrl always targets loopback with a leading slash", () => {
  assert.equal(resolveCdpHttpUrl(9222), "http://127.0.0.1:9222/json/version");
  assert.equal(resolveCdpHttpUrl(9222, "/json/list"), "http://127.0.0.1:9222/json/list");
  assert.equal(resolveCdpHttpUrl("9222", "json/list"), "http://127.0.0.1:9222/json/list");
  assert.equal(resolveCdpHttpUrl(9222, "/json/new?https%3A%2F%2Fexample.com"), "http://127.0.0.1:9222/json/new?https%3A%2F%2Fexample.com");
});

test("buildNewTargetPath percent-encodes the URL", () => {
  const target = "https://gemini.google.com/app";
  const built = buildNewTargetPath(target);
  assert.equal(built, "/json/new?" + encodeURIComponent(target));
  assert.equal(decodeURIComponent(built.slice("/json/new?".length)), target);
  assert.throws(() => buildNewTargetPath(""), TypeError);
});

test("parseCdpVersion detects headless browsers", () => {
  assert.deepEqual(
    parseCdpVersion({
      Browser: "HeadlessChrome/120.0.0.0",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x",
    }),
    {
      browser: "HeadlessChrome/120.0.0.0",
      headless: true,
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x",
    },
  );
  assert.equal(parseCdpVersion({ Browser: "Edg/120.0.0.0" }).headless, false);
  assert.equal(parseCdpVersion({ Browser: "Edg/120.0.0.0" }).webSocketDebuggerUrl, null);
  assert.equal(parseCdpVersion(null), null);
  assert.equal(parseCdpVersion([]), null);
  assert.equal(parseCdpVersion({}), null);
});

test("normalizeTarget keeps the target contract and rejects id-less entries", () => {
  assert.deepEqual(
    normalizeTarget({ id: "A1", type: "page", url: "https://gemini.google.com/app", title: "Gemini" }),
    {
      id: "A1",
      type: "page",
      url: "https://gemini.google.com/app",
      title: "Gemini",
      webSocketDebuggerUrl: null,
    },
  );
  assert.equal(normalizeTarget({ type: "page" }), null);
  assert.equal(normalizeTarget(null), null);
  assert.equal(normalizeTarget("x"), null);
});

test("pickGeminiTarget prefers the /app page and skips non-pages", () => {
  const targets = [
    { id: "1", type: "page", url: "https://gemini.google.com/share/abc" },
    { id: "2", type: "page", url: "https://example.com/" },
    { id: "3", type: "iframe", url: "https://gemini.google.com/app" },
    { id: "4", type: "page", url: "https://gemini.google.com/app" },
  ];
  assert.equal(pickGeminiTarget(targets).id, "4");
  assert.equal(pickGeminiTarget([{ id: "9", type: "page", url: "https://gemini.google.com/share/abc" }]).id, "9");
  assert.equal(pickGeminiTarget([]), null);
  assert.equal(isGeminiUrl("https://gemini.google.com/app"), true);
  assert.equal(isGeminiUrl("http://gemini.google.com/app"), false);
  assert.equal(isGeminiUrl("https://gemini.google.com.evil.test/app"), false);
});

test("normalizeWindowState and resolveWindowBounds normalise window geometry", () => {
  assert.equal(normalizeWindowState("Minimized"), "minimized");
  assert.equal(normalizeWindowState(" normal "), "normal");
  assert.equal(normalizeWindowState("bogus"), null);
  assert.deepEqual(resolveWindowBounds({ left: 1, top: 2, width: 800, height: 600 }), {
    left: 1,
    top: 2,
    width: 800,
    height: 600,
  });
  assert.deepEqual(resolveWindowBounds(null), { ...DEFAULT_BROWSER_BOUNDS });
  assert.deepEqual(resolveWindowBounds({ left: "x", top: 0, width: 1, height: 1 }), {
    left: 120,
    top: 0,
    width: 400,
    height: 300,
  });
  assert.equal(Object.isFrozen(DEFAULT_BROWSER_BOUNDS), true);
});

test("buildEvaluateParams defaults awaitPromise/returnByValue to true and rejects empty expressions", () => {
  assert.deepEqual(buildEvaluateParams("1 + 1"), {
    expression: "1 + 1",
    awaitPromise: true,
    returnByValue: true,
    userGesture: false,
    includeCommandLineAPI: false,
  });
  assert.equal(buildEvaluateParams("x", { awaitPromise: false }).awaitPromise, false);
  assert.equal(buildEvaluateParams("x", { returnByValue: false }).returnByValue, false);
  assert.equal(buildEvaluateParams("x", { userGesture: true }).userGesture, true);
  assert.throws(() => buildEvaluateParams(""), TypeError);
  assert.throws(() => buildEvaluateParams("   "), TypeError);
  assert.throws(() => buildEvaluateParams(null), TypeError);
});

// ---------------------------------------------------------------------------
// Live DOM quirks (2026-12-22): Google renders our tool ids with spaces and
// leaves an answered banner in the DOM with every button disabled.
// ---------------------------------------------------------------------------

test("detectToolName understands the spaced form Google renders", () => {
  const tools = ["rollback_last", "safe_patch", "batch_read"];
  assert.equal(
    detectToolName("Gemlatch cptlu Let Gemini use rollback last? Choose to let Gemini take action", tools),
    "rollback_last",
  );
  assert.equal(detectToolName("Let Gemini use safe patch on this workspace", tools), "safe_patch");
  assert.equal(detectToolName("nothing to see here", tools), null);
});

test("isCardGone treats a banner whose buttons are all disabled as answered", () => {
  const text = "Gemlatch cptlu Let Gemini use rollback last? Don't allow Allow once Always allow";
  const target = { hash: cardHash(text), buttonText: "Always allow", toolName: "rollback_last" };
  const open = {
    containers: [{ text, buttons: [button("Don't allow"), button("Allow once"), button("Always allow")] }],
  };
  assert.equal(isCardGone(open, target), false, "an unanswered card is still there");
  const answered = {
    containers: [
      {
        text,
        buttons: [
          button("Don't allow", { disabled: true }),
          button("Allow once", { disabled: true }),
          button("Always allow", { disabled: true }),
        ],
      },
    ],
  };
  assert.equal(isCardGone(answered, target), true, "a clicked banner is a dismissal");
});

test("warm-up skips delegate-only tools when the allowlist keeps them off", () => {
  const expected = warmupExpectedTools({ readOnlyPreset: "git_readonly", delegateEnabled: false });
  assert.ok(!expected.includes("report_task_done"));
  assert.ok(!expected.includes("get_pending_task"));
  assert.ok(expected.includes("safe_patch"));
  assert.ok(expected.includes("scoped_exec"));
  const prompt = buildWarmupPrompt({}, { readOnlyPreset: "git_readonly", delegateEnabled: false });
  assert.ok(!prompt.includes("report_task_done"));
  assert.ok(prompt.includes("rollback_last"));
  const full = buildWarmupPrompt({}, { delegateEnabled: true });
  assert.ok(full.includes("report_task_done"));
});

test("a matching card whose allow button is disabled counts as answered", () => {
  const text = "Gemlatch cptlu Let Gemini use safe patch?";
  const scan = {
    containers: [{ text, buttons: [button("Always allow", { disabled: true }), button("Don't allow", { disabled: true })] }],
  };
  assert.equal(isCardGone(scan, { hash: cardHash("different text"), toolName: "safe_patch", buttonText: "Always allow" }), true);
  const live = { containers: [{ text, buttons: [button("Always allow")] }] };
  assert.equal(isCardGone(live, { hash: cardHash("different text"), toolName: "safe_patch", buttonText: "Always allow" }), false);
});

// ---------------------------------------------------------------------------
// Live polling path: a minimal fake CDP endpoint (HTTP discovery + RFC 6455
// WebSocket) exercises startCardApprover without a real browser.
// ---------------------------------------------------------------------------

function wsEncode(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function startFakeCdp(targets) {
  const events = [];
  const byId = new Map(targets.map((t) => [t.id, t]));
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "FakeCDP/1.0", webSocketDebuggerUrl: "ws://127.0.0.1:" + server.address().port + "/devtools/browser/fake" }));
      return;
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(targets.map((t) => ({
        id: t.id,
        type: "page",
        url: t.url || "https://gemini.google.com/app/" + t.id,
        title: t.id,
        webSocketDebuggerUrl: "ws://127.0.0.1:" + server.address().port + "/devtools/page/" + t.id,
        ...(t.lastActiveTime !== undefined ? { lastActiveTime: t.lastActiveTime } : {}),
      }))));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket) => {
    const id = String(req.url || "").split("/").pop();
    const target = byId.get(id);
    if (!target) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const acceptKey = crypto
      .createHash("sha1")
      .update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acceptKey + "\r\n\r\n");
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        const opcode = buffered[0] & 0x0f;
        const masked = (buffered[1] & 0x80) !== 0;
        let length = buffered[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffered.length < 10) return;
          length = Number(buffered.readBigUInt64BE(2));
          offset = 10;
        }
        let mask = null;
        if (masked) {
          if (buffered.length < offset + 4) return;
          mask = buffered.subarray(offset, offset + 4);
          offset += 4;
        }
        if (buffered.length < offset + length) return;
        const payload = Buffer.from(buffered.subarray(offset, offset + length));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        buffered = buffered.subarray(offset + length);
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode === 9) {
          socket.write(wsEncode(0x0a, payload));
          continue;
        }
        if (opcode !== 1) continue;
        let msg;
        try {
          msg = JSON.parse(payload.toString("utf8"));
        } catch {
          continue;
        }
        if (!msg || typeof msg.method !== "string") continue;
        events.push({ targetId: id, method: msg.method, params: msg.params });
        let result = {};
        if (msg.method === "Runtime.evaluate") {
          result = { result: { type: "object", value: target.scan(msg.params) } };
        }
        socket.write(wsEncode(0x01, Buffer.from(JSON.stringify({ id: msg.id, result }), "utf8")));
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        events,
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((done) => setTimeout(done, 20));
  }
  return false;
}

const FAKE_GUARD_PAGE = {
  origin: "https://gemini.google.com",
  path: "/app/fake",
  hasRecaptcha: false,
  hasPassword: false,
  signInVisible: false,
  viewportWidth: 1440,
  viewportHeight: 900,
};

function customToolCard() {
  return {
    page: FAKE_GUARD_PAGE,
    containers: [
      {
        text: "Gemlatch cptlu Let Gemini use custom danger tool?",
        buttons: [
          { text: "Don't allow", ariaLabel: "", disabled: false, rect: { x: 10, y: 10, width: 98, height: 36 } },
          { text: "Allow once", ariaLabel: "", disabled: false, rect: { x: 120, y: 10, width: 98, height: 36 } },
          { text: "Always allow", ariaLabel: "", disabled: false, rect: { x: 230, y: 10, width: 109, height: 36 } },
        ],
      },
    ],
  };
}

test("buildScanExpression executes in a clean page context without Node-side closure constants", () => {
  const sandbox = {
    document: { querySelectorAll: () => [], querySelector: () => null },
    location: { href: "https://gemini.google.com/app/fake", origin: "https://gemini.google.com", pathname: "/app/fake" },
    window: { innerWidth: 1440, innerHeight: 900 },
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }),
  };
  const result = vm.runInNewContext(buildScanExpression(), sandbox, { timeout: 1000 });
  assert.deepEqual(Array.from(result.containers), []);
  assert.deepEqual(Array.from(result.notices), []);
  assert.equal(result.page.origin, "https://gemini.google.com");
  assert.equal(result.page.viewportWidth, 1440);
  const src = buildScanExpression();
  assert.ok(src.includes("const MAX_NOTICES = 20;") && src.includes("const MAX_NOTICE_TEXT = 1000;"), "page expression must declare its own notice limits");
});

test("startCardApprover forwards forbiddenTools and baselineIds into its live scan", async () => {
  const fake = await startFakeCdp([
    { id: "tab-old-1", scan: customToolCard },
    { id: "tab-new-2", scan: customToolCard },
  ]);
  const approver = startCardApprover({
    cdpPort: fake.port,
    mention: "Gemlatch",
    mode: "always",
    knownTools: ["custom_danger_tool"],
    forbiddenTools: ["custom_danger_tool"],
    baselineIds: ["tab-old-1"],
    logDir: "",
    intervalMs: 200,
    maxClicks: 3,
  });
  try {
    const ready = await waitFor(() => fake.events.filter((e) => e.method === "Runtime.evaluate").length >= 2, 5000);
    assert.equal(ready, true, "the fresh tab should keep being polled");
    const order = fake.events.filter((e) => e.method === "Runtime.evaluate").map((e) => e.targetId);
    assert.deepEqual([...new Set(order)], ["tab-new-2"], "a baseline tab must never be scanned, even after the fresh one");
    assert.equal(fake.events.filter((e) => e.method === "Input.dispatchMouseEvent").length, 0, "forbiddenTools must reach the live scan");
    assert.equal(approver.getState().clickCount, 0);
  } finally {
    await approver.stop();
    await fake.close();
  }
});

test("the resolved continue target is exempt from baseline so its own approval card can be approved", async () => {
  let fake;
  const pressed = () => fake.events.some((e) => e.method === "Input.dispatchMouseEvent" && e.targetId === "tab-target");
  fake = await startFakeCdp([
    { id: "tab-target", scan: () => (pressed() ? { page: FAKE_GUARD_PAGE, containers: [] } : customToolCard()) },
    { id: "tab-old-human", scan: customToolCard },
  ]);
  const allBeforeDispatch = ["tab-target", "tab-old-human", "tab-other"];
  const baselineIds = approvalBaselineIds(allBeforeDispatch, "tab-target");
  assert.deepEqual(baselineIds, ["tab-old-human", "tab-other"], "only the destination tab is exempt");
  assert.deepEqual(allBeforeDispatch, ["tab-target", "tab-old-human", "tab-other"], "the snapshot array is not mutated");
  assert.deepEqual(approvalBaselineIds(allBeforeDispatch, ""), allBeforeDispatch);
  assert.deepEqual(approvalBaselineIds(allBeforeDispatch, "tab-not-in-snapshot"), allBeforeDispatch);
  assert.deepEqual(approvalBaselineIds(null, "tab-target"), []);
  const approver = startCardApprover({
    cdpPort: fake.port,
    mention: "Gemlatch",
    mode: "always",
    knownTools: ["custom_danger_tool"],
    baselineIds,
    logDir: "",
    intervalMs: 1000,
    maxClicks: 1,
  });
  try {
    const ready = await waitFor(() => pressed(), 5000);
    assert.equal(ready, true, "the continue destination card must be clicked, not reported unavailable");
    await approver.stop();
    const clicks = approver.summary();
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].toolName, "custom_danger_tool");
    assert.equal(clicks[0].buttonClicked, "Always allow");
    const order = fake.events.filter((e) => e.method === "Runtime.evaluate").map((e) => e.targetId);
    assert.deepEqual([...new Set(order)], ["tab-target"], "other pre-existing tabs must never be scanned");
  } finally {
    await approver.stop();
    await fake.close();
  }
});

test("startCardApprover clicks the same card when the custom tool is not forbidden", async () => {
  let fake;
  const pressed = () => fake.events.some((e) => e.method === "Input.dispatchMouseEvent" && e.targetId === "tab-new-2");
  fake = await startFakeCdp([
    { id: "tab-old-1", scan: () => ({ page: FAKE_GUARD_PAGE, containers: [] }) },
    {
      id: "tab-new-2",
      scan: () => (pressed() ? { page: FAKE_GUARD_PAGE, containers: [] } : customToolCard()),
    },
  ]);
  const approver = startCardApprover({
    cdpPort: fake.port,
    mention: "Gemlatch",
    mode: "always",
    knownTools: ["custom_danger_tool"],
    baselineIds: ["tab-old-1"],
    logDir: "",
    intervalMs: 1000,
    maxClicks: 1,
  });
  try {
    const ready = await waitFor(() => pressed(), 5000);
    assert.equal(ready, true, "the non-forbidden card should be clicked");
    await approver.stop();
    const clicks = approver.summary();
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].toolName, "custom_danger_tool");
    assert.equal(clicks[0].buttonClicked, "Always allow");
    assert.equal(clicks[0].dismissed, true);
    const order = fake.events.filter((e) => e.method === "Runtime.evaluate").map((e) => e.targetId);
    assert.equal(order[0], "tab-new-2", "fresh tabs are tried first");
  } finally {
    await approver.stop();
    await fake.close();
  }
});


test("detectThinkingCutoff recognises official cutoff wording only in notice channels", () => {
  for (const phrase of [
    "思考时间已达上限，请缩小问题范围。",
    "思考时间过长",
    "已停止思考",
    "思考超时",
    "响应已中断",
    "回复已停止",
    "已达到最大长度",
    "Thinking time limit reached",
    "The model stopped thinking",
    "thinking took too long",
    "response was stopped",
    "reached the maximum output",
    "You stopped this response",
  ]) {
    assert.equal(THINKING_CUTOFF_RE.test(phrase), true, phrase + " must match");
  }
  assert.equal(detectThinkingCutoff({ notices: ["思考时间已达上限，请缩小问题范围。"] }), true);
  assert.equal(detectThinkingCutoff({ page: { notices: ["Thinking time limit reached"] } }), true);
  assert.equal(detectThinkingCutoff({ notice: "You stopped this response" }), true);
  assert.equal(detectThinkingCutoff({ notices: ["Something went wrong"] }), false);
  assert.equal(detectThinkingCutoff({ containers: [{ text: "思考时间已达上限" }], notices: [] }), false, "chat or card body prose alone is not a notice");
  assert.equal(detectThinkingCutoff(null), false);
});

test("approval tab scope excludes baseline tabs and stale or unknown historical chats", () => {
  assert.equal(HARD_SCAN_TIMEOUT_MS, 5000);
  const started = 1800000000000;
  assert.equal(isHistoricalGeminiConversationUrl("https://gemini.google.com/app/3d79f93f671689d1"), true);
  assert.equal(isHistoricalGeminiConversationUrl("https://gemini.google.com/u/0/app/abc"), true);
  assert.equal(isHistoricalGeminiConversationUrl("https://gemini.google.com/app"), false);
  assert.equal(isHistoricalGeminiConversationUrl("https://gemini.google.com/app/"), false);
  assert.equal(isHistoricalGeminiConversationUrl("https://gemini.google.com/app/new"), false);
  assert.equal(isHistoricalGeminiConversationUrl("https://evil.example/app/abc"), false);
  assert.equal(targetLastActiveMs({ lastActiveTime: started }), started);
  assert.equal(targetLastActiveMs({ lastActiveTime: Math.floor(started / 1000) }), Math.floor(started / 1000) * 1000);
  assert.equal(targetLastActiveMs({ lastActiveTime: new Date(started).toISOString() }), started);
  assert.equal(targetLastActiveMs({ lastActive: String(started / 1000) }), started);
  assert.equal(targetLastActiveMs({ lastAccessed: started + 5 }), started + 5);
  assert.equal(targetLastActiveMs({}), null);
  assert.equal(targetLastActiveMs({ lastActiveTime: "not a date" }), null);

  const fresh = { id: "new", url: "https://gemini.google.com/app/abc", lastActiveTime: started + 1000 };
  const old = { id: "old", url: "https://gemini.google.com/app/def", lastActiveTime: started - 1 };
  const unknown = { id: "unknown", url: "https://gemini.google.com/app/ghi" };
  const blank = { id: "blank", url: "https://gemini.google.com/app" };
  // Non-empty baseline is authoritative: only IDs absent from it are eligible.
  assert.equal(shouldScanApprovalTab(fresh, { baselineIds: ["old", "unknown", "blank"], startedAt: started }), true);
  assert.equal(shouldScanApprovalTab({ ...fresh, lastActiveTime: started + 999999 }, { baselineIds: ["new"], startedAt: started }), false);
  for (const target of [old, unknown, blank]) {
    assert.equal(shouldScanApprovalTab(target, { baselineIds: [target.id], startedAt: started }), false);
  }
  // Empty baseline: blank landing pages are safe; saved chats need proof of fresh activity.
  assert.equal(shouldScanApprovalTab(blank, { baselineIds: [], startedAt: started }), true);
  assert.equal(shouldScanApprovalTab(fresh, { baselineIds: [], startedAt: started }), true);
  assert.equal(shouldScanApprovalTab(old, { baselineIds: [], startedAt: started }), false);
  assert.equal(shouldScanApprovalTab(unknown, { baselineIds: [], startedAt: started }), false);
  assert.equal(shouldScanApprovalTab({ ...fresh, lastActiveTime: started }, { baselineIds: [], startedAt: started }), true);
});

test("a thinking-cutoff notice returns thinking_cutoff and never clicks", async () => {
  const fake = await startFakeCdp([
    {
      id: "tab-cutoff",
      url: "https://gemini.google.com/app",
      scan: () => ({ page: FAKE_GUARD_PAGE, containers: [], notices: ["思考时间已达上限，请把问题拆小后重试。"] }),
    },
  ]);
  try {
    const result = await scanAndApproveOnce({
      cdpPort: fake.port,
      mention: "Gemlatch",
      mode: "always",
      knownTools: ["custom_danger_tool"],
      baselineIds: [],
      startedAt: Date.now() - 1000,
      logDir: "",
      clickBudget: 1,
    });
    assert.equal(result.clicked, false);
    assert.equal(result.reason, "thinking_cutoff");
    assert.equal(fake.events.filter((e) => e.method === "Input.dispatchMouseEvent").length, 0, "detection must never click");

    const approver = startCardApprover({
      cdpPort: fake.port,
      mention: "Gemlatch",
      mode: "always",
      knownTools: ["custom_danger_tool"],
      baselineIds: [],
      startedAt: Date.now() - 1000,
      logDir: "",
      intervalMs: 200,
      maxClicks: 3,
    });
    try {
      const stopped = await waitFor(() => approver.getState().stopped, 3000);
      assert.equal(stopped, true);
      assert.equal(approver.getState().lastReason, "thinking_cutoff");
      assert.equal(approver.summary().abortedReason, "thinking_cutoff");
      assert.equal(approver.getState().clickCount, 0);
    } finally {
      await approver.stop();
    }
  } finally {
    await fake.close();
  }
});

test("startCardApprover enforces a hard timeout and never stacks scans while one is stuck", async () => {
  const gates = [];
  let calls = 0;
  const scanOnce = () => {
    calls += 1;
    return new Promise((resolve) => gates.push(resolve));
  };
  const approver = startCardApprover({
    cdpPort: 1,
    mention: "Gemlatch",
    mode: "always",
    knownTools: ["custom_danger_tool"],
    baselineIds: ["old"],
    logDir: "",
    intervalMs: 200,
    maxClicks: 3,
    hardTimeoutMs: 80,
    scanOnce,
  });
  try {
    assert.equal(await waitFor(() => calls === 1, 1000), true);
    assert.equal(approver.getState().inFlight, true);
    assert.equal(await waitFor(() => approver.getState().lastReason === "scan_timeout", 1000), true);
    assert.equal(approver.getState().scans, 1);
    assert.equal(approver.getState().inFlight, false);
    assert.equal(approver.getState().scanPending, true, "the timed-out CDP promise is still tracked");
    // Several scheduled ticks pass while the first call is still pending: none may start a second.
    await new Promise((resolve) => setTimeout(resolve, 480));
    assert.equal(calls, 1, "pending-scan gate must prevent concurrent scans");
    // Let the stuck first call settle; after that a later scheduled tick may try again.
    gates[0]({ clicked: false, reason: "no_card" });
    assert.equal(await waitFor(() => calls === 2, 1500), true);
    assert.equal(await waitFor(() => approver.getState().scans >= 2, 1000), true);
    assert.equal(approver.getState().lastReason, "scan_timeout");
    assert.equal(approver.getState().clickCount, 0);
  } finally {
    const done = approver.stop();
    for (const gate of gates) gate({ clicked: false, reason: "no_card" });
    await done;
  }
});

test("without a baseline, older historical tabs are skipped and only the newly active chat is scanned", async () => {
  const started = Date.now();
  let fake;
  const pressed = () => fake.events.some((e) => e.method === "Input.dispatchMouseEvent" && e.targetId === "tab-gem-new");
  fake = await startFakeCdp([
    { id: "tab-human-old", url: "https://gemini.google.com/app/humanold", lastActiveTime: started - 60000, scan: customToolCard },
    { id: "tab-human-unknown", url: "https://gemini.google.com/app/humanunknown", scan: customToolCard },
    {
      id: "tab-gem-new",
      url: "https://gemini.google.com/app/gemnew",
      lastActiveTime: started + 50,
      scan: () => (pressed() ? { page: FAKE_GUARD_PAGE, containers: [] } : customToolCard()),
    },
  ]);
  const approver = startCardApprover({
    cdpPort: fake.port,
    mention: "Gemlatch",
    mode: "always",
    knownTools: ["custom_danger_tool"],
    baselineIds: [],
    startedAt: started,
    logDir: "",
    intervalMs: 200,
    maxClicks: 1,
  });
  try {
    assert.equal(await waitFor(() => pressed(), 5000), true, "the newly active chat should be clicked");
    await approver.stop();
    const evaluated = fake.events.filter((e) => e.method === "Runtime.evaluate").map((e) => e.targetId);
    assert.ok(evaluated.includes("tab-gem-new"));
    assert.equal(evaluated.includes("tab-human-old"), false, "a historical tab last active before the delegate must be skipped");
    assert.equal(evaluated.includes("tab-human-unknown"), false, "unknown last-active is treated conservatively as old");
    assert.equal(fake.events.filter((e) => e.method === "Input.dispatchMouseEvent" && e.targetId !== "tab-gem-new").length, 0);
    const clicks = approver.summary();
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].buttonClicked, "Always allow");
    assert.equal(clicks[0].dismissed, true);
  } finally {
    await approver.stop();
    await fake.close();
  }
});
test("a matched approval card below the fold is scrolled into view, rescanned, then clicked", async () => {
  let scrollResult = null;
  let moved = false;
  let fake;
  const pressed = () => fake.events.some((e) => e.method === "Input.dispatchMouseEvent");
  const cardAt = (y) => ({
    page: FAKE_GUARD_PAGE,
    containers: [
      {
        text: "Gemlatch Let Gemini use get pending task? Don't allow Allow once Always allow",
        buttons: [
          { text: "Don't allow", ariaLabel: "", disabled: true, rect: { x: 10, y: 1100, width: 98, height: 36 } },
          { text: "Always allow", ariaLabel: "", disabled: true, rect: { x: 230, y: 1100, width: 109, height: 36 } },
        ],
      },
      {
        text: "Gemlatch Let Gemini use report task done? Don't allow Allow once Always allow",
        buttons: [
          { text: "Don't allow", ariaLabel: "", disabled: false, mark: "fixture:1", rect: { x: 10, y, width: 98, height: 36 } },
          { text: "Allow once", ariaLabel: "", disabled: false, mark: "fixture:2", rect: { x: 120, y, width: 98, height: 36 } },
          { text: "Always allow", ariaLabel: "", disabled: false, mark: "fixture:3", rect: { x: 230, y, width: 109, height: 36 } },
        ],
      },
    ],
  });
  fake = await startFakeCdp([
    {
      id: "tab-tailscale-new",
      scan: (params) => {
        const expression = String((params && params.expression) || "");
        if (expression.includes("scrollIntoView")) {
          const mark = /const mark = "([^"]+)"/.exec(expression);
          moved = true;
          scrollResult = mark ? mark[1] : null;
          return { mark: scrollResult, x: 230, y: 420, width: 109, height: 36, viewportWidth: 1440, viewportHeight: 900 };
        }
        if (pressed()) return { page: FAKE_GUARD_PAGE, containers: [] };
        return cardAt(moved ? 420 : 1100);
      },
    },
  ]);
  try {
    const result = await scanAndApproveOnce({
      cdpPort: fake.port,
      mention: "Gemlatch",
      mode: "always",
      knownTools: ["get_pending_task", "report_task_done"],
      forbiddenTools: ["shell_exec"],
      baselineIds: ["tab-old-human"],
      logDir: "",
      clickBudget: 1,
    });
    assert.equal(result.clicked, true);
    assert.equal(result.toolName, "report_task_done");
    assert.equal(result.buttonText, "Always allow");
    assert.equal(result.dismissed, true);
    assert.equal(scrollResult, "fixture:3", "only the matched Always allow button is addressed");
    const scrollIndex = fake.events.findIndex((e) => e.method === "Runtime.evaluate" && String(e.params.expression || "").includes("scrollIntoView"));
    const clicks = fake.events.filter((e) => e.method === "Input.dispatchMouseEvent");
    assert.ok(scrollIndex >= 0, "an off-screen matched button must be scrolled into view first");
    assert.deepEqual(clicks.map((e) => [e.params.type, e.params.x, e.params.y]), [
      ["mouseMoved", 285, 438],
      ["mousePressed", 285, 438],
      ["mouseReleased", 285, 438],
    ], "the click must use the viewport coordinates from the rescan after scrolling");
    assert.ok(fake.events.findIndex((e) => e.method === "Input.dispatchMouseEvent") > scrollIndex);
    assert.ok(buildApprovalScrollExpression("fixture:3").includes("scrollIntoView"));
    assert.equal(buildApprovalScrollExpression(""), "");
    assert.equal(buildApprovalScrollExpression("bad\nmark"), "");
  } finally {
    await fake.close();
  }
});

test("a card that remains below the fold is never clicked and scroll attempts are bounded", async () => {
  let fake;
  const offscreen = () => ({
    page: FAKE_GUARD_PAGE,
    containers: [{
      text: "Gemlatch Let Gemini use report task done? Don't allow Allow once Always allow",
      buttons: [
        { text: "Don't allow", ariaLabel: "", disabled: false, mark: "still:1", rect: { x: 10, y: 1200, width: 98, height: 36 } },
        { text: "Always allow", ariaLabel: "", disabled: false, mark: "still:2", rect: { x: 230, y: 1200, width: 109, height: 36 } },
      ],
    }],
  });
  fake = await startFakeCdp([{
    id: "tab-still-offscreen",
    scan: (params) => String((params && params.expression) || "").includes("scrollIntoView")
      ? { mark: "still:2", x: 230, y: 1200, width: 109, height: 36, viewportWidth: 1440, viewportHeight: 900 }
      : offscreen(),
  }]);
  try {
    const result = await scanAndApproveOnce({
      cdpPort: fake.port, mention: "Gemlatch", mode: "always",
      knownTools: ["report_task_done"], forbiddenTools: ["shell_exec"],
      baselineIds: ["another-tab"], logDir: "", clickBudget: 1,
    });
    assert.equal(result.clicked, false);
    assert.equal(result.reason, "no_matching_card");
    assert.equal(fake.events.filter((e) => e.method === "Input.dispatchMouseEvent").length, 0);
    const scrolls = fake.events.filter((e) => e.method === "Runtime.evaluate" && String(e.params.expression || "").includes("scrollIntoView"));
    assert.equal(scrolls.length, MAX_APPROVAL_SCROLL_ATTEMPTS);
  } finally {
    await fake.close();
  }
});

test("a live approver click is synchronized before exit-4 recovery so the delegate finishes automatically", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemlatch-live-approval-"));
  const logFile = path.join(tmp, "calls.ndjson");
  const signalFile = path.join(tmp, "clicked.signal");
  const script = [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'fs.appendFileSync(process.env.GEMLATCH_RACE_LOG, JSON.stringify(args) + String.fromCharCode(10));',
    'function finish(ok) {',
    '  const report = { task_id: ok ? "task_fake_live_resume" : "task_fake_live_initial", status: ok ? "completed" : "needs_human", exit_code: ok ? 0 : 4, exit_reason: ok ? "completed" : "needs_human", summary: ok ? "LIVE-APPROVAL-RACE-OK" : "Gemini Web is showing an Allow/Deny approval card in Chrome.", chat_url: "https://gemini.google.com/app/live-race", target_id: "tab-live-target", ui_mode: "chat", web_model: "Neon" };',
    '  console.log(JSON.stringify(report)); process.exit(ok ? 0 : 4);',
    '}',
    'if (args.includes("--force")) finish(true);',
    'else {',
    '  const started = Date.now();',
    '  const timer = setInterval(() => {',
    '    if (fs.existsSync(process.env.GEMLATCH_RACE_SIGNAL)) { clearInterval(timer); setTimeout(() => finish(false), 150); }',
    '    else if (Date.now() - started > 5000) { clearInterval(timer); finish(false); }',
    '  }, 40);',
    '}',
  ].join("\n");
  fs.writeFileSync(path.join(tmp, "delegate"), script, "utf8");
  const targetUrl = "https://gemini.google.com/app/live-race";
  let fake;
  const card = (clicked) => ({
    page: FAKE_GUARD_PAGE,
    containers: clicked ? [] : [{
      text: "Gemlatch Let Gemini use report task done? Don't allow Allow once Always allow",
      buttons: [
        { text: "Don't allow", ariaLabel: "", disabled: false, rect: { x: 10, y: 20, width: 98, height: 36 } },
        { text: "Always allow", ariaLabel: "", disabled: false, mark: "live:3", rect: { x: 230, y: 20, width: 109, height: 36 } },
      ],
    }],
  });
  fake = await startFakeCdp([
    {
      id: "tab-live-target",
      url: targetUrl,
      scan: () => {
        const clicked = fake.events.some((e) => e.method === "Input.dispatchMouseEvent");
        if (clicked) { try { fs.writeFileSync(signalFile, "clicked", "utf8"); } catch {} }
        return card(clicked);
      },
    },
    { id: "tab-baseline-other", url: "https://gemini.google.com/devmode", scan: () => ({ page: FAKE_GUARD_PAGE, containers: [] }) },
  ]);
  const oldCwd = process.cwd();
  const oldLog = process.env.GEMLATCH_RACE_LOG;
  const oldSignal = process.env.GEMLATCH_RACE_SIGNAL;
  try {
    process.chdir(tmp);
    process.env.GEMLATCH_RACE_LOG = logFile;
    process.env.GEMLATCH_RACE_SIGNAL = signalFile;
    const cfg = {
      gemlatchExe: process.execPath, gatewayPort: 3007, cdpPort: fake.port, mention: "Gemlatch",
      uiMode: "chat", webModel: "Neon", workspace: tmp, enableBrowserAutoLaunch: false,
      autoApproveCards: true, autoApproveMode: "always",
    };
    const out = await dispatchDelegate(cfg, null, { prompt: "hi", conversation: targetUrl, timeoutSec: 5 });
    assert.equal(out.ok, true, JSON.stringify({ exitCode: out.exitCode, reason: out.autoApprovalsReason, stdout: out.stdout, stderr: out.stderr, report: out.report }));
    assert.equal(out.exitCode, 0);
    assert.equal(out.retried, true, "the confirmed live click must trigger a bounded --continue --force resume");
    assert.equal(out.report.summary, "LIVE-APPROVAL-RACE-OK");
    assert.equal(out.autoApprovals.length, 1);
    assert.equal(out.autoApprovals[0].toolName, "report_task_done");
    assert.equal(out.autoApprovals[0].dismissed, true);
    const calls = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].includes("--force"), false);
    assert.equal(calls[1].includes("--continue"), true);
    assert.equal(calls[1].includes("--force"), true);
  } finally {
    process.chdir(oldCwd);
    if (oldLog === undefined) delete process.env.GEMLATCH_RACE_LOG; else process.env.GEMLATCH_RACE_LOG = oldLog;
    if (oldSignal === undefined) delete process.env.GEMLATCH_RACE_SIGNAL; else process.env.GEMLATCH_RACE_SIGNAL = oldSignal;
    await fake.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("openCdpTarget opens a new Gemini tab through PUT and leaves existing tabs untouched", async () => {
  const targets = [{ id: "human-tab", type: "page", url: "https://gemini.google.com/app/human", title: "Human - Google Gemini" }];
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.method + " " + req.url);
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    res.setHeader("content-type", "application/json");
    if (pathname === "/json/list") return res.end(JSON.stringify(targets));
    if (pathname === "/json/new" && req.method === "PUT") {
      const targetUrl = decodeURIComponent(req.url.slice(req.url.indexOf("?") + 1));
      const fresh = { id: "gemini-new", type: "page", url: targetUrl, title: "" };
      targets.push(fresh);
      return res.end(JSON.stringify(fresh));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    const wanted = "https://gemini.google.com/app/target-id";
    const opened = await openCdpTarget(port, wanted);
    assert.equal(opened.id, "gemini-new");
    assert.equal(opened.url, wanted);
    assert.equal(targets[0].url, "https://gemini.google.com/app/human", "an existing human tab must never be navigated or reused");
    assert.equal(calls.filter((c) => c.startsWith("PUT /json/new?")).length, 1);
    assert.equal(calls.some((c) => c.startsWith("GET /json/new?")), false);
    assert.equal(await openCdpTarget(port, ""), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
