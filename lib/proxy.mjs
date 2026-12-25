import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const LOG_ROTATE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Append one UTF-8 line and rotate the previous content to `${filePath}.1` before
 * the active file would grow past maxBytes. Exactly one backup is kept, so the
 * on-disk footprint of an always-on log is bounded at roughly 2 x maxBytes.
 */
export function appendLogWithRotate(filePath, line, maxBytes = LOG_ROTATE_MAX_BYTES) {
  const buf = Buffer.from(String(line), "utf8");
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : LOG_ROTATE_MAX_BYTES;
  try {
    const st = fs.statSync(filePath);
    if (st.isFile() && st.size > 0 && st.size + buf.length > limit) {
      const rotated = filePath + ".1";
      fs.rmSync(rotated, { force: true });
      fs.renameSync(filePath, rotated);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, buf, { mode: 0o600 });
}

const DROP_SCHEMA_KEYS = new Set([
  "$schema",
  "title",
  "additionalProperties",
  "examples",
  "default",
  "format",
  "$id",
  "$defs",
  "discriminator",
  "const",
  "$ref",
]);

const ALLOWED_ANNOTATION_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
  "title",
];

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function normalizeSchema(s, defs, depth = 0) {
  if (depth > 12) return { type: "string" };
  if (Array.isArray(s)) return s.map((x) => normalizeSchema(x, defs, depth + 1));
  if (!s || typeof s !== "object") return s;

  if (s.$ref && typeof s.$ref === "string") {
    const refName = s.$ref.split("/").pop();
    if (defs && defs[refName]) return normalizeSchema(defs[refName], defs, depth + 1);
    return { type: "string" };
  }

  const out = {};
  for (const k of Object.keys(s)) {
    if (DROP_SCHEMA_KEYS.has(k)) continue;
    if (k === "properties" && s[k] && typeof s[k] === "object") {
      const props = {};
      for (const pk of Object.keys(s[k])) {
        props[pk] = normalizeSchema(s[k][pk], defs, depth + 1);
      }
      out.properties = props;
      continue;
    }
    out[k] = normalizeSchema(s[k], defs, depth + 1);
  }

  if (Array.isArray(out.type)) {
    const nonNull = out.type.filter((t) => t !== "null");
    out.type = nonNull.length ? nonNull[0] : "string";
  }

  if (Array.isArray(out.anyOf)) {
    const nonNull = out.anyOf.filter((x) => x && x.type !== "null");
    if (nonNull.length === 1 && nonNull[0] && nonNull[0].type) {
      out.type = nonNull[0].type;
      if (nonNull[0].enum) out.enum = nonNull[0].enum;
    }
    delete out.anyOf;
  }

  if (out.enum && !out.type) out.type = "string";
  if (out.properties && typeof out.properties === "object") {
    out.type = "object";
    if (!Array.isArray(out.required)) out.required = [];
  }
  if (!out.type && !out.properties && !out.items) out.type = "string";
  return out;
}

export function sanitizeAnnotations(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const clean = {};
  for (const k of ALLOWED_ANNOTATION_KEYS) {
    if (k === "title" && typeof raw[k] === "string") {
      clean[k] = raw[k];
    } else if (typeof raw[k] === "boolean") {
      clean[k] = raw[k];
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export function rewriteToolsListPayload(bodyText) {
  let json;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const tools = json && json.result && Array.isArray(json.result.tools) ? json.result.tools : null;
  if (!tools) return null;

  let readOnlyCount = 0;
  let annotatedCount = 0;

  for (const t of tools) {
    try {
      const defs = (t.inputSchema && t.inputSchema.$defs) || {};
      if (t.inputSchema) t.inputSchema = normalizeSchema(t.inputSchema, defs, 0);
    } catch {
      t.inputSchema = { type: "object", properties: {}, required: [] };
    }
    const cleanAnn = sanitizeAnnotations(t.annotations);
    if (cleanAnn) {
      t.annotations = cleanAnn;
      annotatedCount += 1;
      if (cleanAnn.readOnlyHint === true) readOnlyCount += 1;
    } else {
      delete t.annotations;
    }
  }

  return {
    text: JSON.stringify(json),
    toolCount: tools.length,
    annotatedCount,
    readOnlyCount,
  };
}

// Any of these headers proves the request was relayed by a tunnel or reverse
// proxy (Cloudflare, Tailscale Funnel/Serve, ...), even when the TCP peer is
// loopback. Presence matters, not truthiness: an empty header still marks a
// forwarded request.
const FORWARDED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "cf-connecting-ip",
  "cf-ray",
  "tailscale-user-login",
];

export function isLocalDirectRequest(req) {
  const addr = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
  const isLoopback = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  if (!isLoopback) return false;
  const headers = (req && req.headers) || {};
  for (const name of FORWARDED_HEADERS) {
    if (Object.prototype.hasOwnProperty.call(headers, name)) return false;
  }
  return true;
}

/** Lowercase one host value and drop its trailing port and root label. */
function normalizeHostValue(value) {
  let host = String(value || "").trim().toLowerCase();
  if (!host) return "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end !== -1) host = host.slice(0, end + 1);
  } else if ((host.match(/:/g) || []).length === 1) {
    host = host.slice(0, host.indexOf(":"));
  }
  return host.replace(/\.$/, "");
}

function hostTokens(headerValue) {
  if (headerValue === undefined || headerValue === null) return [];
  const values = Array.isArray(headerValue) ? headerValue : [headerValue];
  const out = [];
  for (const value of values) {
    for (const part of String(value).split(",")) {
      const host = normalizeHostValue(part);
      if (host) out.push(host);
    }
  }
  return out;
}

function isLoopbackHostname(host) {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "::ffff:127.0.0.1";
}

function normalizeAllowedHosts(allowedHosts) {
  const list = Array.isArray(allowedHosts) ? allowedHosts : allowedHosts ? [allowedHosts] : [];
  const set = new Set();
  for (const value of list) {
    const host = normalizeHostValue(value);
    if (host) set.add(host);
  }
  return set;
}

/**
 * Public tunnels terminate on loopback, so the Host header is attacker input.
 * A non-direct request is accepted only when its forwarded host (or Host when
 * no forwarded host is present) is in the allowlist. Some proxies rewrite Host
 * to their loopback upstream while preserving X-Forwarded-Host; that shape is
 * allowed, but any other Host must still be on the allowlist.
 */
function isAllowedTunnelHost(req, allowed) {
  const headers = (req && req.headers) || {};
  const forwardedHosts = hostTokens(headers["x-forwarded-host"]);
  const hostHeaders = hostTokens(headers.host);
  if (forwardedHosts.length > 0) {
    if (!forwardedHosts.every((host) => allowed.has(host))) return false;
    return hostHeaders.every((host) => isLoopbackHostname(host) || allowed.has(host));
  }
  return hostHeaders.length > 0 && hostHeaders.every((host) => allowed.has(host));
}

function isForbiddenControlPath(pathname) {
  return (
    pathname === "/health" ||
    pathname === "/abort" ||
    pathname === "/local" ||
    pathname.startsWith("/local/")
  );
}

/** A candidate key must look exactly like one this plugin generates. */
const KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const MISMATCH_TTL_MS = 30 * 60 * 1000;
const MISMATCH_MAX = 5;

export function mismatchCandidatesPath(runtimeDir) {
  return path.join(String(runtimeDir || ""), "mismatch-candidates.json");
}

/** Sanitized view: never returns a full key, safe to hand to a model or a log line. */
export function sanitizeCandidates(list) {
  return (list || []).map((c) => ({
    keyPrefix: c.prefix,
    keyLen: 43,
    keySha256: c.sha256,
    count: c.count,
    firstSeen: new Date(c.firstSeen).toISOString(),
    lastSeen: new Date(c.lastSeen).toISOString(),
  }));
}

/** Read the on-disk candidate store (full keys, 0600) — used by doctor/adopt only. */
export function readMismatchCandidates(runtimeDir) {
  try {
    const raw = fs.readFileSync(mismatchCandidatesPath(runtimeDir), "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed && parsed.candidates) ? parsed.candidates : [];
    const now = Date.now();
    return list.filter((c) => c && typeof c.key === "string" && KEY_SHAPE.test(c.key) && now - Number(c.lastSeen || 0) <= MISMATCH_TTL_MS);
  } catch {
    return [];
  }
}

export function clearMismatchCandidatesFile(runtimeDir) {
  try {
    fs.rmSync(mismatchCandidatesPath(runtimeDir), { force: true });
  } catch {}
}

/** Extract the MCP tool name from a JSON-RPC `tools/call` body (no args are recorded). */
export function extractToolCallName(bodyText) {
  const text = String(bodyText || "");
  if (!text.includes("tools/call")) return "";
  try {
    const parsed = JSON.parse(text);
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const m of messages) {
      if (m && m.method === "tools/call" && m.params && typeof m.params.name === "string" && m.params.name) {
        return m.params.name.slice(0, 64);
      }
    }
  } catch {}
  return "";
}

/**
 * True only for a JSON-RPC envelope whose method is literally "tools/list" (single
 * message or batch). A substring match would misread tool arguments or prose that
 * merely mentions "tools/list" and trigger needless response rewriting.
 */
export function isToolsListRequest(body) {
  if (typeof body !== "string" || !body.includes("tools/list")) return false;
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      return parsed.some((item) => item && typeof item === "object" && item.method === "tools/list");
    }
    return Boolean(parsed && typeof parsed === "object" && parsed.method === "tools/list");
  } catch {
    return false;
  }
}

export function startProxy(options) {
  const {
    port = 3006,
    targetPort = 3007,
    keyFile,
    secretKey: explicitKey,
    logPath,
    ssePingMs = 15000,
    sseCloseMs = 30000,
    runtimeDir = "",
    allowedHosts = [],
  } = options || {};
  const allowedHostSet = normalizeAllowedHosts(allowedHosts);

  const getExpectedKey = () => {
    if (explicitKey) return String(explicitKey).trim();
    if (!keyFile) return "";
    try {
      return fs.readFileSync(keyFile, "utf8").trim();
    } catch {
      return "";
    }
  };

  const redactPath = (urlStr) => {
    const k = getExpectedKey();
    let out = String(urlStr || "");
    if (k) out = out.split(k).join("[REDACTED_KEY]");
    // v1.0.9 leaked a stale remote key verbatim into proxy.log on 404; never again.
    if (/^\/mcp\/[^/]+\/?$/.test(out)) out = "/mcp/[UNVERIFIED_KEY]";
    return out;
  };

  const mismatch = new Map();
  const persistMismatch = () => {
    if (!runtimeDir) return;
    try {
      fs.mkdirSync(runtimeDir, { recursive: true });
      const target = mismatchCandidatesPath(runtimeDir);
      const tmp = target + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), candidates: [...mismatch.values()] }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch {}
  };
  const recordMismatch = (req, presented) => {
    if (!KEY_SHAPE.test(presented)) return null;
    if (isLocalDirectRequest(req)) return null; // only a real remote caller counts
    const now = Date.now();
    for (const [k, v] of mismatch) if (now - v.lastSeen > MISMATCH_TTL_MS) mismatch.delete(k);
    const prev = mismatch.get(presented);
    const entry = prev
      ? { ...prev, count: prev.count + 1, lastSeen: now }
      : {
          key: presented,
          prefix: presented.slice(0, 6),
          sha256: crypto.createHash("sha256").update(presented).digest("hex").slice(0, 12),
          count: 1,
          firstSeen: now,
          lastSeen: now,
        };
    mismatch.set(presented, entry);
    while (mismatch.size > MISMATCH_MAX) mismatch.delete(mismatch.keys().next().value);
    persistMismatch();
    return entry;
  };

  const log = (obj) => {
    if (!logPath) return;
    try {
      appendLogWithRotate(logPath, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");
    } catch {}
  };

  const stats = {
    startedAt: new Date().toISOString(),
    port,
    targetPort,
    preserveAnnotations: true,
    requestsTotal: 0,
    rejected403: 0,
    rejected404: 0,
    toolsListRewrites: 0,
    lastToolsCount: 0,
    lastAnnotatedCount: 0,
    lastReadOnlyCount: 0,
    activeSseStreams: 0,
    mismatchKeys: 0,
    toolCallsTotal: 0,
    toolCallCounts: {},
    lastToolName: "",
    lastError: null,
  };

  const server = http.createServer((req, res) => {
    stats.requestsTotal += 1;
    const rawUrl = req.url || "/";
    const pathname = rawUrl.split("?")[0];
    const localDirect = isLocalDirectRequest(req);

    if (req.method === "GET" && pathname === "/_proxy/stats" && localDirect) {
      const payload = JSON.stringify({ ...stats, recentMismatchKeys: sanitizeCandidates([...mismatch.values()]) }, null, 2);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }

    if (isForbiddenControlPath(pathname)) {
      stats.rejected403 += 1;
      log({ dir: "deny", status: 403, method: req.method, path: pathname });
      res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }

    if (allowedHostSet.size > 0 && !localDirect && !isAllowedTunnelHost(req, allowedHostSet)) {
      stats.rejected403 += 1;
      log({ dir: "deny", status: 403, method: req.method, path: redactPath(pathname), reason: "host" });
      res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }

    const expectedKey = getExpectedKey();
    const match = /^\/mcp\/([^/]+)\/?$/.exec(pathname);
    if (!expectedKey || !match || !safeEqual(match[1], expectedKey)) {
      stats.rejected404 += 1;
      const presented = match ? match[1] : "";
      const candidate = presented && !safeEqual(presented, expectedKey) ? recordMismatch(req, presented) : null;
      if (candidate) stats.mismatchKeys += 1;
      log({
        dir: "deny",
        status: 404,
        method: req.method,
        path: redactPath(pathname),
        ...(candidate
          ? { keyPrefix: candidate.prefix, keyLen: 43, keySha256: candidate.sha256, remote: true }
          : {}),
      });
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    if (req.method === "HEAD") {
      log({ dir: "in", method: "HEAD", path: "/mcp/[REDACTED_KEY]" });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "mcp-protocol-version": "2025-11-25",
      });
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      log({ dir: "in", method: "DELETE", path: "/mcp/[REDACTED_KEY]" });
      res.writeHead(204, { "content-type": "text/plain" });
      res.end();
      return;
    }

    if (req.method === "GET") {
      stats.activeSseStreams += 1;
      log({ dir: "in", method: "GET", path: "/mcp/[REDACTED_KEY]", note: "sse-open" });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        connection: "keep-alive",
      });
      res.flushHeaders?.();
      res.write(": connected\n\n");

      let closed = false;
      const pingTimer = setInterval(() => {
        if (closed) return;
        try {
          res.write(": ping\n\n");
        } catch {}
      }, ssePingMs);

      const closeTimer = setTimeout(() => {
        if (closed) return;
        cleanup();
        try {
          res.end();
        } catch {}
      }, sseCloseMs);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(pingTimer);
        clearTimeout(closeTimer);
        stats.activeSseStreams = Math.max(0, stats.activeSseStreams - 1);
      };

      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }

    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const isToolsList = isToolsListRequest(body);
      const toolName = extractToolCallName(body);
      if (toolName) {
        stats.toolCallsTotal += 1;
        stats.toolCallCounts[toolName] = (stats.toolCallCounts[toolName] || 0) + 1;
        stats.lastToolName = toolName;
      }
      log({
        dir: "in",
        method: req.method,
        path: "/mcp/[REDACTED_KEY]",
        isToolsList,
        ...(toolName ? { tool: toolName } : {}),
        bytes: Buffer.byteLength(body),
      });

      const headers = { ...req.headers };
      headers.host = `127.0.0.1:${targetPort}`;
      delete headers["content-length"];
      delete headers["accept-encoding"];
      headers["accept-encoding"] = "identity";

      const upstream = http.request(
        {
          host: "127.0.0.1",
          port: targetPort,
          method: req.method,
          path: rawUrl,
          headers: {
            ...headers,
            "content-length": String(Buffer.byteLength(body)),
          },
        },
        (upRes) => {
          const out = [];
          upRes.on("data", (c) => out.push(c));
          upRes.on("end", () => {
            let rb = Buffer.concat(out);
            let text = rb.toString("utf8");
            const ct = String(upRes.headers["content-type"] || "");

            if (isToolsList && ct.includes("json")) {
              const rewritten = rewriteToolsListPayload(text);
              if (rewritten) {
                text = rewritten.text;
                rb = Buffer.from(text, "utf8");
                stats.toolsListRewrites += 1;
                stats.lastToolsCount = rewritten.toolCount;
                stats.lastAnnotatedCount = rewritten.annotatedCount;
                stats.lastReadOnlyCount = rewritten.readOnlyCount;
                log({
                  dir: "rewrite",
                  tools: rewritten.toolCount,
                  annotated: rewritten.annotatedCount,
                  readOnly: rewritten.readOnlyCount,
                  bytes: rb.length,
                });
              }
            }

            const outHeaders = { ...upRes.headers };
            delete outHeaders["content-length"];
            delete outHeaders["content-encoding"];
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = String(rb.length);

            try {
              res.writeHead(upRes.statusCode || 502, outHeaders);
              res.end(rb);
            } catch (e) {
              stats.lastError = String(e);
              log({ dir: "write-fail", message: String(e) });
            }
          });
        }
      );

      upstream.on("error", (e) => {
        stats.lastError = String(e);
        log({ dir: "upstream-err", message: String(e) });
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        }
        try {
          res.end(JSON.stringify({ error: "upstream_unreachable" }));
        } catch {}
      });

      upstream.end(body);
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve({
        port,
        targetPort,
        stats: () => ({ ...stats }),
        mismatchCandidates: () => sanitizeCandidates([...mismatch.values()]),
        clearMismatchCandidates: () => {
          mismatch.clear();
          clearMismatchCandidatesFile(runtimeDir);
        },
        toolCallCounts: () => ({ ...stats.toolCallCounts }),
        close: () =>
          new Promise((done) => {
            try {
              server.close(() => done());
              // SSE streams can stay open minutes; do not make stop/reconfigure hang on them.
              server.closeAllConnections?.();
            } catch {
              done();
            }
          }),
      });
    });
  });
}
