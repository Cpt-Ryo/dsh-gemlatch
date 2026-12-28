import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { exists, readText, parseHostnameFromCloudflaredConfig, isValidHostname, MANAGED_CONFIG_MARKER } from "./config.mjs";
import { normalizeMirrorBase, resolvePublicOrigin } from "./config.mjs";
import { proxyFetch } from "./proxy-fetch.mjs";
import { inspectTailscale } from "./tailscale.mjs";

/** Pinned, tested upstream artifacts. v0.8.0 is the release every GemLatch delegate
 *  measurement in this repository was taken with. */
export const PINNED = {
  gemlatchVersion: "v0.8.0",
  gemlatchZipUrl:
    "https://github.com/DicSeek/gemlatch/releases/download/v0.8.0/gemlatch-v0.8.0-windows-x86_64.zip",
  gemlatchSumsUrl:
    "https://github.com/DicSeek/gemlatch/releases/download/v0.8.0/SHA256SUMS.txt",
  // Official SHA-256 of gemlatch-v0.8.0-windows-x86_64.zip, also checked against the
  // release SHA256SUMS.txt. Keeping it here means a tampered sums file cannot pass.
  gemlatchZipSha256: "259fcdb60c43ab1f6289e1e2c82eeec709ed0b489d336fd7357a335ef680c6e8",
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

/** Parse `gemlatch --version` output ("gemlatch 0.8.0") into the pinned "v0.8.0" shape. */
export function parseGemlatchVersion(text) {
  const m = /^\s*gemlatch\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*$/im.exec(String(text || ""));
  return m ? "v" + m[1] : "";
}

/** True when a probed installed version differs from the pinned release. */
export function gemlatchNeedsUpgrade(installedVersion, pinnedVersion = PINNED.gemlatchVersion) {
  return Boolean(installedVersion) && installedVersion !== pinnedVersion;
}

/** Version of an installed gemlatch.exe, or "" when it cannot be probed. */
export async function installedGemlatchVersion(exePath) {
  if (!exePath || !exists(exePath)) return "";
  try {
    const res = await run(exePath, ["--version"], { timeoutMs: 5000 });
    return parseGemlatchVersion(res.stdout) || parseGemlatchVersion(res.stderr);
  } catch {
    return "";
  }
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

/** Live download progress, keyed by asset id; surfaced by gemlatch_setup action=status. */
export const downloadStates = new Map();

const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_BACKOFF_MS = [2000, 5000];
const DOWNLOAD_IDLE_MS = 30000;

/**
 * Rewrite a GitHub release URL through a user-supplied mirror prefix.
 * "https://mirror.example.com/{url}" templates the whole URL; a bare prefix replaces
 * the "https://github.com" origin, which is what the common gh-proxy mirrors expect.
 */
export function resolveDownloadUrl(url, mirrorBase) {
  const base = normalizeMirrorBase(mirrorBase);
  if (!base) return url;
  if (base.includes("{url}")) return base.replace(/\{url\}/g, encodeURIComponent(url));
  if (url.startsWith("https://github.com")) return base + url.slice("https://github.com".length);
  if (url.startsWith("http://github.com")) return base + url.slice("http://github.com".length);
  return url;
}

export function getDownloadStatus() {
  const now = Date.now();
  const out = [];
  for (const s of downloadStates.values()) {
    out.push({
      asset: s.assetId,
      phase: s.phase,
      url: s.url,
      mirror: s.mirror || "",
      bytes: s.bytes,
      totalBytes: s.totalBytes,
      percent: s.totalBytes > 0 ? Math.round((s.bytes / s.totalBytes) * 1000) / 10 : null,
      bytesPerSec: Math.round(s.bytesPerSec),
      etaSec: s.etaSec,
      attempt: s.attempt,
      resumedFromBytes: s.resumedFromBytes,
      elapsedSec: Math.round((now - s.startedAt) / 1000),
      error: s.error || "",
    });
  }
  return out;
}

/** One HTTP attempt, resuming from an existing .part file when the server allows ranges. */
async function downloadAttempt(url, part, state, log) {
  let start = 0;
  try {
    start = fs.statSync(part).size;
  } catch {}
  const headers = { "user-agent": "dsh-gemlatch" };
  if (start > 0) headers.range = "bytes=" + start + "-";

  const res = await proxyFetch(url, { redirect: "follow", headers, signal: AbortSignal.timeout(1800000) });
  if (res.status === 416) {
    try {
      fs.rmSync(part, { force: true });
    } catch {}
    throw new Error("server rejected the resume offset; restarting from byte 0");
  }
  if (!res.ok || !res.body) throw new Error("download " + url + " -> HTTP " + res.status);

  const append = res.status === 206 && start > 0;
  const baseBytes = append ? start : 0;
  const contentLength = Number(res.headers.get("content-length")) || 0;
  state.totalBytes = contentLength > 0 ? baseBytes + contentLength : 0;
  state.bytes = baseBytes;
  state.resumedFromBytes = append ? start : 0;

  const sink = fs.createWriteStream(part, { flags: append ? "a" : "w" });
  const nodeStream = Readable.fromWeb(res.body);
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      try {
        nodeStream.destroy(new Error("download stalled for " + DOWNLOAD_IDLE_MS / 1000 + "s"));
      } catch {}
    }, DOWNLOAD_IDLE_MS);
  };

  let lastTick = Date.now();
  let lastBytes = baseBytes;
  let lastLogPct = -10;
  try {
    armIdle();
    for await (const chunk of nodeStream) {
      armIdle();
      state.bytes += chunk.length;
      if (!sink.write(chunk)) await new Promise((r) => sink.once("drain", r));

      const now = Date.now();
      const dt = (now - lastTick) / 1000;
      if (dt >= 0.25) {
        const inst = (state.bytes - lastBytes) / dt;
        state.bytesPerSec = state.bytesPerSec > 0 ? state.bytesPerSec * 0.7 + inst * 0.3 : inst;
        lastTick = now;
        lastBytes = state.bytes;
        state.etaSec = state.totalBytes > 0 && state.bytesPerSec > 1024
          ? Math.round((state.totalBytes - state.bytes) / state.bytesPerSec)
          : null;
        const pct = state.totalBytes > 0 ? Math.floor((state.bytes / state.totalBytes) * 100) : 0;
        if (state.totalBytes > 0 && pct >= lastLogPct + 10) {
          lastLogPct = pct;
          log("downloading " + path.basename(part) + ": " + pct + "% (" + (state.bytes / 1048576).toFixed(1) + "/" + (state.totalBytes / 1048576).toFixed(1) + " MB, " + (state.bytesPerSec / 1024).toFixed(0) + " KiB/s" + (state.etaSec !== null ? ", ETA " + state.etaSec + "s" : "") + ")");
        }
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    await new Promise((r) => sink.end(r));
  }

  return sha256File(part).toLowerCase();
}

/**
 * Errors after which a .part file must be thrown away: the bytes on disk are wrong
 * (checksum), or the server says it cannot serve a range for them (403/404/416...).
 * Ordinary network failures keep the partial file so the next attempt resumes it.
 */
export function discardPartialAfterDownloadError(message) {
  return /checksum mismatch|rejected the resume offset|HTTP (400|401|403|404|405|410|416|451)\b/i.test(String(message || ""));
}
/**
 * Download with mirror support, HTTP range resume and progress accounting.
 * opts: { assetId, mirrorBase, totalBytes }
 */
export async function downloadFile(url, dest, expectedSha256, log = () => {}, opts = {}) {
  const assetId = opts.assetId || path.basename(dest);
  const mirrorBase = opts.mirrorBase || "";
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const part = dest + ".part";
  const state = {
    assetId,
    url,
    dest,
    mirror: resolveDownloadUrl(url, mirrorBase) !== url ? mirrorBase : "",
    bytes: 0,
    totalBytes: Number(opts.totalBytes) || 0,
    bytesPerSec: 0,
    etaSec: null,
    attempt: 0,
    resumedFromBytes: 0,
    phase: "starting",
    error: "",
    startedAt: Date.now(),
  };
  downloadStates.set(assetId, state);

  // Mirror first (that is why the user configured it), then the official origin.
  const candidates = [resolveDownloadUrl(url, mirrorBase)];
  if (candidates[0] !== url) candidates.push(url);

  let lastErr = null;
  try {
    for (const candidate of candidates) {
      for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
        state.attempt = attempt;
        state.url = candidate;
        state.phase = "downloading";
        state.error = "";
        try {
          const got = await downloadAttempt(candidate, part, state, log);
          if (expectedSha256 && got !== String(expectedSha256).toLowerCase()) {
            throw new Error("checksum mismatch for " + candidate + ": got " + got);
          }
          fs.renameSync(part, dest);
          state.bytes = fs.statSync(dest).size;
          state.totalBytes = state.bytes;
          state.etaSec = 0;
          state.phase = "done";
          log("downloaded " + path.basename(dest) + " (" + (state.bytes / 1048576).toFixed(1) + " MB, sha256 verified)");
          return got;
        } catch (err) {
          lastErr = err;
          state.error = err && err.message ? err.message : String(err);
          if (discardPartialAfterDownloadError(state.error)) {
            try {
              fs.rmSync(part, { force: true });
            } catch {}
            state.resumedFromBytes = 0;
            state.bytes = 0;
          }
          if (attempt < DOWNLOAD_ATTEMPTS) await sleep(DOWNLOAD_BACKOFF_MS[attempt - 1] || 5000);
        }
      }
      if (candidates.length > 1 && candidate !== url) {
        log("mirror attempt failed (" + state.error + "); falling back to the official source");
        // A different origin may serve different bytes; never resume one source's partial file
        // with another source's range response.
        try {
          fs.rmSync(part, { force: true });
        } catch {}
        state.resumedFromBytes = 0;
        state.bytes = 0;
      }
    }
    state.phase = "failed";
    throw lastErr || new Error("download failed: " + url);
  } finally {
    // Keep an unfinished .part after network failures so the next run can resume it;
    // only corrupt bytes (checksum mismatch) are discarded.
    if (state.phase !== "done" && /checksum mismatch/i.test(state.error || "")) {
      try {
        fs.rmSync(part, { force: true });
      } catch {}
    }
  }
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
  const sumsRes = await proxyFetch(resolveDownloadUrl(PINNED.gemlatchSumsUrl, config.downloadMirrorBase), {
    headers: { "user-agent": "dsh-gemlatch" },
    signal: AbortSignal.timeout(60000),
  });
  if (!sumsRes.ok) throw new Error("SHA256SUMS.txt -> HTTP " + sumsRes.status);
  const sums = await sumsRes.text();
  const assetName = "gemlatch-" + PINNED.gemlatchVersion + "-windows-x86_64.zip";
  const line = sums
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.toLowerCase().endsWith(assetName.toLowerCase()));
  if (!line) throw new Error("SHA256SUMS.txt has no Windows asset line");
  const expected = line.split(/\s+/)[0];
  if (expected.toLowerCase() !== PINNED.gemlatchZipSha256.toLowerCase()) {
    throw new Error("release SHA256SUMS.txt does not match the pinned gemlatch zip checksum");
  }
  const dlDir = path.join(config.gemlatchDir, ".downloads");
  fs.mkdirSync(dlDir, { recursive: true });
  const zipPath = path.join(dlDir, "gemlatch-" + PINNED.gemlatchVersion + "-windows-x86_64.zip");
  await downloadFile(PINNED.gemlatchZipUrl, zipPath, expected, log, {
    assetId: "gemlatch.zip",
    mirrorBase: config.downloadMirrorBase,
  });
  const unzipDir = path.join(dlDir, "unzip-" + process.pid + "-" + Date.now());
  let installed = false;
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
    installed = true;
    log("installed gemlatch.exe -> " + config.gemlatchExe);
  } finally {
    try { fs.rmSync(unzipDir, { recursive: true, force: true }); } catch {}
    if (installed) {
      try { fs.rmSync(zipPath, { force: true }); } catch {}
    }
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

  // A pinned-version change must reach existing installs too: probe the binary that
  // is already on disk and replace it when its version differs from PINNED (the
  // download is staged in .downloads and checksum-verified before the copy).
  const gemlatchInstalled = exists(config.gemlatchExe);
  const gemlatchVersion = gemlatchInstalled ? await installedGemlatchVersion(config.gemlatchExe) : "";
  const gemlatchStale = gemlatchInstalled && gemlatchNeedsUpgrade(gemlatchVersion);
  if (!gemlatchInstalled || gemlatchStale) {
    try {
      if (gemlatchStale) log("upgrading gemlatch.exe " + gemlatchVersion + " -> " + PINNED.gemlatchVersion);
      await downloadGemlatchExe(config, log);
      actions.push(
        (gemlatchStale ? "upgraded gemlatch.exe " + gemlatchVersion + " -> " : "downloaded gemlatch.exe ") +
          PINNED.gemlatchVersion + " (sha256 verified)",
      );
    } catch (err) {
      errors.push("gemlatch.exe: " + (err && err.message ? err.message : err));
    }
  }
  if (config.enableTunnel && config.effectiveTunnelProvider === "cloudflare" && !exists(config.cloudflaredExe)) {
    try {
      await downloadFile(PINNED.cloudflaredUrl, config.cloudflaredExe, PINNED.cloudflaredSha256, log, {
        assetId: "cloudflared.exe",
        mirrorBase: config.downloadMirrorBase,
      });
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
  const key = JSON.stringify([config.gemlatchDir, config.gemlatchExe, config.cloudflaredExe, config.allowlistPath, config.keyFile, config.enableTunnel, config.effectiveTunnelProvider]);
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
  if (config.enableTunnel && config.effectiveTunnelProvider === "cloudflare" && !exists(config.cloudflaredExe)) out.push("cloudflared.exe");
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
  return parseTunnelListOutput(r.stdout);
}

/**
 * Parse `cloudflared tunnel list --output json`.
 * An account with no tunnels prints a human sentence (or nothing) instead of [] —
 * that is a valid empty list, not a parse failure.
 */
export function parseTunnelListOutput(txt) {
  const raw = String(txt || "");
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end < start) {
    if (/no tunnels?( were| are)? found/i.test(raw) || raw.trim() === "") return [];
    throw new Error("unexpected cloudflared tunnel list output: " + raw.slice(0, 200));
  }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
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
  const protocol = config.tunnelProtocol && config.tunnelProtocol !== "auto" ? config.tunnelProtocol : "";
  return (
    "# " + MANAGED_CONFIG_MARKER + " - generated on first run; edit settings instead of this file\n" +
    "# dsh-gemlatch-tunnel-name: " + config.tunnelName + "\n" +
    "tunnel: " + tunnelId + "\n" +
    "credentials-file: " + yamlQuote(cred) + "\n" +
    "no-autoupdate: true\n" +
    (protocol ? "protocol: " + protocol + "\n" : "") +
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
 * Idempotently force one transport line into the managed cloudflared config.
 * Used both to honour config.tunnelProtocol and to self-heal after QUIC is blocked.
 */
export function ensureCloudflaredProtocol(config, protocol) {
  if (!protocol || protocol === "auto") return { changed: false, protocol: "auto" };
  const file = config.cloudflaredConfig;
  if (!exists(file)) return { changed: false, protocol, reason: "config-missing" };
  const raw = readText(file);
  if (!raw || !raw.includes(MANAGED_CONFIG_MARKER)) return { changed: false, protocol, reason: "not-managed" };
  const current = /^\s*protocol:\s*(\S+)\s*$/m.exec(raw);
  if (current && current[1] === protocol) return { changed: false, protocol };
  let next;
  if (current) {
    next = raw.replace(/^([ \t]*)protocol:[ \t]*\S+[ \t]*$/m, (m, pad) => pad + "protocol: " + protocol);
  } else {
    const anchor = /^no-autoupdate:.*$/m;
    if (anchor.test(raw)) next = raw.replace(anchor, (m) => m + "\nprotocol: " + protocol);
    else if (/^ingress:/m.test(raw)) next = raw.replace(/^ingress:/m, "protocol: " + protocol + "\ningress:");
    else next = raw + (raw.endsWith("\n") ? "" : "\n") + "protocol: " + protocol + "\n";
  }
  fs.writeFileSync(file, next, { mode: 0o600 });
  return { changed: true, protocol, previous: current ? current[1] : "" };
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
  // "auto" may legitimately rewrite this line at runtime (QUIC -> HTTP/2 fallback), so
  // a missing or extra transport line must not force a full re-provision loop there.
  const wantedProto = config.tunnelProtocol && config.tunnelProtocol !== "auto" ? config.tunnelProtocol : "";
  const protoLine = /^\s*protocol:\s*(\S+)\s*$/m.exec(raw);
  const protoOk = !wantedProto || (protoLine ? protoLine[1] === wantedProto : false);
  return protoOk &&
    host === config.hostname &&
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
  const provider = config.enableTunnel ? (config.effectiveTunnelProvider || (config.hostname || config.tunnelId ? "cloudflare" : "tailscale")) : "none";
  let tailscaleInfo = null;
  if (config.enableTunnel && provider === "tailscale") {
    try {
      tailscaleInfo = await inspectTailscale(config);
    } catch {
      tailscaleInfo = { state: "unknown", ready: false, funnelActive: false, ownership: "down", dnsName: "", backendState: "", httpsPort: config.tailscalePort };
    }
  }
  const ts = tailscaleInfo || {};
  let stage = "ready";
  if (missing.length) stage = "assets";
  else if (!workspaceExplicit || !workspaceExists) stage = "set_workspace";
  else if (config.enableTunnel && provider === "cloudflare" && !authorized) stage = "cloudflare_login";
  else if (config.enableTunnel && provider === "cloudflare" && !hasHostname) stage = "set_hostname";
  else if (config.enableTunnel && provider === "cloudflare" && (!cfConfig || !cfConfigMatches || !tunnelId)) stage = "cloudflare_provision";
  else if (config.enableTunnel && provider === "tailscale") {
    if (ts.state === "missing") stage = "tailscale_missing";
    else if (ts.state === "daemon_down") stage = "tailscale_daemon_down";
    else if (ts.state === "login") stage = "tailscale_login";
    else if (ts.state === "funnel_approval") stage = "tailscale_funnel_approval";
    else if (ts.state === "elevation_required") stage = "tailscale_elevation_required";
    else if (ts.state === "conflict") stage = "tailscale_conflict";
    else if (ts.state !== "ready") stage = "tailscale_unknown";
  }

  const approvalRaw = typeof ts.approvalUrl === "string" ? ts.approvalUrl : "";
  const approvalUrl = provider === "tailscale" && /^https:\/\/login\.tailscale\.com\//i.test(approvalRaw) ? approvalRaw : "";
  const out = {
    stage,
    provider,
    providerSource: config.providerSource || "",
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
    tailscaleExe: config.tailscaleExe || "",
    tailscaleDnsName: ts.dnsName || config.tailscaleHostname || "",
    tailscalePort: config.tailscalePort,
    tailscaleState: provider === "tailscale" ? (ts.state || "unknown") : "",
    tailscaleBackendState: ts.backendState || "",
    tailscaleOwnership: ts.ownership || "down",
    tailscaleFunnelActive: ts.funnelActive === true,
    tailscaleErrorKind: ts.errorKind || "",
    approvalUrl,
    endpoint: "",
  };
  const key = readText(config.keyFile);
  const publicOrigin = config.enableTunnel ? resolvePublicOrigin(config, { tailscaleDnsName: ts.dnsName || "" }) : resolvePublicOrigin(config);
  if (key && publicOrigin) out.endpoint = publicOrigin + "/mcp/" + key;
  out.hasEndpoint = Boolean(out.endpoint);
  return out;
}

/**
 * The human-readable "what do I do now" line for each stage.
 */
export function nextActionText(stage, config, endpoint) {
  switch (stage) {
    case "assets":
      return config && config.effectiveTunnelProvider === "cloudflare"
        ? "Run gemlatch_setup with action=auto: it downloads and verifies gemlatch.exe + cloudflared.exe (only because Cloudflare is selected), creates allowlist.toml and secret.key."
        : "Run gemlatch_setup with action=auto: it downloads and verifies gemlatch.exe and creates allowlist.toml and secret.key. Tailscale uses the official installed client; no cloudflared download is needed.";
    case "set_workspace":
      return "Open DSH -> Plugins -> dsh-gemlatch -> Configure and fill workspace with an existing folder you authorize Gemini to read/write (for example D:\\MyProject), then save. The old fallback to the DSH process cwd is no longer allowed.";
    case "cloudflare_login":
      return "Run gemlatch_setup with action=cloudflare_login: a browser opens the Cloudflare authorization page. Pick the zone that owns your hostname and click Authorize (one time only).";
    case "set_hostname":
      return "Open DSH -> Plugins -> dsh-gemlatch -> Configure and fill hostname with a bare DNS name (e.g. gemini.example.com, no https://) and mention (the Gemini Dev Mode app name, default Gemlatch). Save, then run gemlatch_setup action=auto.";
    case "cloudflare_provision":
      return "Run gemlatch_setup with action=auto: it creates (or reuses, only with local credentials) the named tunnel, routes DNS, writes cloudflared config for the current hostname/proxyPort and starts the stack.";
    case "tailscale_missing":
      return "Install the official Tailscale client for Windows (for example winget install Tailscale.Tailscale or tailscale.com/download), sign in, enable MagicDNS/HTTPS, then refresh. This plugin never installs software for you.";
    case "tailscale_daemon_down":
      return "The Tailscale service is not reachable. Start the official Tailscale client/service and sign in, then restart the managed stack.";
    case "tailscale_login":
      return "Open the official Tailscale client and complete SSO login to your tailnet, then refresh; this plugin never performs login or bypasses SSO.";
    case "tailscale_funnel_approval":
      return "Tailscale Funnel needs one-time approval by a tailnet admin. Open only the official https://login.tailscale.com/ approval URL returned by action=status/guide, approve Funnel, then restart the managed stack.";
    case "tailscale_elevation_required":
      return "On Windows configure Funnel from an Administrator console. Run tailscale funnel --bg --https=<port> http://127.0.0.1:<proxyPort> yourself, then refresh; the plugin never elevates or pops UAC.";
    case "tailscale_conflict":
      return "The selected Tailscale HTTPS port already has a different Serve/Funnel mapping. Choose 8443 or 10000 in settings or resolve the conflict manually; the plugin never overwrites an unowned mapping.";
    case "tailscale_unknown":
      return "Tailscale state could not be determined. Open the official Tailscale client, check tailscale status, then refresh; no automatic repair is attempted.";
    case "ready":
      return "Infrastructure is ready. Continue with the Gemini-side steps from gemlatch_setup action=guide: open_browser -> sign in to Google -> register the MCP app in Developer Mode -> then call gemlatch_delegate.";
    default:
      return "Call gemlatch_setup action=status.";
  }
}

/** Tools the warm-up run must touch to cover the whole delegation surface. */
export const WARMUP_READ_ONLY_TOOLS = [
  "get_pending_task",
  "workspace_snapshot",
  "code_outline",
  "code_search",
  "code_context",
  "batch_read",
  "git_diff",
];
export const WARMUP_WRITE_TOOLS = ["safe_patch", "rollback_last", "report_task_done"];
// Only exposed when allowlist.toml sets enable_delegate = true.
export const WARMUP_DELEGATE_TOOLS = ["get_pending_task", "report_task_done"];

export function warmupExpectedTools(opts = {}) {
  const delegateEnabled = opts.delegateEnabled !== false;
  const list = [...WARMUP_READ_ONLY_TOOLS, ...WARMUP_WRITE_TOOLS].filter(
    (name) => delegateEnabled || !WARMUP_DELEGATE_TOOLS.includes(name),
  );
  if (opts.readOnlyPreset) list.push("scoped_exec");
  return list;
}

/**
 * Minimal TOML reader for the parts of allowlist.toml the plugin itself writes:
 * [presets.NAME] sections with read_only/program keys, plus the two top-level gates.
 * A full TOML parser is not worth a dependency here.
 */
export function parseAllowlistPresets(text) {
  const out = { allowShellExec: false, enableDelegate: false, presets: [] };
  let section = "";
  let current = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/^\s+|\s+$/g, "");
    if (!line || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      if (section.startsWith("presets.")) {
        current = { name: section.slice("presets.".length), readOnly: false, program: "" };
        out.presets.push(current);
      } else {
        current = null;
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const value = kv[2].replace(/\s+#.*$/, "").trim();
    if (!section) {
      if (key === "allow_shell_exec") out.allowShellExec = value === "true";
      else if (key === "enable_delegate") out.enableDelegate = value === "true";
      continue;
    }
    if (!current) continue;
    if (key === "read_only") current.readOnly = value === "true";
    else if (key === "program") current.program = value.replace(/^["']|["']$/g, "");
  }
  return out;
}

/** First preset the allowlist marks read_only — the only kind safe to auto-run. */
export function pickReadOnlyPreset(allowlistText) {
  const parsed = parseAllowlistPresets(allowlistText);
  const hit = parsed.presets.find((p) => p.readOnly);
  return hit ? hit.name : "";
}

/**
 * One delegate prompt that makes Gemini touch every tool once, so each per-tool
 * permission card is answered by a human or the approver while someone is watching,
 * instead of surfacing mid-task.
 */
export function buildWarmupPrompt(config, opts = {}) {
  const readOnlyPreset = opts.readOnlyPreset || "";
  const delegateEnabled = opts.delegateEnabled !== false;
  const stamp = opts.stamp || Date.now();
  const tmpName = ".gemlatch-warmup-" + stamp + ".tmp";
  const steps = [];
  if (delegateEnabled) steps.push(["get_pending_task", "no arguments"]);
  steps.push(
    ["workspace_snapshot", "the workspace root"],
    ["code_outline", "the workspace root or one top-level file"],
    ["code_search", "a short literal such as \"function\""],
    ["code_context", "a small explicit path range such as one file with lines 1-20 (read-only evidence lookup)"],
    ["batch_read", "one small existing file"],
    ["git_diff", "the current workspace diff"],
    ["safe_patch", "create " + tmpName + " in the workspace root with the single line: warmup"],
    ["batch_read", "read " + tmpName + " back"],
    ["rollback_last", "undo the safe_patch step above so no net change remains"],
  );
  if (readOnlyPreset) {
    steps.push(["scoped_exec", "preset " + readOnlyPreset + " (read-only; do not pass extra arguments)"]);
  }
  if (delegateEnabled) {
    steps.push(["report_task_done", "one line listing the tools you called and noting that no project file changed"]);
  }
  const body = steps.map(([name, detail], i) => i + 1 + ". " + name + " — " + detail).join("\n");
  const rules = [
    "Rules:",
    "- Do not call any tool that is not on the list.",
    "- Do not run a shell command outside the listed preset.",
    "- If a permission card appears, wait for it to be answered and then continue.",
  ];
  if (delegateEnabled) rules.push("- Finish by calling report_task_done with the one-line summary.");
  return [
    "This is a one-time tool permission warm-up. Change no real project file.",
    "",
    "Call each tool below exactly once, in this order. Keep going if one fails; do not stop to ask questions.",
    body,
    "",
    ...rules,
  ].join("\n");
}

/**
 * Objectively confirm a warm-up run: compare the gateway's per-tool call counters
 * before and after, so a friendly report cannot fake coverage.
 */
export function diffToolCoverage(before, after, expected) {
  const b = before || {};
  const a = after || {};
  const names = Array.isArray(expected) && expected.length ? expected : warmupExpectedTools();
  const called = [];
  const missing = [];
  for (const name of names) {
    const delta = Number(a[name] || 0) - Number(b[name] || 0);
    if (delta > 0) called.push({ tool: name, calls: delta });
    else missing.push(name);
  }
  const coverage = names.length ? Math.round((called.length / names.length) * 100) : 100;
  return { covered: missing.length === 0, coverage, called, missing };
}
