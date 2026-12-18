import { execFile } from "node:child_process";
import { portOpen } from "./supervisor.mjs";

const EXIT_CODE_POLICY = {
  0: { status: "completed", retryable: false, action: "done", hint: "Task completed cleanly." },
  1: { status: "local_error", retryable: false, action: "fix_args", hint: "Local argument or preflight error; inspect stderr." },
  2: { status: "failed", retryable: false, action: "inspect_report", hint: "Gemini reported failure or acceptance gate exhausted." },
  3: { status: "needs_input", retryable: false, action: "answer_questions", hint: "Gemini asked clarifying questions; review report and reply with --continue." },
  4: { status: "needs_human", retryable: false, action: "human_approval_then_continue", hint: "Allow/Deny card, login, or CAPTCHA detected. Do NOT auto-click Allow; have the user click Always allow once, then resume with mode='continue' and force=true." },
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

export async function dispatchDelegate(config, supervisor, opts = {}) {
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

  // Cold start: check CDP port first so we never burn 60s waiting on a closed browser.
  // If closed and auto-launch is enabled, bring the browser up before spending a delegate
  // attempt; if already open, wait for Gemini input readiness (bails early if not logged in).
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

  let res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
  let policy = classifyExitCode(res.exitCode);
  let retried = false;

  if (res.exitCode === 12 && supervisor) {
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
  } else if (res.exitCode === 15 && res.report && Number(res.report.retry_after_sec) > 0 && Number(res.report.retry_after_sec) <= 120) {
    await sleep((Number(res.report.retry_after_sec) + 2) * 1000);
    retried = true;
    res = await runDelegateOnce(config.gemlatchExe, args, (timeoutSec + 30) * 1000);
    policy = classifyExitCode(res.exitCode);
  }

  // PTC validates tool results as strict lossless JSON: undefined properties are rejected.
  // Only include optional diagnostics when they actually have a value.
  const out = {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    retried,
    policy,
    report: res.report,
  };
  if (!res.report) out.stdout = res.stdout;
  if (res.stderr) out.stderr = res.stderr;
  return out;
}
