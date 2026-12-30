import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { exists, readText, resolvePublicOrigin, TAILSCALE_PORTS } from "./config.mjs";
import { inspectTailscale } from "./tailscale.mjs";
import { proxyFetch, redactMcpToken } from "./proxy-fetch.mjs";
import { portOpen, listCloudflaredProcesses } from "./supervisor.mjs";

/** Strip Material Icon ligature text that leaks from Gemini's model dropdown button. */
export function normalizeProbeWebModel(raw) {
  const s = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.replace(/\s+(?:keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|arrow_drop_up)\b.*$/i, "").trim();
}

/** Probe value for a Gemini build whose composer no longer has the legacy Chat/Task switch. */
export const GEMINI_UI_MODE_NOT_EXPOSED = "not-exposed";

/** Turn a successful login/input probe into a verdict without treating unknowns as a match. */
export function evaluateGeminiProbe(probe, config = {}) {
  const loggedIn = Boolean(probe && probe.logged_in === true);
  const inputReady = Boolean(probe && probe.input_ready === true);
  const rawUi = String(probe && probe.ui_mode != null ? probe.ui_mode : "").trim().toLowerCase();
  const observedUi = rawUi && !["unknown", "none", "null"].includes(rawUi) ? rawUi : "unknown";
  const cleanedModel = normalizeProbeWebModel(probe && probe.web_model);
  const webModel = cleanedModel && cleanedModel.toLowerCase() !== "unknown" ? cleanedModel : "unknown";
  const pageLang = probe && typeof probe.page_lang === "string" ? probe.page_lang.trim() : "";
  const pageIsEnglish = !pageLang || /^en(?:[-_]|$)/i.test(pageLang);
  // Gemini's current English composer exposes one unified picker ("Open mode picker,
  // currently Neon"). The upstream probe reads Neon as web_model but still looks for
  // the retired Chat/Task switch, so ui_mode stays null. On an otherwise ready page
  // that is "not exposed", not a broken mode that the user can repair. Any observed
  // mode is still compared with the configured one below.
  const uiNotExposed = observedUi === "unknown" && loggedIn && inputReady && webModel !== "unknown" && pageIsEnglish;
  const uiMode = uiNotExposed ? GEMINI_UI_MODE_NOT_EXPOSED : observedUi;
  const detail = "logged_in=" + loggedIn + ", input_ready=" + inputReady + ", ui_mode=" + uiMode + ", web_model=" + webModel + (pageLang ? ", page_lang=" + pageLang : "");
  if (!loggedIn || !inputReady) {
    return { status: "WARN", detail, hint: "Gemini probe did not confirm both a signed-in session and a ready input area. Open the dedicated browser and verify login and the composer before retrying." };
  }
  const hints = [];
  const configuredUi = String(config.uiMode || "").trim().toLowerCase();
  const configuredModel = normalizeProbeWebModel(config.webModel || "").toLowerCase();
  if (observedUi !== "unknown" && configuredUi && observedUi !== configuredUi) {
    hints.push("Gemini page reports ui_mode='" + observedUi + "' but uiMode is configured to '" + config.uiMode + "'. Switch the dedicated browser to the configured mode or change uiMode in the plugin settings, then rerun the probe.");
  }
  if (webModel !== "unknown" && configuredModel && webModel.toLowerCase() !== configuredModel) {
    hints.push("Gemini page reports web_model='" + webModel + "' but webModel is configured to '" + config.webModel + "'. Select the configured model in the dedicated browser or change webModel in the plugin settings, then rerun the probe.");
  }
  if (observedUi === "unknown" && !uiNotExposed) {
    if (pageLang && !pageIsEnglish) {
      hints.push("Gemini page language is '" + pageLang + "' and ui_mode could not be detected; default delegates with uiMode='" + (config.uiMode || "unknown") + "' may fail with exit 13 (gate_mismatch). Switch the dedicated browser Google interface language to English (US) and refresh.");
    } else {
      hints.push("Gemini ui_mode could not be observed, so the probe cannot confirm that the page matches uiMode='" + (config.uiMode || "unknown") + "'. Check the dedicated browser page after it finishes loading, then rerun the probe.");
    }
  }
  if (webModel === "unknown") {
    hints.push("Gemini web_model could not be observed, so the probe cannot confirm webModel='" + (config.webModel || "unknown") + "'. Check the model selected in the dedicated browser, then rerun the probe.");
  }
  return hints.length ? { status: "WARN", detail, hint: hints.join(" ") } : { status: "PASS", detail, hint: null };
}

function localHttpRequest({ port, method = "GET", path = "/", headers = {}, body = null, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          ok: true,
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => {
      resolve({ ok: false, status: 0, error: String(err && err.message ? err.message : err) });
    });
    if (body !== null) req.write(body);
    req.end();
  });
}

function execCmd(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
      });
    });
  });
}

export async function runDoctor(config, options = {}) {
  const { includePublic = false, includeCdp = true } = options;
  const runExec = typeof options.execCmd === "function" ? options.execCmd : execCmd;
  const checks = [];
  const push = (id, status, detail, hint = null) => checks.push({ id, status, detail, ...(hint ? { hint } : {}) });
  const provider = !config.enableTunnel ? "none" : (config.effectiveTunnelProvider || (config.hostname || config.tunnelId ? "cloudflare" : "tailscale"));

  // 1. Files & binaries. Only the selected provider requires its tunnel executable/config.
  const missing = [];
  if (!exists(config.gemlatchExe)) missing.push(`gemlatchExe(${config.gemlatchExe})`);
  if (!exists(config.allowlistPath)) missing.push(`allowlist(${config.allowlistPath})`);
  if (!exists(config.keyFile)) missing.push(`keyFile(${config.keyFile})`);
  if (provider === "cloudflare") {
    if (!exists(config.cloudflaredExe)) missing.push(`cloudflaredExe(${config.cloudflaredExe})`);
    if (!exists(config.cloudflaredConfig)) missing.push(`cloudflaredConfig(${config.cloudflaredConfig})`);
  }
  if (provider === "tailscale" && !exists(config.tailscaleExe)) missing.push("tailscaleExe(unresolved; official client not found)");
  const key = readText(config.keyFile);
  if (missing.length > 0 || !key) {
    push("1_files", "FAIL", missing.length ? `Missing: ${missing.join(", ")}` : "secret.key is empty", provider === "tailscale" && missing.some((m) => m.startsWith("tailscaleExe")) ? "Install the official Tailscale client and sign in, then choose tailscaleExe in settings if needed." : "Check gemlatchDir, the selected tunnel provider and secret.key.");
  } else {
    push("1_files", "PASS", `All required files present for provider=${provider}; key length=${key.length}, browser=${config.browserExe || "none"}, browserMode=${config.browserMode}`);
  }

  // 2. Gateway /health
  const gwRes = await localHttpRequest({ port: config.gatewayPort, path: "/health" });
  let gwJson = null;
  if (gwRes.ok && gwRes.status === 200) {
    try {
      gwJson = JSON.parse(gwRes.body);
    } catch {}
  }
  if (gwJson && gwJson.status === "ok") {
    const degOk = gwJson.delegate === true;
    push(
      "2_gateway_health",
      degOk ? "PASS" : "FAIL",
      `v${gwJson.version}, tools=${gwJson.tools}, delegate=${gwJson.delegate}, shell_exec=${gwJson.shell_exec}, active_task=${gwJson.active_task_id || "none"}, root=${gwJson.root}`,
      degOk ? null : "Restart gemlatch.exe with --enable-delegate."
    );
  } else {
    push("2_gateway_health", "FAIL", `Unreachable on 127.0.0.1:${config.gatewayPort} (${gwRes.error || gwRes.status})`, "Start gateway via gemlatch_stack action=start.");
  }

  // 3. Proxy listening & stats
  const statsRes = await localHttpRequest({ port: config.proxyPort, path: "/_proxy/stats" });
  let proxyListening = await portOpen(config.proxyPort);
  if (statsRes.ok && statsRes.status === 200) {
    try {
      const st = JSON.parse(statsRes.body);
      push("3_proxy_stats", st.preserveAnnotations ? "PASS" : "FAIL", `Listening on ${config.proxyPort} -> ${st.targetPort}, preserveAnnotations=${st.preserveAnnotations}, requests=${st.requestsTotal}`);
    } catch {
      push("3_proxy_stats", "WARN", `Port ${config.proxyPort} open but /_proxy/stats returned non-JSON (external proxy?)`);
    }
  } else if (proxyListening) {
    push("3_proxy_stats", "WARN", `Port ${config.proxyPort} open (external proxy without /_proxy/stats; may be legacy proxy)`);
  } else {
    push("3_proxy_stats", "FAIL", `Proxy not listening on 127.0.0.1:${config.proxyPort}`, "Start proxy via gemlatch_stack action=start.");
  }

  // 4. Proxy security boundary
  if (proxyListening && key) {
    const h403 = await localHttpRequest({ port: config.proxyPort, path: "/health" });
    const bad404 = await localHttpRequest({ port: config.proxyPort, method: "HEAD", path: "/mcp/invalid_key_probe" });
    const good200 = await localHttpRequest({ port: config.proxyPort, method: "HEAD", path: `/mcp/${key}` });
    const ok = h403.status === 403 && bad404.status === 404 && good200.status === 200;
    push(
      "4_proxy_security",
      ok ? "PASS" : "FAIL",
      `/health=${h403.status} (expect 403), badKey=${bad404.status} (expect 404), goodKeyHEAD=${good200.status} (expect 200)`,
      ok ? null : "Replace legacy mcp-proxy.mjs with annotation-preserving hardened proxy."
    );
  } else {
    push("4_proxy_security", "SKIP", "Proxy not listening or key missing");
  }

  // 5. Proxy tools/list annotation preservation
  if (proxyListening && key && gwJson) {
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "doctor", version: "1.0" } },
    });
    const initRes = await localHttpRequest({
      port: config.proxyPort,
      method: "POST",
      path: `/mcp/${key}`,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: initBody,
    });
    const sessionId = initRes.headers && initRes.headers["mcp-session-id"];
    const listBody = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (sessionId) listHeaders["mcp-session-id"] = sessionId;
    const listRes = await localHttpRequest({
      port: config.proxyPort,
      method: "POST",
      path: `/mcp/${key}`,
      headers: listHeaders,
      body: listBody,
    });
    let toolCount = 0;
    let roCount = 0;
    let hasDefs = false;
    try {
      const parsed = JSON.parse(listRes.body);
      const tools = parsed && parsed.result && Array.isArray(parsed.result.tools) ? parsed.result.tools : [];
      toolCount = tools.length;
      for (const t of tools) {
        if (t.annotations && t.annotations.readOnlyHint === true) roCount += 1;
        if (t.inputSchema && t.inputSchema.$defs) hasDefs = true;
      }
    } catch {}
    const ok = toolCount >= 10 && roCount >= 6 && !hasDefs;
    push(
      "5_proxy_annotations",
      ok ? "PASS" : "FAIL",
      `tools=${toolCount}, readOnlyHint=true count=${roCount} (expect >=6), leftover_$defs=${hasDefs}`,
      ok ? null : "Proxy is stripping annotations or failing schema rewrite. Fix proxy and re-save App in Gemini Developer Mode."
    );
  } else {
    push("5_proxy_annotations", "SKIP", "Requires live gateway + proxy + key");
  }

  // 6. Selected tunnel provider check (read-only)
  let tailscaleInfo = null;
  if (!config.enableTunnel) {
    push("6_tunnel_process", "SKIP", "Tunnel disabled in config");
  } else if (provider === "tailscale") {
    tailscaleInfo = await inspectTailscale(config);
    const ti = tailscaleInfo || {};
    const active = ti.state === "ready" && ti.funnelActive === true;
    const detail = `provider=tailscale, state=${ti.state || "unknown"}, backend=${ti.backendState || "unknown"}, funnelActive=${ti.funnelActive === true}, ownership=${ti.ownership || "down"}, dnsName=${ti.dnsName || "none"}`;
    if (active && ti.ownership === "owned") push("6_tunnel_process", "PASS", detail);
    else if (active) push("6_tunnel_process", "WARN", detail, "A pre-existing Tailscale Serve/Funnel mapping is used. The plugin will not revoke it on stop.");
    else push("6_tunnel_process", "FAIL", detail, ti.state === "missing" ? "Install Tailscale and sign in; the plugin will not install or login for you." : ti.state === "login" ? "Sign in to Tailscale, then restart the managed stack." : ti.state === "funnel_approval" ? "Complete Tailscale Funnel approval in the browser, then restart the managed stack." : ti.state === "elevation_required" ? "Run the Funnel command from an Administrator console (Windows requirement)." : "Check Tailscale status and whether another Serve/Funnel mapping conflicts on the selected port.");
  } else {
    const procs = await listCloudflaredProcesses(config);
    const count = procs.length;
    const label = config.tunnelId ? `${config.tunnelName} (${config.tunnelId})` : config.tunnelName;
    if (count === 1) push("6_tunnel_process", "PASS", `1 cloudflared tunnel process running for '${label}' (pid ${procs[0].pid})`);
    else if (count > 1) push("6_tunnel_process", "WARN", `${count} cloudflared processes for '${label}' (duplicate tunnel risk)`, "Stop extra cloudflared instances.");
    else push("6_tunnel_process", "FAIL", `No cloudflared process running for '${label}'`, "Start tunnel via gemlatch_stack action=start.");
  }

  // 7. Public endpoint probe (optional; selected provider only)
  const publicOrigin = config.enableTunnel ? resolvePublicOrigin(config, { tailscaleDnsName: tailscaleInfo && tailscaleInfo.dnsName }) : "";
  if (!includePublic || !config.enableTunnel || !key || !publicOrigin) {
    push("7_public_probe", "SKIP", "Skipped (includePublic=false, tunnel disabled, provider hostname missing, or key missing)");
  } else {
    const base = publicOrigin;
    try {
      const r1 = await proxyFetch(`${base}/mcp/${key}`, { method: "HEAD", signal: AbortSignal.timeout(10000) });
      const r2 = await proxyFetch(`${base}/health`, { method: "GET", signal: AbortSignal.timeout(10000) });
      const ok = r1.status === 200 && r2.status === 403;
      push("7_public_probe", ok ? "PASS" : "WARN", `Public HEAD /mcp/<key>=${r1.status}, GET /health=${r2.status}`);
    } catch (err) {
      const detail = redactMcpToken(String(err && err.message ? err.message : err)).split(key).join("<key>");
      push("7_public_probe", "FAIL", `Public fetch failed: ${detail.slice(0, 1000)}`);
    }
  }

  // 8. Browser CDP & Gemini tab probe
  if (!includeCdp) {
    push("8_cdp_gemini", "SKIP", "Skipped (includeCdp=false)");
  } else if (!(await portOpen(config.cdpPort))) {
    push("8_cdp_gemini", "FAIL", `CDP port ${config.cdpPort} is not open`, `Launch Edge/Chrome with --remote-debugging-port=${config.cdpPort} --user-data-dir=...`);
  } else if (exists(config.gemlatchExe)) {
    const pr = await runExec(config.gemlatchExe, ["task", "probe-cdp", "--cdp-port", String(config.cdpPort)], 15000);
    let parsed = null;
    try {
      parsed = JSON.parse(pr.stdout);
    } catch {}
    if (parsed && parsed.ok && parsed.probe && parsed.probe.logged_in && parsed.probe.input_ready) {
      const verdict = evaluateGeminiProbe(parsed.probe, config);
      push("8_cdp_gemini", verdict.status, verdict.detail, verdict.hint);
    } else {
      push("8_cdp_gemini", "WARN", `CDP open on ${config.cdpPort}, probe result: ${(pr.stdout || pr.stderr).slice(0, 220)}`);
    }
  } else {
    push("8_cdp_gemini", "PASS", `CDP port ${config.cdpPort} is open (gemlatch.exe unavailable for deep probe)`);
  }

  // 9. Automatic card approval posture + no rogue approver process
  const rogue = await runExec("powershell.exe", [
    "-NoProfile",
    "-Command",
    "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*approve-agent*' }).Count",
  ]);
  const rogueCount = Number(rogue.stdout) || 0;
  const autoOn = config.autoApproveCards === true;
  const auditPath = path.join(config.logDir, "approval-audit.jsonl");
  const posture = autoOn
    ? "autoApproveCards=true (mode=" + config.autoApproveMode + "): only during a gemlatch_delegate run, only Allow/Always allow, never shell_exec; audit=" + auditPath
    : "autoApproveCards=false (default): nothing is clicked automatically; answer one Always allow card per tool";
  if (rogueCount === 0) {
    push("9_no_rogue_approver", "PASS", "No external approve-agent.mjs process. " + posture);
  } else {
    push(
      "9_no_rogue_approver",
      "WARN",
      "Found " + rogueCount + " approve-agent.mjs process(es) outside this plugin. " + posture,
      "Stop approve-agent.mjs: a permanent clicker races with delegate exit 4. Use the built-in opt-in autoApproveCards instead."
    );
  }
  // 10. Config consistency
  const cfgIssues = [];
  if (config.proxyPort === config.gatewayPort) cfgIssues.push("proxyPort equals gatewayPort");
  if (!config.mention) cfgIssues.push("mention is empty");
  if (!config.uiMode) cfgIssues.push("uiMode is empty");
  if (provider === "cloudflare" && !config.hostname) cfgIssues.push("hostname is empty (set it in the plugin settings)");
  if (provider === "tailscale") {
    if (!TAILSCALE_PORTS.includes(Number(config.tailscalePort))) cfgIssues.push("tailscalePort must be one of 443, 8443, 10000");
    if (config.tailscaleHostname && !String(config.tailscaleHostname).endsWith(".ts.net")) cfgIssues.push("tailscaleHostname must be a *.ts.net name");
  }
  if (!config.workspace) cfgIssues.push("workspace is empty");
  push(
    "10_config_consistency",
    cfgIssues.length === 0 ? "PASS" : "FAIL",
    cfgIssues.length === 0
      ? `mention='${config.mention}', uiMode='${config.uiMode}', webModel='${config.webModel}', ports=${config.proxyPort}->${config.gatewayPort}, tunnel=${config.enableTunnel ? provider : "disabled"}`
      : cfgIssues.join("; ")
  );

  // 11. MCP key consistency — a key copied from another machine is the classic first-run 404
  let mismatches = [];
  if (statsRes.ok && statsRes.status === 200) {
    try {
      const st = JSON.parse(statsRes.body);
      if (Array.isArray(st.recentMismatchKeys)) mismatches = st.recentMismatchKeys;
    } catch {}
  }
  if (!proxyListening) {
    push("11_key_consistency", "SKIP", "Proxy not listening, nothing to compare");
  } else if (mismatches.length === 0) {
    push(
      "11_key_consistency",
      "PASS",
      "No foreign MCP key rejected in the last 30 minutes (local key length=" + (key ? key.length : 0) + ")"
    );
  } else {
    const first = mismatches[0];
    push(
      "11_key_consistency",
      "FAIL",
      mismatches.length +
        " foreign MCP key(s) rejected on /mcp/*: prefix=" +
        first.keyPrefix +
        "... len=" +
        first.keyLen +
        " sha256=" +
        String(first.keySha256).slice(0, 12) +
        " last=" +
        first.lastSeen,
      "The Gemini Developer Mode App still uses another machine\u2019s key. Either run gemlatch_setup action=adopt_key with keyPrefix=" +
        first.keyPrefix +
        " (backs up the old key), or re-save the App URL with the endpoint from gemlatch_setup action=status."
    );
  }
  const summary = {
    pass: checks.filter((c) => c.status === "PASS").length,
    warn: checks.filter((c) => c.status === "WARN").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
    skip: checks.filter((c) => c.status === "SKIP").length,
  };
  return { ok: summary.fail === 0, summary, checks };
}
