import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_BROWSER_BOUNDS,
  buildEvaluateParams,
  buildNewTargetPath,
  isGeminiUrl,
  normalizePort,
  normalizeTarget,
  normalizeWindowState,
  parseCdpVersion,
  pickGeminiTarget,
  resolveCdpHttpUrl,
  resolveWindowBounds,
} from "../lib/cdp.mjs";
import {
  appendApprovalAudit,
  buildClickEvents,
  buildClickPoint,
  buildScanExpression,
  cardHash,
  checkPageGuard,
  containerMentions,
  detectToolName,
  isCardGone,
  isPointInViewport,
  matchAllowButton,
  normalizeButtonText,
  pickApprovalButton,
} from "../lib/card-approver.mjs";
import { buildWarmupPrompt, warmupExpectedTools } from "../lib/bootstrap.mjs";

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
