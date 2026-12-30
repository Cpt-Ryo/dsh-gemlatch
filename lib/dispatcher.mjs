import { execFile } from "node:child_process";
import { portOpen } from "./supervisor.mjs";
import { planConversationTarget, readSavedDelegateSession, selectConversationByTitle, ensureConversationTab } from "./conversations.mjs";
import { countGeminiTabs, EMERGENCY_PRE_SWEEP_THRESHOLD, sweepGeminiTabs } from "./tab-hygiene.mjs";

const EXIT_CODE_POLICY = {
  0: { status: "completed", retryable: false, action: "done", hint: "Task completed cleanly." },
  1: { status: "local_error", retryable: false, action: "fix_args", hint: "Local argument or preflight error; inspect stderr." },
  2: { status: "failed", retryable: false, action: "inspect_report", hint: "Gemini reported failure or acceptance gate exhausted." },
  3: { status: "needs_input", retryable: false, action: "answer_questions", hint: "Gemini asked clarifying questions; review report and reply with --continue." },
  4: {
    status: "needs_human",
    retryable: false,
    action: "human_approval_then_continue",
    hint: "Allow/Deny card, login, or CAPTCHA detected. With autoApproveCards=false the user clicks Always allow once, then resume with mode='continue' and force=true.",
  },
  5: { status: "timed_out", retryable: false, action: "check_before_retry", hint: "Timed out. Do NOT blindly re-run (may duplicate edits); inspect workspace and gateway status first." },
  6: { status: "cancelled", retryable: false, action: "stopped", hint: "Task cancelled." },
  7: { status: "completed_unreported", retryable: false, action: "inspect_reply", hint: "Gemini stopped generating without calling report_task_done; check web_reply_excerpt." },
  10: { status: "gateway_unreachable", retryable: true, action: "start_stack", hint: "Gateway unreachable or missing --enable-delegate." },
  11: { status: "workspace_conflict", retryable: true, action: "cancel_or_force", hint: "An active task is occupying the gateway or workspace mismatch; inspect task status or retry with force=true." },
  12: { status: "cdp_unavailable", retryable: true, action: "launch_browser_and_retry", hint: "Browser CDP unavailable or page not ready; launch browser CDP and retry once." },
  13: { status: "gate_mismatch", retryable: false, action: "fix_ui_mode_or_model", hint: "Gemini Web UI mode or model did not match gate (--ui-mode / --web-model)." },
  14: { status: "review_rejected", retryable: false, action: "fix_review_blockers", hint: "Cross-review found blockers." },
  15: { status: "rate_limited", retryable: true, action: "wait_retry_after", hint: "Gemini Web rate limited; wait retry_after_sec (if <=120s) and retry once." },
};

export function classifyExitCode(code) {
  return (
    EXIT_CODE_POLICY[code] || {
      status: "unknown_error",
      retryable: false,
      action: "inspect_stderr",
      hint: `Unexpected exit code ${code}.`,
    }
  );
}

export const MENTION_FAILURE_MAX_CANDIDATES = 10;
export const MENTION_FAILURE_TEXT_LIMIT = 80;
const MENTION_FAILURE_STAGES = new Set(["option_not_clicked", "menu_not_found", "chip_not_confirmed"]);

function sanitizeMentionEvidenceText(value, limit = MENTION_FAILURE_TEXT_LIMIT) {
  let text = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = text.replace(/https?:\/\/[^\s,)\]]+/gi, "[redacted-url]");
  text = text.replace(/mcp\/[^\s,\]]+/gi, "mcp/[redacted]");
  text = text.replace(/[A-Za-z0-9_-]{24,}/g, "[redacted-token]");
  return text.slice(0, limit);
}

/**
 * Upstream gemlatch reports an @-mention candidate mismatch as exit 12 and puts the
 * actual stage/candidates only in report.detail. Extract only that small, redacted
 * diagnostic; never echo an endpoint, key, or arbitrary upstream text to callers.
 */
export function parseMentionSelectionFailure(report) {
  if (!report || typeof report !== "object" || typeof report.detail !== "string") return null;
  const match = /could not confirm selection of @([\s\S]*?) \(stage=([A-Za-z0-9_-]+)(?:, candidates=\[([\s\S]*)\])?\)/i.exec(report.detail);
  if (!match) return null;
  const mention = sanitizeMentionEvidenceText(match[1]);
  if (!mention) return null;
  const rawCandidates = typeof match[3] === "string" ? match[3] : "";
  const candidates = rawCandidates
    .split(/,\s*/)
    .map((item) => sanitizeMentionEvidenceText(item))
    .filter(Boolean)
    .slice(0, MENTION_FAILURE_MAX_CANDIDATES);
  return { mention, stage: match[2].toLowerCase(), candidates };
}

function mentionFailurePolicy(failure) {
  if (!failure || !MENTION_FAILURE_STAGES.has(failure.stage)) return null;
  const visible = failure.candidates.length > 0 ? failure.candidates.join(", ") : "none";
  if (failure.stage === "option_not_clicked") {
    return {
      status: "mention_not_found",
      retryable: false,
      action: "check_gemini_connector",
      hint:
        "Gemini Web could not find an exact @" + failure.mention + " candidate. CDP is working: the @ menu opened (stage=option_not_clicked); visible candidates: " + visible + ". " +
        "Do not blindly change mention to an unverified candidate: a similar name may point to an old or disabled connector. " +
        "Open https://gemini.google.com/devmode to verify the active connector and remove or disable old duplicate connectors. " +
        "Alternatively choose More options -> Use now on the working connector, then pass that chat URL as conversation to continue. No request was sent.",
    };
  }
  return {
    status: "mention_selection_failed",
    retryable: false,
    action: "inspect_gemini_page",
    hint:
      "CDP is reachable, but Gemini Web did not complete @" + failure.mention + " selection (stage=" + failure.stage + "; visible candidates: " + visible + "). " +
      "Check that the intended connector is enabled in https://gemini.google.com/devmode and that the Gemini page finished loading. " +
      "Do not blindly change mention to an unverified candidate. No request was sent.",
  };
}

export function resolveDelegateExitCode(err) {
  if (!err) return 0;
  if (typeof err.code === "number") return err.code;
  if (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT") return 5;
  return 1;
}

/**
 * Core tool names exposed by a default (shell_exec-disabled) gateway; used to identify a
 * card that auto-approval may click. v0.8.0 also exposes batch_* and workspace_switch,
 * which are orchestration tools and are deliberately NOT auto-approved until reviewed.
 */
export const DEFAULT_DELEGATE_TOOLS = [
  "workspace_snapshot",
  "code_outline",
  "code_search",
  "code_context",
  "batch_read",
  "git_diff",
  "safe_patch",
  "scoped_exec",
  "rollback_last",
  "get_pending_task",
  "report_task_done",
];

/** Never auto-approved, even when the user opted in and shell_exec is enabled. */
export const FORBIDDEN_AUTO_TOOLS = ["shell_exec"];

function runDelegateOnce(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const code = resolveDelegateExitCode(err);
      let parsed = null;
      const out = String(stdout || "").trim();
      try {
        parsed = JSON.parse(out);
      } catch {}
      resolve({
        exitCode: code,
        stdout: out.slice(0, 4000),
        stderr: String(stderr || "").trim().slice(0, 2000),
        report: parsed,
      });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function buildDelegateArgs(config, opts = {}) {
  const args = [
    "delegate",
    "--port",
    String(config.gatewayPort),
    "--cdp-port",
    String(config.cdpPort),
    "--mention",
    opts.mention || config.mention,
    "--format",
    "json",
  ];

  if (opts.mode === "continue") {
    args.push("--continue");
    // Attach explicitly to an already-open Gemini tab. Upstream re-saves its
    // target_id, which heals a stale pointer after a browser restart.
    if (typeof opts.tabUrl === "string" && opts.tabUrl) args.push("--tab-url", opts.tabUrl);
  } else args.push("--new-chat");

  if (opts.force) args.push("--force");
  if (opts.taskFile) args.push("--task-file", opts.taskFile);
  else if (opts.prompt) args.push("--prompt", opts.prompt);
  else throw new Error("Either prompt or taskFile is required.");

  if (opts.template) args.push("--template", opts.template);
  if (opts.workspace) args.push("--workspace", opts.workspace);

  const uiMode = opts.uiMode !== undefined ? opts.uiMode : config.uiMode;
  const webModel = opts.webModel !== undefined ? opts.webModel : config.webModel;
  if (uiMode) args.push("--ui-mode", uiMode);
  if (webModel) args.push("--web-model", webModel);

  const timeoutSec = Number(opts.timeoutSec) > 0 ? Number(opts.timeoutSec) : 600;
  args.push("--timeout-sec", String(timeoutSec));
  return { args, timeoutSec };
}

/**
 * Opt-in card approver. Loaded lazily so a failure inside the approver module can
 * never take the whole delegate path down: the run simply behaves as if the option
 * were off.
 */
async function startApprover(config, baselineTabs = [], startedAt = Date.now()) {
  if (!config || config.autoApproveCards !== true) return null;
  try {
    const mod = await import("./card-approver.mjs");
    if (typeof mod.startCardApprover !== "function") return null;
    const approver = mod.startCardApprover({
      cdpPort: config.cdpPort,
      mention: config.mention,
      mode: config.autoApproveMode || "always",
      knownTools: DEFAULT_DELEGATE_TOOLS,
      forbiddenTools: FORBIDDEN_AUTO_TOOLS,
      baselineIds: Array.isArray(baselineTabs) ? baselineTabs : [],
      startedAt,
      logDir: config.logDir,
      intervalMs: 800,
      maxClicks: 12,
    });
    return { approver, mod };
  } catch {
    return null;
  }
}

// Page-guard reasons reported by card-approver.checkPageGuard() plus the legacy
// "login_required" spelling. Any of these means a human must take over: resuming
// automatically would only bounce against the same login / CAPTCHA / blocked path.
export const HUMAN_STOP_REASONS = new Set(["login_page", "login_required", "blocked_path", "captcha"]);

/** Gemini hit its thinking/response-length limit: stop and ask the caller to split the task. */
export const THINKING_CUTOFF_REASON = "thinking_cutoff";
export const THINKING_CUTOFF_HINT =
  "Gemini 提示思考时间已达上限或响应被中断：请把任务拆小后再派单，不要原样重试。";

// A cutoff is not an authentication problem, but automatic recovery must stop for the
// same reason: re-running the identical oversized prompt would only burn time again.
export const AUTO_RECOVERY_STOP_REASONS = new Set([...HUMAN_STOP_REASONS, THINKING_CUTOFF_REASON]);

/** True when an approver reason must stop the automatic resume loop immediately. */
export function shouldStopAutoRecovery(reason) {
  return AUTO_RECOVERY_STOP_REASONS.has(reason);
}

/** True when Gemini refused the run because it thinks the app permissions changed. */
export function blocksOnPermissionPolicy(report) {
  if (!report) return false;
  let text = "";
  try {
    text = JSON.stringify(report);
  } catch {
    text = String(report);
  }
  return /blocked by a permission policy|permission polic(y|ies) change/i.test(text);
}

/**
 * Upstream v0.8.0 refuses --ui-mode on a conversation that has no saved UI-mode
 * metadata (older chats, or a legacy saved pointer): exit 13 with this exact
 * reason. It has not sent the task. That is the only mismatch this compatibility
 * retry handles; a real UI-mode/model mismatch stays fail-closed.
 */
/**
 * Tabs open before dispatch stay off-limits to the approver, with one narrow
 * exception: the exact tab this dispatch resolved as its destination. Continue
 * reuses an already-open tab, so without this exemption its own card is hidden
 * behind the baseline while every other pre-existing tab remains excluded.
 */
export function approvalBaselineIds(baselineTabs, dispatchTargetId) {
  const ids = Array.isArray(baselineTabs) ? baselineTabs.filter((id) => typeof id === "string" && id !== "") : [];
  if (typeof dispatchTargetId !== "string" || dispatchTargetId === "") return ids;
  return ids.filter((id) => id !== dispatchTargetId);
}

export function isLegacyConversationGate(report) {
  if (!report) return false;
  let detail = "";
  try {
    detail = String(report.detail || "");
  } catch {
    detail = "";
  }
  return /saved session ui_mode:\s*(?:None|null)\b/i.test(detail) && /--ui-mode/.test(detail);
}

function conversationFailure(failure) {
  const code = String((failure && failure.code) || "invalid_conversation");
  const cdp = code === "cdp_unavailable";
  const exitCode = cdp ? 12 : 1;
  const base = classifyExitCode(exitCode);
  const policy = cdp
    ? { ...base, reason: code }
    : { ...base, status: "conversation_target_error", action: "specify_conversation", hint: "No request was sent. Choose one of error.candidates or pass a full https://gemini.google.com/app/<id> conversation URL.", reason: code };
  const out = { ok: false, exitCode, retried: false, policy, error: { code, message: String((failure && failure.message) || code) } };
  if (failure && Array.isArray(failure.candidates)) out.error.candidates = failure.candidates;
  return out;
}

// Resolve the destination BEFORE the CLI runs. Auto-continue reads the saved
// chat_url (not target_id) and reuses or opens that exact conversation. An
// explicit conversation is either a strict Gemini chat URL or an exact title of
// one currently open Gemini tab. Zero/ambiguous matches never dispatch.
async function prepareConversationTarget(config, supervisor, opts) {
  const saved = opts.conversation === undefined
    ? readSavedDelegateSession({ cwd: process.cwd(), workspace: config.workspace })
    : null;
  let plan = planConversationTarget({ conversation: opts.conversation, savedSession: saved && saved.session });
  if (!plan.ok) return { ok: false, failure: plan };
  const cdp = await import("./cdp.mjs");
  const launch = async () => {
    if (!supervisor || config.enableBrowserAutoLaunch !== true || typeof supervisor.ensureBrowserCdp !== "function") return false;
    try {
      const launchRes = await supervisor.ensureBrowserCdp();
      if (launchRes !== "launched" && launchRes !== "already-open") return false;
      if (typeof supervisor.waitGeminiReady === "function") {
        try { await supervisor.waitGeminiReady(60000); } catch {}
      }
      return true;
    } catch { return false; }
  };
  let launched = false;
  let version = await cdp.getCdpVersion(config.cdpPort);
  if (!version) { launched = await launch(); }
  if (plan.needsTitleMatch) {
    let targets = await cdp.listCdpTargets(config.cdpPort);
    if (!version && targets.length === 0) {
      version = await cdp.getCdpVersion(config.cdpPort);
      if (!version) return { ok: false, failure: { code: "cdp_unavailable", message: "Browser CDP is unavailable, so the requested conversation title cannot be matched to an open tab." } };
    }
    const picked = selectConversationByTitle(targets, plan.title);
    if (!picked.ok) return { ok: false, failure: picked };
    plan = picked;
  }
  let tab = await ensureConversationTab(plan, { port: config.cdpPort });
  if (!tab.ok && tab.code === "cdp_unavailable" && !launched) {
    launched = await launch();
    if (launched) tab = await ensureConversationTab(plan, { port: config.cdpPort });
  }
  if (!tab.ok) return { ok: false, failure: tab };
  return {
    ok: true,
    opts: { ...opts, mode: "continue", tabUrl: tab.url },
    targetId: typeof tab.id === "string" ? tab.id : "",
    info: { matchedBy: plan.matchedBy, url: tab.url, canonicalUrl: tab.canonicalUrl, title: tab.title || plan.title || "", createdTab: tab.created === true },
  };
}

export async function dispatchDelegate(config, supervisor, opts = {}) {
  if (opts.conversation !== undefined && opts.mode === "new") {
    return conversationFailure({ code: "conflicting_conversation_mode", message: "conversation cannot be combined with mode='new'. Omit mode (or use mode='continue') to target the chosen conversation." });
  }
  let delegateOpts = { ...opts };
  let conversationInfo = null;
  let conversationTargetId = "";
  if (opts.conversation !== undefined || opts.mode === "continue") {
    const prepared = await prepareConversationTarget(config, supervisor, opts);
    if (!prepared.ok) return conversationFailure(prepared.failure);
    delegateOpts = prepared.opts;
    conversationInfo = prepared.info;
    conversationTargetId = prepared.targetId;
  }
  let { args, timeoutSec } = buildDelegateArgs(config, delegateOpts);

  // Cold start: check CDP port first so we never burn 60s waiting on a closed browser.
  if (delegateOpts.mode !== "continue" && supervisor) {
    const cdpReady = await portOpen(config.cdpPort);
    if (!cdpReady) {
      if (config.enableBrowserAutoLaunch && typeof supervisor.ensureBrowserCdp === "function") {
        const launchRes = await supervisor.ensureBrowserCdp();
        if ((launchRes === "launched" || launchRes === "already-open") && typeof supervisor.waitGeminiReady === "function") {
          try {
            await supervisor.waitGeminiReady(60000);
          } catch {}
        }
      }
    } else if (typeof supervisor.waitGeminiReady === "function") {
      try {
        await supervisor.waitGeminiReady(60000);
      } catch {}
    }
  }

  // Gemini opens one new tab per run and old tabs keep their own answered banners,
  // so the card belonging to this run is the one in a tab that did not exist yet.
  let baselineTabs = [];
  let baselineTargets = [];
  try {
    const cdp = await import("./cdp.mjs");
    baselineTargets = await cdp.listCdpTargets(config.cdpPort);
    baselineTabs = (Array.isArray(baselineTargets) ? baselineTargets : []).map((target) => target && target.id).filter(Boolean);
  } catch {
    // Without a baseline every tab is scanned; the guards still apply.
  }
  // Emergency high-water sweep: a long-running session piles up idle tabs faster
  // than the per-run sweep drains them. Reuse the snapshot taken above, protect
  // the tab this run is about to drive, and never let cleanup fail the dispatch.
  if (countGeminiTabs(baselineTargets).gemini >= EMERGENCY_PRE_SWEEP_THRESHOLD) {
    try {
      const swept = await sweepGeminiTabs(config, {
        trigger: "pre_delegate_emergency",
        targets: baselineTargets,
        protectedIds: conversationTargetId ? [conversationTargetId] : [],
      });
      if (swept && swept.closed > 0) {
        const fresh = await (await import("./cdp.mjs")).listCdpTargets(config.cdpPort);
        baselineTabs = (Array.isArray(fresh) ? fresh : []).map((target) => target && target.id).filter(Boolean);
      }
    } catch {}
  }
  // A continue run reuses the resolved tab (which already existed at snapshot time).
  // Exempt only that destination tab; all other pre-existing tabs stay baseline-scoped.
  baselineTabs = approvalBaselineIds(baselineTabs, conversationTargetId);

  // The fallback scope check (when no baseline snapshot could be taken) treats tabs
  // last active before this instant as older chats, never as this dispatch's tab.
  const delegateStartedAt = Date.now();
  const handle = await startApprover(config, baselineTabs, delegateStartedAt);
  const approver = handle ? handle.approver : null;
  let approvalsAbortedReason = "";
  let approvals = [];
  let autoRecoveries = 0;
  let blindResumes = 0;
  let sawAnsweredCard = false;
  let lastApprovalReason = "";
  const collectApprovals = () => {
    if (!approver) return;
    try {
      const list = approver.summary();
      approvals = Array.isArray(list) ? list : [];
      approvalsAbortedReason = list && list.abortedReason ? String(list.abortedReason) : "";
      if (approvalsAbortedReason === THINKING_CUTOFF_REASON) lastApprovalReason = THINKING_CUTOFF_REASON;
    } catch {}
  };

  let res;
  let policy;
  let retried = false;
  let legacyGateFallback = false;

  try {
    res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
    policy = classifyExitCode(res.exitCode);

    // Older conversations may predate Gemlatch's saved UI-mode metadata. The
    // upstream gate refuses to send in that case; retry the SAME resolved tab
    // once without the optional --ui-mode/--web-model gates. Keep --tab-url,
    // keep every conversation safety check, and never fall back for a real
    // model/UI mismatch or when the configured gates are actually satisfiable.
    if (res.exitCode === 13 && !retried && conversationInfo && isLegacyConversationGate(res.report)) {
      legacyGateFallback = true;
      retried = true;
      delegateOpts = { ...delegateOpts, uiMode: "", webModel: "" };
      args = buildDelegateArgs(config, delegateOpts).args;
      res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
      policy = classifyExitCode(res.exitCode);
    }

    // The live approver may click while the initial gemlatch process is still running.
    // Quiesce it before choosing the recovery path: stop() waits for any in-flight scan
    // and click, then summary() is the authoritative record for this run. Without this
    // sync a confirmed click could be visible only in finally(), after the exit-4 loop
    // had already broken and returned needs_human.
    if (res.exitCode === 4 && approver) {
      try { await approver.stop(); } catch {}
      collectApprovals();
      if (approvals.some((entry) => entry && entry.dismissed === true)) sawAnsweredCard = true;
    }

    // Opt-in: the card was clicked but gemlatch had already given up (exit 4 before we
    // saw the card). Resume the same chat instead of failing the delegation.
    while (res.exitCode === 4 && handle && autoRecoveries < 3 && blindResumes < 2) {
      let click = null;
      try {
        click = await handle.mod.scanAndApproveOnce({
          cdpPort: config.cdpPort,
          mention: config.mention,
          mode: config.autoApproveMode || "always",
          knownTools: DEFAULT_DELEGATE_TOOLS,
          forbiddenTools: FORBIDDEN_AUTO_TOOLS,
          logDir: config.logDir,
          clickBudget: 1,
          baselineIds: baselineTabs,
          startedAt: delegateStartedAt,
        });
      } catch {}
      const clicked = Boolean(click && click.clicked);
      const reason = click && click.reason ? String(click.reason) : "";
      if (reason) lastApprovalReason = reason;
      if (!clicked) {
        // gemlatch reports needs_human as soon as a permission banner is on screen,
        // including one that was just answered (its buttons stay, disabled). After a
        // confirmed click the chat only needs a nudge, so resume a bounded number of
        // times before handing the card back to the user.
        if (shouldStopAutoRecovery(reason)) break;
        if (!sawAnsweredCard || blindResumes >= 2) break;
        blindResumes += 1;
        retried = true;
        const nudged = buildDelegateArgs(config, { ...delegateOpts, mode: "continue", force: true });
        res = await runDelegateOnce(config.gemlatchExe, nudged.args, (timeoutSec + 30) * 1000);
        policy = classifyExitCode(res.exitCode);
        continue;
      }
      if (shouldStopAutoRecovery(reason)) break;
      if (click && click.dismissed === true) sawAnsweredCard = true;
      autoRecoveries += 1;
      retried = true;
      const continued = buildDelegateArgs(config, { ...delegateOpts, mode: "continue", force: true });
      res = await runDelegateOnce(config.gemlatchExe, continued.args, (timeoutSec + 30) * 1000);
      policy = classifyExitCode(res.exitCode);
    }

    const mentionFailureAtRetry = res.exitCode === 12 ? parseMentionSelectionFailure(res.report) : null;
    // The @ menu is already visible here, so CDP/page readiness is not the problem.
    // Never relaunch the browser or replay the same request for this stage.
    if (mentionFailureAtRetry && mentionFailureAtRetry.stage === "option_not_clicked") {
      // Refined, non-retryable mention policy is attached to the final result below.
    } else if (res.exitCode === 12 && supervisor && autoRecoveries === 0) {
      const launchRes = await supervisor.ensureBrowserCdp();
      if (launchRes === "launched" || launchRes === "already-open") {
        if (typeof supervisor.waitGeminiReady === "function") {
          try {
            await supervisor.waitGeminiReady(60000);
          } catch {}
        } else {
          await sleep(3000);
        }
        retried = true;
        res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
        policy = classifyExitCode(res.exitCode);
      }
    } else if (res.exitCode === 2 && !retried && blocksOnPermissionPolicy(res.report)) {
      // Google occasionally answers the first chat after a browser restart with a
      // "blocked by a permission policy change" notice even though every grant is
      // still in place; the next chat works. Retry once instead of failing the task.
      retried = true;
      res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
      policy = classifyExitCode(res.exitCode);
    } else if (res.exitCode === 15 && res.report && Number(res.report.retry_after_sec) > 0 && Number(res.report.retry_after_sec) <= 120) {
      await sleep((Number(res.report.retry_after_sec) + 2) * 1000);
      retried = true;
      res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
      policy = classifyExitCode(res.exitCode);
    }
  } finally {
    collectApprovals();
    if (approver) {
      try {
        await approver.stop();
      } catch {}
    }
  }

  // A card we could not (or must not) click leaves a hidden browser window holding it;
  // bring it back on screen so the user can decide, but never for a headless browser.
  if (res.exitCode === 4 && lastApprovalReason !== THINKING_CUTOFF_REASON && supervisor && typeof supervisor.bringBrowserToFront === "function" && config.browserMode !== "headless") {
    try {
      await supervisor.bringBrowserToFront();
    } catch {}
  }

  if (legacyGateFallback && conversationInfo) conversationInfo.legacyGateFallback = true;

  // A candidate mismatch is not a CDP outage. Preserve exitCode 12 for existing
  // callers, but replace the misleading retry policy and expose only sanitized
  // candidate evidence. Unknown stages and true CDP errors keep the old policy.
  let mentionFailure = null;
  if (res.exitCode === 12) {
    const failure = parseMentionSelectionFailure(res.report);
    const refined = mentionFailurePolicy(failure);
    if (refined) {
      mentionFailure = failure;
      policy = refined;
    }
  }

  const uiObservationHint =
    res.exitCode === 13 && res.report && /observed:\s*(?:None|null)\b/i.test(String(res.report.detail || ""))
      ? "Gemini Web UI mode could not be observed (observed: None). Confirm the dedicated browser Google interface is English (US), or use a uiMode the localized interface can verify, then retry."
      : "";
  // Post-dispatch sweep: reclaim idle Gemini tabs this and earlier runs left open.
  // The saved session is re-read so the conversation the user keeps working in
  // stays open; cleanup errors never change the delegation result.
  try {
    const saved = readSavedDelegateSession({ cwd: process.cwd(), workspace: config.workspace });
    const savedUrl = saved && saved.session && typeof saved.session.chat_url === "string" ? saved.session.chat_url : "";
    await sweepGeminiTabs(config, {
      trigger: "post_delegate",
      exitCode: res.exitCode,
      protectedIds: conversationTargetId ? [conversationTargetId] : [],
      protectedUrls: savedUrl ? [savedUrl] : [],
    });
  } catch {}

  const out = {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    retried,
    policy: uiObservationHint ? { ...policy, hint: uiObservationHint } : policy,
    report: res.report,
  };
  if (mentionFailure) out.mentionFailure = mentionFailure;
  if (conversationInfo) out.conversation = conversationInfo;
  if (autoRecoveries > 0) out.autoRecoveries = autoRecoveries;
  if (approvals.length > 0) out.autoApprovals = approvals;
  if (approvalsAbortedReason) out.autoApprovalsAbortedReason = approvalsAbortedReason;
  if (lastApprovalReason) out.autoApprovalsReason = lastApprovalReason;
  const thinkingCutoff =
    lastApprovalReason === THINKING_CUTOFF_REASON || approvalsAbortedReason === THINKING_CUTOFF_REASON;
  if (thinkingCutoff) {
    out.reason = THINKING_CUTOFF_REASON;
    out.hint = THINKING_CUTOFF_HINT;
  }
  if (!res.report) out.stdout = res.stdout;
  if (res.stderr) out.stderr = res.stderr;
  return out;
}
