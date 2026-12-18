import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { exists, readText, parseHostnameFromCloudflaredConfig, isValidHostname, MANAGED_CONFIG_MARKER } from "./config.mjs";
import { proxyFetch } from "./proxy-fetch.mjs";

/** Pinned, tested upstream artifacts. v0.6.5 is the release every GemLatch delegate
 *  measurement in this repository was taken with. */
export const PINNED = {
  gemlatchVersion: "v0.6.5",
  gemlatchZipUrl:
    "https://github.com/DicSeek/gemlatch/releases/download/v0.6.5/gemlatch-v0.6.5-windows-x86_64.zip",
  gemlatchSumsUrl:
    "https://github.com/DicSeek/gemlatch/releases/download/v0.6.5/SHA256SUMS.txt",
  // Official SHA-256 of gemlatch-v0.6.5-windows-x86_64.zip, also checked against the
  // release SHA256SUMS.txt. Keeping it here means a tampered sums file cannot pass.
  gemlatchZipSha256: "607bcb476a24f0f75cc3ffe73047e97ba5a1d9c007e55452a9a5366401389efc",
  cloudflaredVersion: "2026.12.0",
  cloudflaredUrl:
    "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-windows-amd64.exe",
  cloudflaredSha256: "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba",
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ALLOWLIST = path.join(HERE, "..", "templates", "allowlist.toml");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sha256File(file) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(file));
  return h.digest("hex");
}

export function cloudflaredHome() {
  return path.join(os.homedir(), ".cloudflared");
}

/** cloudflared resolves ~ from HOME/USERPROFILE; a DSH-spawned child may carry a slim env. */
export function cloudflaredEnv() {
  const home = os.homedir();
  return {
    ...process.env,
    USERPROFILE: process.env.USERPROFILE || home,
    HOME: process.env.HOME || home,
  };
}

export function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        windowsHide: true,
        timeout: opts.timeoutMs || 30000,
        maxBuffer: 4 * 1024 * 1024,
        env: opts.env || process.env,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
        });
      }
    );
  });
}

export async function downloadFile(url, dest, expectedSha256, log = () => {}) {
  const res = await proxyFetch(url, {
    redirect: "follow",
    headers: { "user-agent": "dsh-gemlatch" },
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok || !res.body) throw new Error("download " + url + " -> HTTP " + res.status);
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + ".download-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  let got = "";
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    got = sha256File(tmp).toLowerCase();
    if (expectedSha256 && got !== expectedSha256.toLowerCase()) {
      throw new Error("checksum mismatch for " + url + ": got " + got);
    }
    fs.renameSync(tmp, dest);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {}
  }
  log("downloaded " + path.basename(dest) + " (" + (fs.statSync(dest).size / 1048576).toFixed(1) + " MB, sha256 verified)");
  return got;
}

function findFileNamed(dir, name, depth = 4) {
  if (depth < 0) return "";
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return p;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = findFileNamed(path.join(dir, e.name), name, depth - 1);
    if (hit) return hit;
  }
  return "";
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

async function downloadGemlatchExe(config, log) {
  const sumsRes = await proxyFetch(PINNED.gemlatchSumsUrl, {
    headers: { "user-agent": "dsh-gemlatch" },
    signal: AbortSignal.timeout(60000),
  });
  if (!sumsRes.ok) throw new Error("SHA256SUMS.txt -> HTTP " + sumsRes.status);
  const sums = await sumsRes.text();
  const line = sums
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.toLowerCase().endsWith("gemlatch-v0.6.5-windows-x86_64.zip"));
  if (!line) throw new Error("SHA256SUMS.txt has no Windows asset line");
  const expected = line.split(/\s+/)[0];
  if (expected.toLowerCase() !== PINNED.gemlatchZipSha256.toLowerCase()) {
    throw new Error("release SHA256SUMS.txt does not match the pinned gemlatch zip checksum");
  }
  const dlDir = path.join(config.gemlatchDir, ".downloads");
  fs.mkdirSync(dlDir, { recursive: true });
  const zipPath = path.join(dlDir, "gemlatch-" + PINNED.gemlatchVersion + "-windows-x86_64.zip");
  await downloadFile(PINNED.gemlatchZipUrl, zipPath, expected, log);
  const unzipDir = path.join(dlDir, "unzip-" + process.pid + "-" + Date.now());
  try {
    fs.mkdirSync(unzipDir, { recursive: true });
    const expand = await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "Expand-Archive -LiteralPath " + psQuote(zipPath) + " -DestinationPath " + psQuote(unzipDir) + " -Force",
      ],
      { timeoutMs: 120000 }
    );
    if (!expand.ok) throw new Error("Expand-Archive failed: " + (expand.stderr || expand.stdout).slice(0, 400));
    const found = findFileNamed(unzipDir, "gemlatch.exe");
    if (!found) throw new Error("gemlatch.exe not found inside the release archive");
    fs.mkdirSync(path.dirname(config.gemlatchExe), { recursive: true });
    fs.copyFileSync(found, config.gemlatchExe);
    log("installed gemlatch.exe -> " + config.gemlatchExe);
  } finally {
    try { fs.rmSync(unzipDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Make everything that can be made locally. Idempotent; never downloads twice.
 * @returns {{actions: string[], errors: string[]}}
 */
async function ensureLocalAssetsUnlocked(config, log = () => {}) {
  const actions = [];
  const errors = [];
  try {
    fs.mkdirSync(config.gemlatchDir, { recursive: true });
  } catch (err) {
    errors.push("cannot create " + config.gemlatchDir + ": " + err);
    return { actions, errors };
  }

  if (!exists(config.gemlatchExe)) {
    try {
      await downloadGemlatchExe(config, log);
      actions.push("downloaded gemlatch.exe " + PINNED.gemlatchVersion + " (sha256 verified)");
    } catch (err) {
      errors.push("gemlatch.exe: " + (err && err.message ? err.message : err));
    }
  }
  if (config.enableTunnel && !exists(config.cloudflaredExe)) {
    try {
      await downloadFile(PINNED.cloudflaredUrl, config.cloudflaredExe, PINNED.cloudflaredSha256, log);
      actions.push("downloaded cloudflared.exe " + PINNED.cloudflaredVersion + " (sha256 verified)");
    } catch (err) {
      errors.push("cloudflared.exe: " + (err && err.message ? err.message : err));
    }
  }
  if (!exists(config.allowlistPath)) {
    try {
      fs.mkdirSync(path.dirname(config.allowlistPath), { recursive: true });
      fs.copyFileSync(TEMPLATE_ALLOWLIST, config.allowlistPath);
      actions.push("created allowlist.toml (safe defaults, shell_exec off)");
    } catch (err) {
      errors.push("allowlist.toml: " + (err && err.message ? err.message : err));
    }
  }
  if (!readText(config.keyFile)) {
    try {
      fs.mkdirSync(path.dirname(config.keyFile), { recursive: true });
      fs.writeFileSync(config.keyFile, crypto.randomBytes(32).toString("base64url") + "\n", { mode: 0o600 });
      actions.push("generated secret.key (43-char URL-safe key)");
    } catch (err) {
      errors.push("secret.key: " + (err && err.message ? err.message : err));
    }
  }
  for (const dir of [config.logDir, config.runtimeDir]) {
    if (exists(dir)) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      errors.push("cannot create " + dir + ": " + err);
    }
  }
  return { actions, errors };
}

// The plugin activates ensureLocalAssets() immediately, while a user or an agent may
// also call gemlatch_setup action=auto during that first huge download. Share one run
// per target path set so two callers never write the same archive or unzip folder.
const localAssetRuns = new Map();
export function ensureLocalAssets(config, log = () => {}) {
  const key = JSON.stringify([config.gemlatchDir, config.gemlatchExe, config.cloudflaredExe, config.allowlistPath, config.keyFile]);
  let running = localAssetRuns.get(key);
  if (!running) {
    running = ensureLocalAssetsUnlocked(config, log).finally(() => localAssetRuns.delete(key));
    localAssetRuns.set(key, running);
  }
  return running;
}

export function missingLocalAssets(config) {
  const out = [];
  if (!exists(config.gemlatchExe)) out.push("gemlatch.exe");
  if (!exists(config.allowlistPath)) out.push("allowlist.toml");
  if (!readText(config.keyFile)) out.push("secret.key");
  if (config.enableTunnel && !exists(config.cloudflaredExe)) out.push("cloudflared.exe");
  return out;
}

export function cloudflareAuthorized() {
  return exists(path.join(cloudflaredHome(), "cert.pem"));
}

/** cloudflared tunnel list --output json; tolerates warning lines before the JSON array. */
export async function listTunnels(config) {
  const r = await run(config.cloudflaredExe, ["tunnel", "list", "--output", "json"], {
    env: cloudflaredEnv(),
    timeoutMs: 30000,
  });
  if (!r.ok) throw new Error("cloudflared tunnel list failed: " + (r.stderr || r.stdout).slice(0, 500));
  const txt = r.stdout;
  const start = txt.indexOf("[");
  const end = txt.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("unexpected cloudflared tunnel list output: " + txt.slice(0, 200));
  try {
    return JSON.parse(txt.slice(start, end + 1));
  } catch (err) {
    throw new Error("cannot parse cloudflared tunnel list: " + String(err));
  }
}

const pendingLogins = new Map();

function rememberLoginUrl(state, chunk) {
  if (state.url) return;
  const m = /https?:\/\/[^\s"'<>]+/.exec(String(chunk));
  if (m) state.url = m[0].replace(/[),.;]+$/, "");
}

/**
 * Start cloudflared tunnel login: it opens the default browser, the human picks a zone,
 * and cloudflared writes ~/.cloudflared/cert.pem after the authorization.
 * We capture its output because some cloudflared/headless sessions print the URL but
 * cannot open a browser. The generator keeps waiting for the human.
 */
export async function cloudflareLogin(config, waitMs = 15000) {
  if (cloudflareAuthorized()) return { authorized: true, already: true };
  if (!exists(config.cloudflaredExe)) return { authorized: false, error: "cloudflared.exe is missing - run gemlatch_setup action=auto first." };
  let state = pendingLogins.get(config.cloudflaredExe);
  if (!state || state.exited || (state.child && state.child.exitCode !== null)) {
    const child = spawn(config.cloudflaredExe, ["tunnel", "login"], {
      env: cloudflaredEnv(),
      windowsHide: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });
    state = { child, url: "", exited: false, exitCode: null, output: "" };
    const absorb = (chunk) => {
      rememberLoginUrl(state, chunk);
      state.output = (state.output + String(chunk)).slice(-2000);
    };
    child.stdout?.on("data", absorb);
    child.stderr?.on("data", absorb);
    child.on("error", (err) => {
      state.exited = true;
      state.spawnError = String(err && err.message ? err.message : err);
    });
    child.on("exit", (code, signal) => {
      state.exited = true;
      state.exitCode = code;
      if (signal) state.signal = signal;
      if (pendingLogins.get(config.cloudflaredExe) === state) pendingLogins.delete(config.cloudflaredExe);
    });
    pendingLogins.set(config.cloudflaredExe, state);
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (cloudflareAuthorized()) return { authorized: true, ...(state.url ? { url: state.url } : {}) };
    if (state.exited) {
      const detail = state.spawnError || state.output.replace(/\s+/g, " ").trim().slice(0, 500) || "no output";
      const urlHint = state.url ? " Open this Cloudflare authorization URL in a browser, pick the zone and click Authorize: " + state.url : "";
      return {
        authorized: false,
        started: true,
        exited: true,
        exitCode: state.exitCode,
        error: "cloudflare-login-exited",
        detail: detail.slice(0, 500),
        hint: "cloudflared tunnel login exited before authorization completed." + urlHint + " Details: " + detail.slice(0, 300) + " Run gemlatch_setup action=cloudflare_login again; if it keeps failing, check network/proxy access to Cloudflare.",
      };
    }
    await sleep(500);
  }
  return {
    authorized: false,
    started: true,
    ...(state.url ? { url: state.url } : {}),
    hint: state.url
      ? "Open this Cloudflare authorization URL in a browser, pick the zone, click Authorize, then call gemlatch_setup action=status (or action=auto) again: " + state.url
      : "Your browser should be showing the Cloudflare authorization page. Pick the zone, click Authorize, then call gemlatch_setup action=status (or action=auto) again.",
  };
}

// When the plugin unloads/reconfigures, stop a still-waiting tunnel login child. The
// browser authorization itself is harmless, but leaving the generator attached to a
// dead module is untidy and can confuse the next login attempt.
export function cancelCloudflareLogin() {
  for (const [key, state] of pendingLogins) {
    try {
      if (state && state.child && state.child.exitCode === null) state.child.kill();
    } catch {}
    pendingLogins.delete(key);
  }
}

function yamlQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

export function buildCloudflaredConfig(config, tunnelId) {
  const cred = path.join(cloudflaredHome(), tunnelId + ".json");
  return (
    "# " + MANAGED_CONFIG_MARKER + " - generated on first run; edit settings instead of this file\n" +
    "# dsh-gemlatch-tunnel-name: " + config.tunnelName + "\n" +
    "tunnel: " + tunnelId + "\n" +
    "credentials-file: " + yamlQuote(cred) + "\n" +
    "no-autoupdate: true\n" +
    "\n" +
    "ingress:\n" +
    "  - hostname: " + yamlQuote(config.hostname) + "\n" +
    "    service: http://127.0.0.1:" + config.proxyPort + "\n" +
    "    originRequest:\n" +
    "      connectTimeout: 10s\n" +
    "      noTLSVerify: true\n" +
    "  - service: http_status:404\n"
  );
}

/**
 * One-time Cloudflare provisioning: reuse or create the named tunnel, point the
 * hostname at it, write the tunnel config. Requires cloudflared tunnel login first.
 */
const provisionRuns = new Map();
let provisionTail = Promise.resolve();

export function provisionCloudflare(config) {
  const key = JSON.stringify([config.cloudflaredExe, config.cloudflaredConfig, config.hostname, config.proxyPort, config.tunnelName, config.tunnelId]);
  const running = provisionRuns.get(key);
  if (running) return running;
  const queued = provisionTail.then(() => provisionCloudflareUnlocked(config), () => provisionCloudflareUnlocked(config));
  const wrapped = queued.finally(() => {
    if (provisionRuns.get(key) === wrapped) provisionRuns.delete(key);
  });
  provisionRuns.set(key, wrapped);
  provisionTail = wrapped.then(() => undefined, () => undefined);
  return wrapped;
}

export function cloudflaredRouteDnsArgs(config) {
  return ["tunnel", "route", "dns", "--overwrite-dns", config.tunnelName, config.hostname];
}

async function provisionCloudflareUnlocked(config) {
  if (!cloudflareAuthorized()) {
    return { ok: false, error: "cloudflare-not-authorized", hint: "Call gemlatch_setup action=cloudflare_login and finish the browser authorization." };
  }
  if (!isValidHostname(config.hostname)) {
    return { ok: false, error: "hostname-invalid", hint: "Fill a bare DNS hostname such as gemini.example.com in Plugins -> dsh-gemlatch -> Configure, then run this again." };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(config.tunnelName)) {
    return { ok: false, error: "tunnel-name-invalid", hint: "tunnelName must be 1-64 letters, digits, hyphens or underscores. Change it in Plugins -> dsh-gemlatch -> Configure." };
  }
  if (exists(config.cloudflaredConfig) && !readText(config.cloudflaredConfig).includes(MANAGED_CONFIG_MARKER)) {
    return {
      ok: false,
      error: "cloudflared-config-unmanaged",
      detail: "The configured cloudflaredConfig file already exists and was not generated by dsh-gemlatch: " + config.cloudflaredConfig,
      hint: "To protect existing tunnels the plugin will not overwrite that file or change its DNS. Leave cloudflaredConfig empty to use the plugin-exclusive file in gemlatchDir, or choose a new tunnelName and hostname.",
    };
  }
  if (!exists(config.cloudflaredExe)) return { ok: false, error: "cloudflared-exe-missing" };

  let tunnels = [];
  try {
    tunnels = await listTunnels(config);
  } catch (err) {
    return {
      ok: false,
      error: "tunnel-list-failed",
      detail: String(err && err.message ? err.message : err),
      hint: "cloudflared could not list tunnels. Check network/proxy access to api.cloudflare.com and that the Cloudflare cert.pem is still valid; re-run gemlatch_setup action=cloudflare_login to authorize again if needed.",
    };
  }
  let tunnel = tunnels.find((t) => t && t.name === config.tunnelName);
  let created = false;
  if (!tunnel) {
    const r = await run(config.cloudflaredExe, ["tunnel", "create", config.tunnelName], {
      env: cloudflaredEnv(),
      timeoutMs: 60000,
    });
    const out = (r.stdout || "") + "\n" + (r.stderr || "");
    const m = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(out);
    if (!r.ok && !m) {
      return { ok: false, error: "tunnel-create-failed", detail: out.slice(0, 500) };
    }
    created = true;
    try {
      tunnels = await listTunnels(config);
    } catch {}
    tunnel = tunnels.find((t) => t && t.name === config.tunnelName) || (m ? { id: m[0], name: config.tunnelName } : null);
  }
  if (!tunnel || !tunnel.id) {
    return { ok: false, error: "tunnel-not-found", detail: "cloudflared did not report a tunnel named " + config.tunnelName };
  }

  const credentialFile = path.join(cloudflaredHome(), tunnel.id + ".json");
  if (!exists(credentialFile)) {
    return {
      ok: false,
      error: "tunnel-credentials-missing",
      tunnelId: tunnel.id,
      detail: "Cloudflare 账号里已有名为 " + config.tunnelName + " 的隧道（" + tunnel.id + "），但这台电脑没有它的凭据文件 " + credentialFile + "。通常是另一台电脑创建了同名隧道。",
      hint: "请在设置里把 tunnelName 改成一个新名字（例如 gemlatch-pc2），并把 hostname 改成一个未占用的子域名（例如 gemlatch2.example.com），然后重新运行 gemlatch_setup action=auto。不要把同一 hostname 的两台机器的隧道混用。"
    };
  }

  const route = await run(config.cloudflaredExe, cloudflaredRouteDnsArgs(config), {
    env: cloudflaredEnv(),
    timeoutMs: 60000,
  });
  const routeText = (route.stdout || "") + "\n" + (route.stderr || "");
  const routeOk = route.ok || /already exists|already configured|record already exists/i.test(routeText);
  if (!routeOk) {
    return {
      ok: false,
      error: "route-dns-failed",
      detail: routeText.slice(0, 500),
      hint: "DNS route failed. Check that hostname '" + config.hostname + "' belongs to the Cloudflare zone you authorized (re-run gemlatch_setup action=cloudflare_login and pick that zone). If cert.pem was issued for another zone, remove it and authorize again. Also check network/proxy access to Cloudflare.",
    };
  }

  const wanted = buildCloudflaredConfig(config, tunnel.id);
  try {
    if (exists(config.cloudflaredConfig) && !readText(config.cloudflaredConfig).includes(MANAGED_CONFIG_MARKER)) {
      return {
        ok: false,
        error: "cloudflared-config-unmanaged",
        detail: "Refused to overwrite unmanaged cloudflaredConfig: " + config.cloudflaredConfig,
      };
    }
    fs.mkdirSync(path.dirname(config.cloudflaredConfig), { recursive: true });
    fs.writeFileSync(config.cloudflaredConfig, wanted);
  } catch (err) {
    return { ok: false, error: "config-write-failed", detail: String(err && err.message ? err.message : err) };
  }

  return {
    ok: true,
    tunnelId: tunnel.id,
    tunnelName: config.tunnelName,
    hostname: config.hostname,
    createdTunnel: created,
    configPath: config.cloudflaredConfig,
    note: "Cloudflare provisioning done. Restart the stack so cloudflared picks up the new config.",
  };
}

/** gemlatch.exe task probe-cdp wrapper. */
export async function probeCdp(config) {
  if (!exists(config.gemlatchExe)) return { ok: false, error: "gemlatch-exe-missing" };
  const r = await run(config.gemlatchExe, ["task", "probe-cdp", "--cdp-port", String(config.cdpPort)], { timeoutMs: 15000 });
  try {
    const j = JSON.parse(r.stdout);
    if (j && j.ok) return j.probe || j;
  } catch {}
  return { ok: false, error: (r.stdout || r.stderr || "probe failed").slice(0, 200) };
}

export function cloudflaredConfigMatches(config) {
  if (!exists(config.cloudflaredConfig)) return false;
  const raw = readText(config.cloudflaredConfig);
  if (!raw) return false;
  if (!raw.includes(MANAGED_CONFIG_MARKER)) return false;
  const host = parseHostnameFromCloudflaredConfig(config.cloudflaredConfig);
  const m = /^\s*service:\s*(\S+)\s*$/m.exec(raw);
  const nameMarker = /^#\s*dsh-gemlatch-tunnel-name:\s*(\S+)\s*$/m.exec(raw);
  const idLine = /^\s*tunnel:\s*([^\s#]+)/m.exec(raw);
  const id = idLine ? idLine[1].replace(/^['"]|['"]$/g, "") : "";
  return host === config.hostname &&
    Boolean(m) && m[1] === "http://127.0.0.1:" + config.proxyPort &&
    Boolean(nameMarker) && nameMarker[1] === config.tunnelName &&
    (!config.tunnelId || id === config.tunnelId);
}

/**
 * Where is first-run setup right now?
 * Never throws: every probe failure degrades into an explanatory field.
 */
export async function inspectSetup(config) {
  const missing = missingLocalAssets(config);
  const authorized = cloudflareAuthorized();
  const cfConfig = exists(config.cloudflaredConfig);
  const cfConfigManaged = !cfConfig || readText(config.cloudflaredConfig).includes(MANAGED_CONFIG_MARKER);
  const hasHostname = isValidHostname(config.hostname);
  const workspaceExplicit = Boolean(config.workspaceExplicit);
  const workspaceExists = exists(config.workspace);
  const cfConfigMatches = cloudflaredConfigMatches(config);
  const tunnelId = config.tunnelId || "";
  let stage = "ready";
  if (missing.length) stage = "assets";
  else if (!workspaceExplicit || !workspaceExists) stage = "set_workspace";
  else if (config.enableTunnel && !authorized) stage = "cloudflare_login";
  else if (config.enableTunnel && !hasHostname) stage = "set_hostname";
  else if (config.enableTunnel && (!cfConfig || !cfConfigMatches || !tunnelId)) stage = "cloudflare_provision";

  const out = {
    stage,
    missing,
    cloudflareAuthorized: authorized,
    cloudflaredConfig: config.cloudflaredConfig,
    cloudflaredConfigExists: cfConfig,
    cloudflaredConfigManaged: cfConfigManaged,
    cloudflaredConfigMatches: cfConfigMatches,
    hostname: config.hostname || "",
    hostnameValid: hasHostname,
    tunnelName: config.tunnelName,
    tunnelId: tunnelId || "",
    gemlatchDir: config.gemlatchDir,
    workspace: config.workspace,
    workspaceExplicit,
    workspaceExists,
    mention: config.mention,
    ports: { proxy: config.proxyPort, gateway: config.gatewayPort, cdp: config.cdpPort },
    endpoint: "",
  };
  const key = readText(config.keyFile);
  if (key && config.enableTunnel && hasHostname) out.endpoint = "https://" + config.hostname + "/mcp/" + key;
  else if (key && !config.enableTunnel) out.endpoint = "http://127.0.0.1:" + config.proxyPort + "/mcp/" + key;
  out.hasEndpoint = Boolean(out.endpoint);
  return out;
}

/**
 * The human-readable "what do I do now" line for each stage.
 */
export function nextActionText(stage, config, endpoint) {
  switch (stage) {
    case "assets":
      return "Run gemlatch_setup with action=auto: it downloads and verifies gemlatch.exe + cloudflared.exe, creates allowlist.toml and secret.key.";
    case "set_workspace":
      return "Open DSH -> Plugins -> dsh-gemlatch -> Configure and fill workspace with an existing folder you authorize Gemini to read/write (for example D:\\MyProject), then save. The old fallback to the DSH process cwd is no longer allowed.";
    case "cloudflare_login":
      return "Run gemlatch_setup with action=cloudflare_login: a browser opens the Cloudflare authorization page. Pick the zone that owns your hostname and click Authorize (one time only).";
    case "set_hostname":
      return "Open DSH -> Plugins -> dsh-gemlatch -> Configure and fill hostname with a bare DNS name (e.g. gemini.example.com, no https://) and mention (the Gemini Dev Mode app name, default Gemlatch). Save, then run gemlatch_setup action=auto.";
    case "cloudflare_provision":
      return "Run gemlatch_setup with action=auto: it creates (or reuses, only with local credentials) the named tunnel, routes DNS, writes cloudflared config for the current hostname/proxyPort and starts the stack.";
    case "ready":
      return "Infrastructure is ready. Continue with the Gemini-side steps from gemlatch_setup action=guide: open_browser -> sign in to Google -> register the MCP app in Developer Mode -> then call gemlatch_delegate.";
    default:
      return "Call gemlatch_setup action=status.";
  }
}
