import { execFile } from "node:child_process";
import { portOpen } from "./supervisor.mjs";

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

export function resolveDelegateExitCode(err) {
  if (!err) return 0;
  if (typeof err.code === "number") return err.code;
  if (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT") return 5;
  return 1;
}

/** The tool names a default (shell_exec-disabled) gateway exposes; used to identify a card. */
export const DEFAULT_DELEGATE_TOOLS = [
  "workspace_snapshot",
  "code_outline",
  "code_search",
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

  if (opts.mode === "continue") args.push("--continue");
  else args.push("--new-chat");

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
async function startApprover(config) {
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
      logDir: config.logDir,
      intervalMs: 800,
      maxClicks: 12,
    });
    return { approver, mod };
  } catch {
    return null;
  }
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

export async function dispatchDelegate(config, supervisor, opts = {}) {
  const { args, timeoutSec } = buildDelegateArgs(config, opts);

  // Cold start: check CDP port first so we never burn 60s waiting on a closed browser.
  if (opts.mode !== "continue" && supervisor) {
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
  try {
    const cdp = await import("./cdp.mjs");
    const targets = await cdp.listCdpTargets(config.cdpPort);
    baselineTabs = (Array.isArray(targets) ? targets : []).map((target) => target && target.id).filter(Boolean);
  } catch {
    // Without a baseline every tab is scanned; the guards still apply.
  }

  const handle = await startApprover(config);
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
    } catch {}
  };

  let res;
  let policy;
  let retried = false;

  try {
    res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
    policy = classifyExitCode(res.exitCode);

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
        if (reason === "login_required" || reason === "captcha") break;
        if (!sawAnsweredCard || blindResumes >= 2) break;
        blindResumes += 1;
        retried = true;
        const nudged = buildDelegateArgs(config, { ...opts, mode: "continue", force: true });
        res = await runDelegateOnce(config.gemlatchExe, nudged.args, (timeoutSec + 30) * 1000);
        policy = classifyExitCode(res.exitCode);
        continue;
      }
      if (reason === "login_required" || reason === "captcha") break;
      if (click && click.dismissed === true) sawAnsweredCard = true;
      autoRecoveries += 1;
      retried = true;
      const continued = buildDelegateArgs(config, { ...opts, mode: "continue", force: true });
      res = await runDelegateOnce(config.gemlatchExe, continued.args, (timeoutSec + 30) * 1000);
      policy = classifyExitCode(res.exitCode);
    }

    if (res.exitCode === 12 && supervisor && autoRecoveries === 0) {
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
  if (res.exitCode === 4 && supervisor && typeof supervisor.bringBrowserToFront === "function" && config.browserMode !== "headless") {
    try {
      await supervisor.bringBrowserToFront();
    } catch {}
  }

  const out = {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    retried,
    policy,
    report: res.report,
  };
  if (autoRecoveries > 0) out.autoRecoveries = autoRecoveries;
  if (approvals.length > 0) out.autoApprovals = approvals;
  if (approvalsAbortedReason) out.autoApprovalsAbortedReason = approvalsAbortedReason;
  if (lastApprovalReason) out.autoApprovalsReason = lastApprovalReason;
  if (!res.report) out.stdout = res.stdout;
  if (res.stderr) out.stderr = res.stderr;
  return out;
}
