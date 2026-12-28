import { resolvePublicOrigin } from "./config.mjs";

export function getSetupGuide(config, step = "all") {
  const mention = config.mention || "Gemlatch";
  const tunnelDisabled = config.enableTunnel === false || config.effectiveTunnelProvider === "none";
  const origin = tunnelDisabled ? "" : resolvePublicOrigin(config);
  const endpointTemplate = tunnelDisabled
    ? ""
    : origin
      ? `${origin}/mcp/<key>`
      : config.effectiveTunnelProvider === "tailscale"
        ? `https://<machine>.<tailnet>.ts.net${config.tailscalePort && Number(config.tailscalePort) !== 443 ? ":" + config.tailscalePort : ""}/mcp/<key>`
        : "https://<your-hostname>/mcp/<key>";
  const guides = {
    devmode_sync: {
      title: "Gemini Developer Mode: Sync schema & Save (after proxy fix)",
      why: "Gemini Web caches the MCP tool list (including annotations). After switching to the annotation-preserving proxy, you must re-save or click Sync schema once so Gemini picks up readOnlyHint: true for the 6 read-only tools.",
      manualSteps: [
        "1. Open the CDP browser (Edge/Chrome on port " + config.cdpPort + ") and navigate to https://gemini.google.com/devmode",
        `2. Locate your Custom MCP App '${mention}' and click Edit.`,
        tunnelDisabled
          ? "3. Public HTTPS access is disabled (enableTunnel=false). Never register a loopback URL in Gemini Developer Mode: enable Tailscale Funnel (default) or explicitly select Cloudflare, then get the public endpoint from gemlatch_setup action=guide or status."
          : `3. Verify the MCP URL matches your endpoint ${endpointTemplate}.`,
        "4. Click 'Sync schema' (or 'Save') and confirm the tool count matches /health (18 tools with v0.8.0, 19 when shell_exec is enabled) with no error banner.",
      ],
      cuaRecipe: [
        "DSH Agent CUA workflow (Level 4 background first, never touch passwords or Allow cards):",
        "1. Read DSH Computer Use skill first, then call cua.findApps({ name: 'Edge' }) or 'Chrome'.",
        "2. Get the Gemini Developer Mode window and inspect window.getAccessibilityTree({ details: true }).",
        `3. Locate the '${mention}' app card and its 'Sync schema' or 'Save' button by elementId.`,
        "4. Call invoke(elementId) (Level 4) and re-read getAccessibilityTree() to confirm 'Synced' and that the tool count matches /health (18 tools by default with v0.8.0, 19 when shell_exec is enabled).",
        "5. If the browser requires login or CAPTCHA, stop immediately and hand over to the user.",
      ],
    },
    warmup: {
      title: "One-time manual Always allow warmup (replaces approve-agent.mjs)",
      why: "Google Gemini persists 'Always allow' per (MCP App x Tool) across new chats. Because the fixed domain keeps the same App, clicking 'Always allow' ONCE for safe_patch and report_task_done eliminates future approval cards while staying 100% compliant with GemLatch policy.",
      promptToPasteInGemini: `@${mention} 请帮我做一个一次性权限预热测试：1) 调用 workspace_snapshot 查看工作区；2) 用 safe_patch 在工作区创建临时文件 .gemlatch-warmup.txt，写入 "ok"；3) 完成后直接回复“预热完成”。`,
      steps: [
        "1. Confirm gemlatch_doctor check '5_proxy_annotations' is PASS (readOnlyHint >= 6).",
        "2. Confirm no approve-agent.mjs process is running.",
        "3. Open a new Task/Neon chat in Gemini Web and send the warmup prompt above.",
        "4. workspace_snapshot should execute with 0 popup. When safe_patch pops up, click 'Always allow' ONCE.",
        "5. On your first real delegated task, when report_task_done pops up, click 'Always allow' ONCE.",
        "6. Delete .gemlatch-warmup.txt afterward. Future new-chat delegated tasks will run hands-free.",
      ],
    },
  };

  if (step === "devmode_sync") return guides.devmode_sync;
  if (step === "warmup") return guides.warmup;
  return guides;
}
