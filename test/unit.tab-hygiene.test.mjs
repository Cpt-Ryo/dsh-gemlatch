import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCloseTargetPath } from "../lib/cdp.mjs";
import { buildBrowserHealth } from "../lib/health-aggregator.mjs";
import {
  classifyGeminiTab,
  countGeminiTabs,
  DEFAULT_MAX_GEMINI_TABS_HEADED,
  DEFAULT_MAX_GEMINI_TABS_HEADLESS,
  EMERGENCY_PRE_SWEEP_THRESHOLD,
  evaluateTabSafetyResult,
  getTabHygieneState,
  hasOtherActiveAsyncJobs,
  inspectTabSafety,
  MAX_CLOSE_PER_SWEEP,
  maxTabsForBrowserMode,
  planTabSweep,
  resetTabHygieneState,
  sweepGeminiTabs,
} from "../lib/tab-hygiene.mjs";

const NOW = Date.parse("2026-12-30T00:00:00.000Z");
const target = (id, url, extra = {}) => ({ id, type: "page", url, webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/" + id, ...extra });

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cfgFor(root, extra = {}) {
  return { cdpPort: 9222, browserMode: "headless", runtimeDir: path.join(root, "runtime"), logDir: path.join(root, "logs"), ...extra };
}

test("classifyGeminiTab separates conversations, landing pages, guard pages and foreign targets", () => {
  assert.equal(classifyGeminiTab(target("a", "https://gemini.google.com/app/abc123")).kind, "conversation");
  assert.equal(classifyGeminiTab(target("a", "https://gemini.google.com/u/0/app/abc123")).canonicalUrl, "https://gemini.google.com/app/abc123");
  assert.equal(classifyGeminiTab(target("b", "https://gemini.google.com/app")).kind, "landing");
  assert.equal(classifyGeminiTab(target("b", "https://gemini.google.com/u/2/app")).kind, "landing");
  assert.equal(classifyGeminiTab(target("c", "https://gemini.google.com/sorry/index?continue=x")).kind, "guard");
  assert.equal(classifyGeminiTab(target("d", "https://accounts.google.com/signin")).kind, "other");
  assert.equal(classifyGeminiTab(target("e", "https://gemini.google.com/app/abc123", { type: "service_worker" })).kind, "other");
  assert.equal(classifyGeminiTab({ type: "page", url: "not a url" }).kind, "other");
  assert.equal(classifyGeminiTab(null).kind, "other");
});

test("maxTabsForBrowserMode keeps the headless browser tighter than a visible one", () => {
  assert.equal(maxTabsForBrowserMode("headless"), DEFAULT_MAX_GEMINI_TABS_HEADLESS);
  assert.equal(maxTabsForBrowserMode("visible"), DEFAULT_MAX_GEMINI_TABS_HEADED);
  assert.equal(maxTabsForBrowserMode(undefined), DEFAULT_MAX_GEMINI_TABS_HEADED);
});

test("countGeminiTabs counts pages and unique Gemini tabs", () => {
  const targets = [
    target("a", "https://gemini.google.com/app/aaa"),
    target("b", "https://gemini.google.com/app/aaa"),
    target("c", "https://gemini.google.com/app"),
    target("d", "https://accounts.google.com/signin"),
    target("e", "https://gemini.google.com/sorry/index"),
    target("f", "https://gemini.google.com/app/bbb", { type: "service_worker" }),
  ];
  assert.deepEqual(countGeminiTabs(targets), { page: 5, gemini: 2 });
});

test("planTabSweep never selects foreign, guard or worker targets", () => {
  const targets = [
    target("keep", "https://gemini.google.com/app/aaa"),
    target("foreign", "https://example.com/app"),
    target("guard", "https://gemini.google.com/sorry/index"),
    target("worker", "https://gemini.google.com/app/ccc", { type: "service_worker" }),
    target("dev", "devtools://devtools/bundled/inspector.html"),
  ];
  const plan = planTabSweep(targets, { maxKeep: 1 });
  assert.equal(plan.openGeminiTabs, 1);
  assert.deepEqual(plan.candidates, []);
});

test("planTabSweep always keeps at least one Gemini tab", () => {
  const plan = planTabSweep([target("only", "https://gemini.google.com/app")], { maxKeep: 1 });
  assert.deepEqual(plan.candidates, []);
  assert.equal(plan.keptCount, 1);
});

test("planTabSweep collapses duplicate conversations and honours protected ids and urls", () => {
  const targets = [
    target("dup", "https://gemini.google.com/app/aaa"),
    target("dup2", "https://gemini.google.com/u/0/app/aaa"),
    target("other", "https://gemini.google.com/app/bbb"),
  ];
  const plain = planTabSweep(targets, { maxKeep: 2 });
  assert.deepEqual(plain.candidates.map((c) => [c.target.id, c.reason]), [["dup2", "duplicate"]]);

  const keptSecond = planTabSweep(targets, { maxKeep: 2, protectedIds: ["dup2"] });
  assert.deepEqual(keptSecond.candidates.map((c) => c.target.id), ["dup"]);

  const byUrl = planTabSweep(targets, { maxKeep: 2, protectedUrls: ["https://gemini.google.com/u/0/app/aaa"] });
  assert.deepEqual(byUrl.candidates.map((c) => c.target.id), ["dup2"]);
});

test("planTabSweep trims excess conversations, respects maxClose and keeps protected tabs", () => {
  const targets = Array.from({ length: 12 }, (_, i) => target("t" + i, "https://gemini.google.com/app/id" + i));
  const plan = planTabSweep(targets, { maxKeep: 2 });
  assert.equal(plan.candidates.length, MAX_CLOSE_PER_SWEEP);
  assert.ok(plan.candidates.every((c) => c.reason === "excess"));
  assert.equal(plan.keptCount, targets.length - MAX_CLOSE_PER_SWEEP);

  const capped = planTabSweep(targets, { maxKeep: 2, maxClose: 2 });
  assert.equal(capped.candidates.length, 2);

  const protectedPlan = planTabSweep(targets, { maxKeep: 2, protectedIds: ["t7", "t8"] });
  assert.equal(protectedPlan.candidates.some((c) => c.target.id === "t7" || c.target.id === "t8"), false);
});

test("planTabSweep reclaims landing tabs once a conversation tab exists", () => {
  const targets = [target("chat", "https://gemini.google.com/app/aaa"), target("landing", "https://gemini.google.com/app")];
  const plan = planTabSweep(targets, { maxKeep: 2 });
  assert.deepEqual(plan.candidates.map((c) => [c.target.id, c.reason]), [["landing", "extra_landing"]]);
});

test("planTabSweep never exceeds the per-sweep close cap", () => {
  assert.equal(EMERGENCY_PRE_SWEEP_THRESHOLD, 10);
  const targets = Array.from({ length: 30 }, (_, i) => target("id" + i, "https://gemini.google.com/app/c" + i));
  const plan = planTabSweep(targets, { maxKeep: 1 });
  assert.equal(plan.candidates.length, MAX_CLOSE_PER_SWEEP);
});

test("evaluateTabSafetyResult fails closed on every busy signal", () => {
  const base = { url: "https://gemini.google.com/app/aaa", generating: false, hasDraft: false, hasPendingCard: false, isFocused: false, readyState: "complete" };
  assert.deepEqual(evaluateTabSafetyResult(base, { browserMode: "headless" }), { safe: true, reason: "ok" });
  assert.equal(evaluateTabSafetyResult({ ...base, generating: true }, {}).reason, "generating");
  assert.equal(evaluateTabSafetyResult({ ...base, hasDraft: true }, {}).reason, "draft");
  assert.equal(evaluateTabSafetyResult({ ...base, hasPendingCard: true }, {}).reason, "pending_card");
  assert.equal(evaluateTabSafetyResult({ ...base, url: "https://accounts.google.com/signin" }, {}).reason, "guard_page");
  assert.equal(evaluateTabSafetyResult({ ...base, readyState: "loading" }, {}).reason, "loading");
  assert.equal(evaluateTabSafetyResult({ ...base, isFocused: true }, { browserMode: "visible" }).reason, "focused");
  assert.equal(evaluateTabSafetyResult({ ...base, isFocused: true }, { browserMode: "headless" }).safe, true);
  for (const raw of [null, undefined, "text", []]) assert.deepEqual(evaluateTabSafetyResult(raw, {}), { safe: false, reason: "probe_failed" });
});

test("inspectTabSafety closes its session and fails closed when the probe throws", async () => {
  const targetInfo = target("a", "https://gemini.google.com/app/aaa");
  const calls = { closed: 0, evals: 0 };
  const session = { close() { calls.closed += 1; } };
  const safe = await inspectTabSafety(targetInfo, {
    connect: async () => session,
    evalFn: async () => ({ url: targetInfo.url, generating: false, hasDraft: false, hasPendingCard: false, isFocused: false, readyState: "complete" }),
  });
  assert.equal(safe.safe, true);
  assert.equal(calls.closed, 1);

  const failing = await inspectTabSafety(targetInfo, {
    connect: async () => { throw new Error("ws refused"); },
  });
  assert.deepEqual(failing, { safe: false, reason: "probe_failed" });

  assert.deepEqual(await inspectTabSafety({ id: "x", type: "page", url: "https://gemini.google.com/app/aaa" }, {}), { safe: false, reason: "probe_failed" });
});

test("inspectTabSafety retries once after a failed probe and stays fail-closed if both attempts fail", async () => {
  const t = target("a", "https://gemini.google.com/app/aaa");
  let attempts = 0;
  const woke = await inspectTabSafety(t, {
    connect: async () => { attempts += 1; if (attempts === 1) throw new Error("renderer frozen"); return { close() {} }; },
    evalFn: async () => ({ url: t.url, generating: false, hasDraft: false, hasPendingCard: false, isFocused: false, readyState: "complete" }),
  });
  assert.equal(woke.safe, true);
  assert.equal(attempts, 2);

  let calls = 0;
  const failed = await inspectTabSafety(t, { connect: async () => { calls += 1; throw new Error("renderer frozen"); } });
  assert.deepEqual(failed, { safe: false, reason: "probe_failed" });
  assert.equal(calls, 2);

  let evals = 0;
  const busy = await inspectTabSafety(t, {
    connect: async () => ({ close() {} }),
    evalFn: async () => { evals += 1; return { url: t.url, generating: true, hasDraft: false, hasPendingCard: false, isFocused: false, readyState: "complete" }; },
  });
  assert.deepEqual(busy, { safe: false, reason: "generating" });
  assert.equal(evals, 1, "a concrete unsafe verdict is final and is not retried");
});

test("hasOtherActiveAsyncJobs ignores self, completed jobs and dead pids", () => {
  const root = tmpDir("gemlatch-tabs-jobs-");
  try {
    const dir = path.join(root, "delegate-jobs");
    fs.mkdirSync(dir, { recursive: true });
    const pidFile = (id, pid) => fs.writeFileSync(path.join(dir, id + ".pid"), String(pid));
    assert.equal(hasOtherActiveAsyncJobs(root, { currentPid: 111, isAlive: () => true }), false);
    pidFile("self", 111);
    assert.equal(hasOtherActiveAsyncJobs(root, { currentPid: 111, isAlive: () => true }), false);
    pidFile("done", 222);
    fs.writeFileSync(path.join(dir, "done.result.json"), "{}");
    assert.equal(hasOtherActiveAsyncJobs(root, { currentPid: 111, isAlive: () => true }), false);
    pidFile("dead", 333);
    assert.equal(hasOtherActiveAsyncJobs(root, { currentPid: 111, isAlive: (pid) => pid === 333 ? false : true }), false);
    pidFile("live", 444);
    assert.equal(hasOtherActiveAsyncJobs(root, { currentPid: 111, isAlive: (pid) => pid === 444 }), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sweepGeminiTabs skips protected exit codes, active async jobs and busy gateways", async () => {
  const root = tmpDir("gemlatch-tabs-skip-");
  try {
    resetTabHygieneState();
    const cfg = cfgFor(root);
    const closed = [];
    const io = {
      listTargets: async () => [],
      closeTarget: async (port, id) => { closed.push(id); return true; },
      probeTab: async () => ({ safe: true, reason: "ok" }),
      checkAsyncBusy: () => false,
      checkGatewayBusy: async () => false,
    };
    const protectedRun = await sweepGeminiTabs(cfg, { ...io, exitCode: 4 });
    assert.equal(protectedRun.ran, false);
    assert.equal(protectedRun.skippedReason, "protected_exit_code");

    const asyncRun = await sweepGeminiTabs(cfg, { ...io, checkAsyncBusy: () => true });
    assert.equal(asyncRun.ran, false);
    assert.equal(asyncRun.skippedReason, "active_async_job");

    const busyRun = await sweepGeminiTabs(cfg, { ...io, trigger: "pre_delegate_emergency", checkGatewayBusy: async () => true });
    assert.equal(busyRun.ran, false);
    assert.equal(busyRun.skippedReason, "active_gateway_task");
    assert.deepEqual(closed, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sweepGeminiTabs closes only safe idle tabs, records state and logs", async () => {
  const root = tmpDir("gemlatch-tabs-run-");
  try {
    resetTabHygieneState();
    const cfg = cfgFor(root);
    const targets = [
      target("chat", "https://gemini.google.com/app/aaa"),
      target("dup", "https://gemini.google.com/u/0/app/aaa"),
      target("extra", "https://gemini.google.com/app/ccc"),
      target("busy", "https://gemini.google.com/app/bbb"),
      target("landing", "https://gemini.google.com/app"),
    ];
    const closed = [];
    const result = await sweepGeminiTabs(cfg, {
      listTargets: async () => targets.filter((tab) => !closed.includes(tab.id)),
      closeTarget: async (port, id) => { closed.push(id); return id !== "busy"; },
      probeTab: async (tab) => tab.id === "busy" ? { safe: false, reason: "generating" } : { safe: true, reason: "ok" },
      checkAsyncBusy: () => false,
      protectedUrls: ["https://gemini.google.com/app/aaa"],
    });
    assert.equal(result.ran, true);
    assert.equal(result.beforeCount, 5);
    assert.deepEqual(closed, ["dup", "landing"]);
    assert.equal(result.closed, 2);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.skippedReasons, ["generating"]);
    assert.equal(result.afterCount, 3);
    const state = getTabHygieneState();
    assert.equal(state.closed, 2);
    assert.equal(state.trigger, "post_delegate");
    const log = fs.readFileSync(path.join(cfg.logDir, "gemlatch-suite.log"), "utf8").trim().split("\n").pop();
    const entry = JSON.parse(log);
    assert.equal(entry.message, "tab-hygiene-sweep");
    assert.equal(entry.closed, 2);
    assert.equal(JSON.stringify(entry).includes("gemini.google.com"), false, "log must stay URL-free");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildBrowserHealth exposes bounded tab metrics and degrades on a runaway population", () => {
  resetTabHygieneState();
  const cfg = { cdpPort: 9222, browserMode: "headless", enableBrowserAutoLaunch: true };
  const probe = { ok: true, value: { browser: "Edg/159" } };
  const tabs = [target("a", "https://gemini.google.com/app/aaa"), target("b", "https://gemini.google.com/app")];
  const ok = buildBrowserHealth(probe, cfg, NOW, tabs);
  assert.equal(ok.status, "ok");
  assert.equal(ok.metrics.openGeminiTabs, 2);
  assert.equal(ok.metrics.openTabs, 2);
  assert.match(ok.summary, /2 个 Gemini 标签/);
  assert.equal(JSON.stringify(ok).includes("gemini.google.com"), false);

  const runaway = Array.from({ length: 15 }, (_, i) => target("r" + i, "https://gemini.google.com/app/r" + i));
  const degraded = buildBrowserHealth(probe, cfg, NOW, runaway);
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.metrics.openGeminiTabs, 15);
  assert.match(degraded.hint, /自动清扫/);
});

test("buildCloseTargetPath encodes ids and rejects empty input", () => {
  assert.equal(buildCloseTargetPath("ABC-123"), "/json/close/ABC-123");
  assert.equal(buildCloseTargetPath("a b/c"), "/json/close/a%20b%2Fc");
  assert.throws(() => buildCloseTargetPath(""), TypeError);
  assert.throws(() => buildCloseTargetPath(null), TypeError);
});
