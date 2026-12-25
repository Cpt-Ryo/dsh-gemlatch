import { redactHealthText } from "./health-aggregator.mjs";

export const API_PREFIX = "/api/plugins/dsh-gemlatch";
export const MAX_CONFIG_BODY_BYTES = 16 * 1024;
export const API_SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
});

function writeJson(res, status, payload, extraHeaders = {}) {
  const isHead = res && res.req && res.req.method === "HEAD";
  const body = JSON.stringify(payload);
  const headers = { ...API_SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(body)), ...extraHeaders };
  res.writeHead(status, headers);
  res.end(isHead ? undefined : body);
}

function methodNotAllowed(res, allow) { writeJson(res, 405, { ok: false, code: "method_not_allowed", message: "不支持的 HTTP 方法" }, { Allow: allow }); }

function parsedUrl(req) {
  try { return new URL(req && req.url ? req.url : "/", "http://127.0.0.1"); } catch { return null; }
}

/**
 * Same-origin guard for mutating requests. JSON content-type also blocks HTML form CSRF.
 * Non-browser callers omitting Origin/Sec-Fetch-Site are still gated by DSH auth + JSON-only.
 */
export function isSameOriginWrite(req) {
  const headers = (req && req.headers) || {};
  const host = String(headers.host || "").trim();
  if (!host) return false;
  const fetchSite = headers["sec-fetch-site"] === undefined ? "" : String(headers["sec-fetch-site"]).trim().toLowerCase();
  const origin = headers.origin === undefined ? "" : String(headers.origin).trim();
  if (fetchSite && fetchSite !== "same-origin") return false;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      if (u.host.toLowerCase() !== host.toLowerCase()) return false;
      if (origin.includes(",")) return false;
      return true;
    } catch { return false; }
  }
  // Origin absent: only trust a missing header set (non-browser client), not cross-site hints.
  return !fetchSite || fetchSite === "same-origin";
}

function isJsonContentType(req) {
  const raw = String((req && req.headers && req.headers["content-type"]) || "").split(";")[0].trim().toLowerCase();
  return raw === "application/json";
}

function readBoundedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0; let done = false;
    const stop = (err) => { if (done) return; done = true; req.removeListener("data", onData); req.removeListener("end", onEnd); req.removeListener("error", onError); req.removeListener("aborted", onAborted); reject(err); };
    const onData = (chunk) => { total += chunk.length; if (total > maxBytes) { const err = new Error("请求体过大"); err.code = "BODY_TOO_LARGE"; stop(err); req.resume(); return; } chunks.push(chunk); };
    const onEnd = () => { if (done) return; done = true; resolve(Buffer.concat(chunks).toString("utf8")); };
    const onError = () => { const err = new Error("读取请求体失败"); err.code = "BODY_READ_FAILED"; stop(err); };
    const onAborted = () => { const err = new Error("请求被中止"); err.code = "BODY_ABORTED"; stop(err); };
    req.on("data", onData); req.on("end", onEnd); req.on("error", onError); req.on("aborted", onAborted);
  });
}

export function createApiHandlers(api) {
  if (!api || typeof api.getState !== "function" || typeof api.getHealth !== "function" || typeof api.saveConfig !== "function") throw new Error("createApiHandlers requires getState, getHealth and saveConfig");
  const handleError = (res, err) => { if (!res.headersSent) writeJson(res, 500, { ok: false, code: "internal_error", message: "状态服务暂时不可用，请稍后重试或查看 DSH 日志。" }); else try { res.end(); } catch {} };

  async function state(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed(res, "GET, HEAD");
    try { writeJson(res, 200, await api.getState()); } catch (err) { handleError(res, err); }
  }

  async function health(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed(res, "GET, HEAD");
    try {
      const url = parsedUrl(req);
      const raw = url ? url.searchParams.get("mode") : null;
      const mode = raw === "deep" || raw === "public" ? raw : "fast";
      writeJson(res, 200, await api.getHealth(mode));
    } catch (err) { handleError(res, err); }
  }

  async function config(req, res) {
    if (req.method !== "POST") return methodNotAllowed(res, "POST");
    const host = String((req.headers && req.headers.host) || "");
    const reject = (status, code, message, extra) => writeJson(res, status, { ok: false, code, message, ...(extra || {}) });
    if (!host) return reject(403, "csrf_rejected", "缺少同源 Host 或 Origin，写操作被拒绝");
    if (!isSameOriginWrite(req)) return reject(403, "csrf_rejected", "写操作必须来自同一个 DSH 页面源（Origin / Sec-Fetch-Site 校验失败）");
    if (!isJsonContentType(req)) return reject(415, "unsupported_media_type", "Content-Type 必须是 application/json");
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_CONFIG_BODY_BYTES) return reject(413, "payload_too_large", "配置修改请求超过 16 KiB 上限");
    let raw;
    try { raw = await readBoundedBody(req, MAX_CONFIG_BODY_BYTES); } catch (err) {
      if (err && err.code === "BODY_TOO_LARGE") return reject(413, "payload_too_large", "配置修改请求超过 16 KiB 上限");
      return reject(400, "body_read_failed", "读取请求体失败，请重试");
    }
    let input;
    try { input = JSON.parse(raw); } catch { return reject(400, "invalid_json", "请求体不是有效的 JSON"); }
    if (!input || typeof input !== "object" || Array.isArray(input)) return reject(400, "invalid_request", "请求体必须是 JSON 对象");
    if (!Object.prototype.hasOwnProperty.call(input, "patch")) return reject(400, "invalid_request", "请求体缺少 patch");
    if (!input.patch || typeof input.patch !== "object" || Array.isArray(input.patch)) return reject(400, "invalid_request", "patch 必须是字段对象");
    if (typeof input.restart !== "undefined" && typeof input.restart !== "boolean") return reject(400, "invalid_request", "restart 必须是布尔值");
    if (typeof input.forceOverwrite !== "undefined" && typeof input.forceOverwrite !== "boolean") return reject(400, "invalid_request", "forceOverwrite 必须是布尔值");
    if (input.revision !== undefined && input.revision !== null && typeof input.revision !== "string") return reject(400, "invalid_request", "revision 必须是字符串");
    try {
      const result = await api.saveConfig({ patch: input.patch, revision: input.revision, forceOverwrite: input.forceOverwrite === true, restart: input.restart !== false, source: "settings_page" });
      const status = result && result.ok ? 200 : result && result.httpStatus ? result.httpStatus : result && result.code === "revision_conflict" ? 409 : result && result.code === "config_editor_unavailable" ? 503 : 400;
      // Never echo arbitrary internals here; saveConfig already returns whitelisted fields.
      writeJson(res, status, result);
    } catch (err) { handleError(res, err); }
  }

  return { state, health, config };
}

/** Register authenticated DSH webserver routes. The returned disposer unregisters all three. */
export function registerGemlatchRoutes(webServer, api, options = {}) {
  const prefix = options.prefix || API_PREFIX;
  if (!webServer || typeof webServer.register !== "function") throw new Error("webServer.register is unavailable");
  const handlers = createApiHandlers(api);
  const disposers = [];
  try {
    for (const [suffix, handler] of [["/state", handlers.state], ["/health", handlers.health], ["/config", handlers.config]]) {
      const dispose = webServer.register({ kind: "exact", path: prefix + suffix, auth: "required", handler });
      if (typeof dispose === "function") disposers.push(dispose);
    }
  } catch (err) {
    for (const dispose of disposers.reverse()) try { dispose(); } catch {}
    throw err;
  }
  let disposed = false;
  return () => { if (disposed) return; disposed = true; for (const dispose of disposers.reverse()) try { dispose(); } catch {} };
}
