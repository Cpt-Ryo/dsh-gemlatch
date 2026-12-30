import http from "node:http";

// Lightweight Chrome DevTools Protocol helper for GemLatch.
//
// Zero new dependencies: the /json/* endpoints use node:http, and the
// WebSocket transport is loaded lazily from the existing "undici" dependency
// (falling back to the Node >= 22 global WebSocket so this module stays
// importable in a bare checkout that has no node_modules yet).
//
// Every exported builder is pure and unit-tested in test/unit.cdp.test.mjs.
// Every I/O wrapper degrades to null / [] / false when the browser is not
// reachable; only programmer errors (bad state names) are rejected quietly.

const CDP_HOST = "127.0.0.1";
const MAX_JSON_BYTES = 512 * 1024;
const WINDOW_STATE_NAMES = ["normal", "minimized", "maximized", "fullscreen"];
const DEFAULT_WINDOW_TIMEOUT_MS = 3000;
const DEFAULT_OPEN_TIMEOUT_MS = 5000;

export const DEFAULT_BROWSER_BOUNDS = Object.freeze({ left: 120, top: 80, width: 1280, height: 900 });

let webSocketImpl = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function escapeText(value) {
  return String(value == null ? "" : value).trim();
}

// ---------------------------------------------------------------------------
// Pure builders
// ---------------------------------------------------------------------------

export function normalizePort(port) {
  const n = typeof port === "string" && port.trim() !== "" ? Number(port.trim()) : port;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new TypeError("Invalid CDP port: " + escapeText(port));
  }
  return n;
}

export function resolveCdpHttpUrl(port, pathAndQuery = "/json/version") {
  const p = normalizePort(port);
  let suffix = String(pathAndQuery == null ? "" : pathAndQuery);
  if (suffix === "") suffix = "/";
  if (!suffix.startsWith("/")) suffix = "/" + suffix;
  return "http://" + CDP_HOST + ":" + p + suffix;
}

export function buildNewTargetPath(url) {
  const target = escapeText(url);
  if (!target) throw new TypeError("A target URL is required");
  return "/json/new?" + encodeURIComponent(target);
}

export function parseCdpVersion(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const browser = typeof payload.Browser === "string" ? payload.Browser : "";
  const ws =
    typeof payload.webSocketDebuggerUrl === "string" && payload.webSocketDebuggerUrl
      ? payload.webSocketDebuggerUrl
      : null;
  if (!browser && !ws) return null;
  return { browser, headless: /headless/i.test(browser), webSocketDebuggerUrl: ws };
}

export function normalizeTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  if (typeof target.id !== "string" || target.id === "") return null;
  return {
    id: target.id,
    type: typeof target.type === "string" ? target.type : "",
    url: typeof target.url === "string" ? target.url : "",
    title: typeof target.title === "string" ? target.title : "",
    webSocketDebuggerUrl:
      typeof target.webSocketDebuggerUrl === "string" && target.webSocketDebuggerUrl
        ? target.webSocketDebuggerUrl
        : null,
  };
}

export function isGeminiUrl(url) {
  try {
    const parsed = new URL(String(url == null ? "" : url));
    if (parsed.protocol !== "https:") return false;
    return parsed.hostname === "gemini.google.com" || parsed.hostname.endsWith(".gemini.google.com");
  } catch {
    return false;
  }
}

export function pickGeminiTarget(targets) {
  const list = Array.isArray(targets) ? targets : [];
  const pages = list.filter((t) => t && t.type === "page" && isGeminiUrl(t.url));
  if (pages.length === 0) return null;
  const app = pages.find((t) => {
    try {
      return new URL(t.url).pathname.startsWith("/app");
    } catch {
      return false;
    }
  });
  return app || pages[0];
}

export function normalizeWindowState(state) {
  const value = String(state == null ? "" : state).trim().toLowerCase();
  return WINDOW_STATE_NAMES.includes(value) ? value : null;
}

export function resolveWindowBounds(bounds) {
  const source = bounds && typeof bounds === "object" ? bounds : {};
  const pick = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : fallback;
  };
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  return {
    left: clamp(pick(source.left, DEFAULT_BROWSER_BOUNDS.left), -32000, 32000),
    top: clamp(pick(source.top, DEFAULT_BROWSER_BOUNDS.top), -32000, 32000),
    width: clamp(pick(source.width, DEFAULT_BROWSER_BOUNDS.width), 400, 8192),
    height: clamp(pick(source.height, DEFAULT_BROWSER_BOUNDS.height), 300, 8192),
  };
}

export function buildEvaluateParams(expression, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  if (typeof expression !== "string" || expression.trim() === "") {
    throw new TypeError("evaluate() requires a non-empty expression string");
  }
  return {
    expression,
    awaitPromise: opts.awaitPromise !== false,
    returnByValue: opts.returnByValue !== false,
    userGesture: opts.userGesture === true,
    includeCommandLineAPI: false,
  };
}

// ---------------------------------------------------------------------------
// HTTP /json endpoints
// ---------------------------------------------------------------------------

function requestJson(port, pathAndQuery, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const method = typeof opts.method === "string" && opts.method ? opts.method.toUpperCase() : "GET";
  const timeoutMs = positiveInt(opts.timeoutMs, 2000);
  let p;
  try {
    p = normalizePort(port);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = http.request(
      {
        host: CDP_HOST,
        port: p,
        path: pathAndQuery || "/",
        method,
        agent: false,
        headers:
          method === "GET"
            ? { Accept: "application/json" }
            : { Accept: "application/json", "Content-Length": 0 },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_JSON_BYTES) {
            req.destroy(new Error("CDP response exceeded " + MAX_JSON_BYTES + " bytes"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text === "" ? null : JSON.parse(text);
          } catch {
            json = null;
          }
          done(resolve, { statusCode: Number(res.statusCode) || 0, text, json });
        });
        res.on("error", (error) => done(reject, error));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("CDP HTTP timeout after " + timeoutMs + "ms"));
    });
    req.on("error", (error) => done(reject, error));
    req.end();
  });
}

export async function getCdpVersion(port, timeoutMs = 1500) {
  try {
    const res = await requestJson(normalizePort(port), "/json/version", { timeoutMs });
    if (res.statusCode < 200 || res.statusCode >= 300) return null;
    return parseCdpVersion(res.json);
  } catch {
    return null;
  }
}

export async function listCdpTargets(port, timeoutMs = 2000) {
  try {
    const res = await requestJson(normalizePort(port), "/json/list", { timeoutMs });
    if (res.statusCode < 200 || res.statusCode >= 300 || !Array.isArray(res.json)) return [];
    return res.json.map(normalizeTarget).filter(Boolean);
  } catch {
    return [];
  }
}

export async function ensureGeminiTab(port, url = "https://gemini.google.com/app") {
  const p = normalizePort(port);
  const targetUrl = escapeText(url) || "https://gemini.google.com/app";
  const before = await listCdpTargets(p, 2000);
  const existing = pickGeminiTarget(before);
  if (existing) return { created: false, target: existing };

  const knownIds = new Set(before.map((t) => t.id));
  const path = buildNewTargetPath(targetUrl);
  let created = null;
  // Chromium >= 111 requires PUT for /json/new; older builds still answer GET.
  for (const method of ["PUT", "GET"]) {
    try {
      const res = await requestJson(p, path, { method, timeoutMs: 5000 });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        created = normalizeTarget(res.json);
        if (created) break;
      }
    } catch {
      // try the next method
    }
  }
  const after = await listCdpTargets(p, 2000);
  const fresh = after.filter((t) => !knownIds.has(t.id));
  const target =
    pickGeminiTarget(fresh) ||
    (created && isGeminiUrl(created.url) ? created : null) ||
    pickGeminiTarget(after);
  if (!target) throw new Error("CDP could not open a Gemini tab on port " + p);
  return { created: true, target };
}

// Open a new top-level CDP target at an explicit Gemini URL. Callers must
// validate the URL first. Returns the normalized target, or null if no CDP
// endpoint answered. Never navigates an existing (possibly human) tab.
export async function openCdpTarget(port, url) {
  let p;
  let targetUrl;
  try {
    p = normalizePort(port);
    targetUrl = escapeText(url);
  } catch {
    return null;
  }
  if (!targetUrl) return null;
  const before = await listCdpTargets(p, 2000);
  const knownIds = new Set(before.map((t) => t.id));
  const targetPath = buildNewTargetPath(targetUrl);
  let created = null;
  // Chromium >= 111 requires PUT for /json/new; older builds answer GET.
  for (const method of ["PUT", "GET"]) {
    try {
      const res = await requestJson(p, targetPath, { method, timeoutMs: 5000 });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        created = normalizeTarget(res.json);
        if (created) break;
      }
    } catch {
      // try the next method / report unavailable below
    }
  }
  if (!created) return null;
  const after = await listCdpTargets(p, 2000);
  const live = after.find((t) => t.id === created.id);
  if (live) return live;
  const fresh = after.find((t) => !knownIds.has(t.id) && t.url === targetUrl);
  return fresh || created;
}

export function buildCloseTargetPath(targetId) {
  const id = escapeText(targetId);
  if (!id) throw new TypeError("A target id is required");
  return "/json/close/" + encodeURIComponent(id);
}

// Close one top-level target by id. Chromium answers /json/close with a plain
// text body ("Target is closing"); 404 means it is already gone. When the HTTP
// endpoint is unavailable we fall back to Target.closeTarget over the browser
// WebSocket. Never throws: callers only need to know whether it closed.
export async function closeCdpTarget(port, targetId, timeoutMs = 2000) {
  let p;
  let closePath;
  try {
    p = normalizePort(port);
    closePath = buildCloseTargetPath(targetId);
  } catch {
    return false;
  }
  const budget = positiveInt(timeoutMs, 2000);
  try {
    const res = await requestJson(p, closePath, { method: "GET", timeoutMs: budget });
    if (res.statusCode >= 200 && res.statusCode < 300) return true;
    if (res.statusCode === 404) return false;
  } catch {
    // fall through to the protocol-level close
  }
  let session = null;
  try {
    const version = await getCdpVersion(p, Math.min(1500, budget));
    if (!version || !version.webSocketDebuggerUrl) return false;
    session = await connectCdp(version.webSocketDebuggerUrl, { timeoutMs: Math.min(1500, budget) });
    const result = await session.send("Target.closeTarget", { targetId: String(targetId) }, budget);
    return Boolean(result && result.success === true);
  } catch {
    return false;
  } finally {
    if (session) session.close();
  }
}

// ---------------------------------------------------------------------------
// WebSocket session
// ---------------------------------------------------------------------------

async function loadWebSocket() {
  if (webSocketImpl) return webSocketImpl;
  try {
    const mod = await import("undici");
    if (mod && typeof mod.WebSocket === "function") {
      webSocketImpl = mod.WebSocket;
      return webSocketImpl;
    }
  } catch {
    // undici is not installed in this checkout; use the runtime built-in.
  }
  if (typeof globalThis.WebSocket === "function") {
    webSocketImpl = globalThis.WebSocket;
    return webSocketImpl;
  }
  throw new Error("No WebSocket implementation available: install undici or run Node >= 22");
}

export async function connectCdp(wsUrl, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const openTimeoutMs = positiveInt(opts.timeoutMs, DEFAULT_OPEN_TIMEOUT_MS);
  const url = String(wsUrl == null ? "" : wsUrl);
  if (!/^wss?:\/\//i.test(url)) throw new TypeError("connectCdp() requires a ws:// or wss:// URL");

  const WebSocketImpl = await loadWebSocket();
  const socket = new WebSocketImpl(url);
  const pending = new Map();
  const handlers = new Set();
  let nextId = 0;
  let opened = false;
  let closed = false;

  const rejectPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const handleFrame = async (data) => {
    let text = null;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = Buffer.from(data).toString("utf8");
    } else if (ArrayBuffer.isView(data)) {
      text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    } else if (data && typeof data.text === "function") {
      try {
        text = await data.text();
      } catch {
        return;
      }
    }
    if (typeof text !== "string" || text === "") return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (typeof message.id === "number" && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        const error = new Error(
          "CDP " + entry.method + " failed: " + (message.error.message || "unknown error"),
        );
        error.cdpCode = message.error.code;
        error.cdpData = message.error.data;
        entry.reject(error);
      } else {
        entry.resolve(message.result == null ? {} : message.result);
      }
      return;
    }
    if (typeof message.method === "string") {
      const event = { method: message.method, params: message.params == null ? {} : message.params };
      if (typeof message.sessionId === "string") event.sessionId = message.sessionId;
      for (const handler of Array.from(handlers)) {
        try {
          handler(event);
        } catch {
          // a subscriber must never break the CDP message loop
        }
      }
    }
  };

  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // already gone
      }
      reject(new Error("CDP WebSocket open timed out after " + openTimeoutMs + "ms"));
    }, openTimeoutMs);

    const onOpen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opened = true;
      resolve();
    };
    const onError = (event) => {
      const detail =
        (event && event.error && event.error.message) || (event && event.message) || "unknown error";
      const error = new Error("CDP WebSocket error: " + detail);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
      closed = true;
      rejectPending(error);
    };
    const onClose = (event) => {
      const code = event && Number.isFinite(event.code) ? event.code : 0;
      const error = new Error("CDP WebSocket closed (code " + code + ")");
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
      closed = true;
      rejectPending(error);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    socket.addEventListener("message", (event) => {
      handleFrame(event && event.data).catch(() => {});
    });
  });

  return {
    send(method, params, timeoutMs) {
      return new Promise((resolve, reject) => {
        if (typeof method !== "string" || method === "") {
          reject(new TypeError("send() requires a CDP method name"));
          return;
        }
        if (closed) {
          reject(new Error("CDP session is closed"));
          return;
        }
        if (!opened) {
          reject(new Error("CDP session is not open"));
          return;
        }
        const id = ++nextId;
        const ms = positiveInt(timeoutMs, openTimeoutMs);
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("CDP " + method + " timed out after " + ms + "ms"));
        }, ms);
        pending.set(id, { resolve, reject, timer, method });
        const frame = params === undefined || params === null ? { id, method } : { id, method, params };
        try {
          socket.send(JSON.stringify(frame));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },

    on(handler) {
      if (typeof handler !== "function") throw new TypeError("on() requires a function");
      handlers.add(handler);
      return () => handlers.delete(handler);
    },

    close() {
      if (!closed) {
        closed = true;
        rejectPending(new Error("CDP session closed"));
      }
      try {
        socket.close();
      } catch {
        // already gone
      }
    },
  };
}

export async function evaluate(ws, expression, options = {}) {
  if (!ws || typeof ws.send !== "function") {
    throw new TypeError("evaluate() requires a CDP session returned by connectCdp()");
  }
  const opts = options && typeof options === "object" ? options : {};
  const params = buildEvaluateParams(expression, opts);
  const timeoutMs = positiveInt(opts.timeoutMs, 5000);
  const result = await ws.send("Runtime.evaluate", params, timeoutMs);
  if (result && result.exceptionDetails) {
    const details = result.exceptionDetails;
    const description =
      details.exception && typeof details.exception.description === "string"
        ? details.exception.description
        : details.text || "Runtime.evaluate threw";
    const error = new Error(description);
    error.cdpExceptionDetails = details;
    throw error;
  }
  const remote = result && result.result ? result.result : null;
  if (!remote) return undefined;
  if (params.returnByValue) {
    if (Object.prototype.hasOwnProperty.call(remote, "value")) return remote.value;
    if (remote.type === "undefined") return undefined;
    if (remote.subtype === "null") return null;
  }
  return remote;
}

// ---------------------------------------------------------------------------
// Browser window control
// ---------------------------------------------------------------------------

async function openBrowserSession(port, timeoutMs) {
  const version = await getCdpVersion(port, Math.max(300, timeoutMs));
  if (!version || !version.webSocketDebuggerUrl) return null;
  try {
    return await connectCdp(version.webSocketDebuggerUrl, { timeoutMs });
  } catch {
    return null;
  }
}

export async function setWindowState(port, state, bounds = null) {
  const windowState = normalizeWindowState(state);
  if (!windowState) return false;
  let p;
  try {
    p = normalizePort(port);
  } catch {
    return false;
  }
  const targets = await listCdpTargets(p, 2000);
  const target =
    pickGeminiTarget(targets) || targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target) return false;
  const rect = windowState === "normal" && bounds ? resolveWindowBounds(bounds) : null;
  const session = await openBrowserSession(p, DEFAULT_WINDOW_TIMEOUT_MS);
  if (!session) return false;
  try {
    const result = await session.send(
      "Browser.getWindowForTarget",
      { targetId: target.id },
      DEFAULT_WINDOW_TIMEOUT_MS,
    );
    const windowId = result && result.windowId;
    if (!Number.isFinite(windowId)) return false;
    await session.send(
      "Browser.setWindowBounds",
      { windowId, bounds: { windowState } },
      DEFAULT_WINDOW_TIMEOUT_MS,
    );
    if (rect) {
      // Chromium ignores geometry sent together with a state transition, so
      // restore the window first and place it in a second call.
      await sleep(50);
      await session.send("Browser.setWindowBounds", { windowId, bounds: rect }, DEFAULT_WINDOW_TIMEOUT_MS);
    }
    return true;
  } catch {
    return false;
  } finally {
    session.close();
  }
}

export async function bringToFront(port) {
  let p;
  try {
    p = normalizePort(port);
  } catch {
    return false;
  }
  const targets = await listCdpTargets(p, 2000);
  const target =
    pickGeminiTarget(targets) || targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target || !target.webSocketDebuggerUrl) return false;
  let session = null;
  try {
    session = await connectCdp(target.webSocketDebuggerUrl, { timeoutMs: DEFAULT_WINDOW_TIMEOUT_MS });
    await session.send("Page.bringToFront", {}, DEFAULT_WINDOW_TIMEOUT_MS);
    await setWindowState(p, "normal", DEFAULT_BROWSER_BOUNDS);
    return true;
  } catch {
    return false;
  } finally {
    if (session) session.close();
  }
}

export async function closeBrowserGracefully(port, timeoutMs = 5000) {
  let p;
  try {
    p = normalizePort(port);
  } catch {
    return false;
  }
  const budget = positiveInt(timeoutMs, 5000);
  const deadline = Date.now() + budget;
  const version = await getCdpVersion(p, Math.min(1500, budget));
  if (!version) return true; // already closed
  if (!version.webSocketDebuggerUrl) return false;

  let session = null;
  try {
    session = await connectCdp(version.webSocketDebuggerUrl, { timeoutMs: Math.min(2000, budget) });
    await session.send("Browser.close", {}, Math.min(2000, budget));
  } catch {
    // Browser.close normally tears the socket down before replying; verify below.
  } finally {
    if (session) session.close();
  }

  while (Date.now() < deadline) {
    const stillUp = await getCdpVersion(p, 300);
    if (!stillUp) return true;
    await sleep(150);
  }
  const finalCheck = await getCdpVersion(p, 300);
  return !finalCheck;
}

export async function isHeadless(port) {
  // Edge reports "Edg/..." even with --headless=new, so the product string alone
  // cannot tell; the user agent exposes HeadlessChrome.
  try {
    const version = await getCdpVersion(port);
    if (!version || !version.webSocketDebuggerUrl) return Boolean(version && version.headless);
    const ws = await connectCdp(version.webSocketDebuggerUrl, { timeoutMs: 4000 });
    try {
      const info = await ws.send("Browser.getVersion", {}, 4000);
      const ua = String((info && info.userAgent) || "");
      if (ua !== "") return /Headless/i.test(ua);
    } finally {
      ws.close();
    }
    return Boolean(version.headless);
  } catch {
    return false;
  }
}
