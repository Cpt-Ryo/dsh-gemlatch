// Conversation addressing for delegate calls. No third-party dependencies.
// Strictly scoped to https://gemini.google.com/app/<id>; nothing here sends
// to a conversation or navigates an existing human tab.
import fs from "node:fs";
import path from "node:path";
import { listCdpTargets, openCdpTarget } from "./cdp.mjs";

export const GEMINI_CONVERSATION_HOST = "gemini.google.com";
export const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
export const DELEGATE_SESSION_REL = path.join(".mcp-trash", "delegate-session.json");

// Accept only an id-bearing Gemini chat URL. /u/<n>/app/<id> is accepted and
// normalized to the canonical /app/<id>; queries and fragments are dropped.
export function normalizeGeminiConversationUrl(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== GEMINI_CONVERSATION_HOST) return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  let id = "";
  if (segments.length === 2 && segments[0] === "app") id = segments[1];
  else if (segments.length === 4 && segments[0] === "u" && /^\d+$/.test(segments[1]) && segments[2] === "app") id = segments[3];
  else return null;
  if (!CONVERSATION_ID_RE.test(id)) return null;
  return "https://" + GEMINI_CONVERSATION_HOST + "/app/" + id;
}

// Human-visible title without the browser's product suffix.
export function conversationTitleLabel(raw) {
  if (typeof raw !== "string") return "";
  return raw.normalize("NFKC").replace(/\u00a0/g, " ").trim()
    .replace(/\s*[-–—|]\s*(?:Google\s+)?Gemini\s*$/iu, "").replace(/\s+/g, " ").trim();
}

export function normalizeConversationTitle(raw) {
  return conversationTitleLabel(raw).toLowerCase();
}

// Only real, URL-addressable Gemini pages are candidates.
export function listOpenConversations(targets) {
  const out = [];
  const seen = new Set();
  for (const t of Array.isArray(targets) ? targets : []) {
    if (!t || t.type !== "page") continue;
    const canonicalUrl = normalizeGeminiConversationUrl(t.url);
    if (!canonicalUrl || seen.has(canonicalUrl)) continue;
    seen.add(canonicalUrl);
    out.push({ id: t.id || "", url: t.url, canonicalUrl, title: conversationTitleLabel(t.title) });
  }
  return out;
}

// Exact title match after Unicode/whitespace/case normalization. Zero matches
// or two different conversations with the same title are errors, never a guess.
export function selectConversationByTitle(targets, selector) {
  const open = listOpenConversations(targets);
  const wanted = normalizeConversationTitle(selector);
  if (!wanted) {
    return { ok: false, code: "invalid_conversation_title", message: "conversation must be a non-empty conversation title or Gemini chat URL.", candidates: open.map(({ title, url }) => ({ title, url })) };
  }
  const matches = open.filter((t) => normalizeConversationTitle(t.title) === wanted);
  if (matches.length === 0) {
    return { ok: false, code: "conversation_not_found", message: "No open Gemini tab matches conversation title '" + selector + "'. Open that conversation or pass its full https://gemini.google.com/app/<id> URL.", candidates: open.map(({ title, url }) => ({ title, url })) };
  }
  if (matches.length > 1) {
    return { ok: false, code: "conversation_ambiguous", message: "More than one open Gemini conversation matches title '" + selector + "'. Specify the full chat URL instead.", candidates: matches.map(({ title, url }) => ({ title, url })) };
  }
  const hit = matches[0];
  return { ok: true, matchedBy: "title", url: hit.url, canonicalUrl: hit.canonicalUrl, id: hit.id, title: hit.title };
}

// Resolve an explicit request, or the saved chat_url when continuing. A title
// still needs selectConversationByTitle against live tabs.
export function planConversationTarget({ conversation, savedSession } = {}) {
  if (conversation !== undefined) {
    if (typeof conversation !== "string" || !conversation.trim()) {
      return { ok: false, code: "invalid_conversation", message: "conversation must be a non-empty conversation title or https://gemini.google.com/app/<id> URL." };
    }
    const text = conversation.trim();
    const urlLike = text.includes("://") || /^(?:gemini\.google\.com(?:\/|$)|\/\/)/i.test(text);
    if (urlLike) {
      const canonicalUrl = normalizeGeminiConversationUrl(text);
      if (!canonicalUrl) return { ok: false, code: "invalid_conversation_url", message: "conversation URL must be an https://gemini.google.com/app/<id> conversation URL (no other origins)." };
      return { ok: true, matchedBy: "url", url: canonicalUrl, canonicalUrl };
    }
    return { ok: true, matchedBy: "title", title: text, needsTitleMatch: true };
  }
  const canonicalUrl = normalizeGeminiConversationUrl(savedSession && savedSession.chat_url);
  if (!canonicalUrl) {
    return { ok: false, code: "no_saved_conversation", message: "No saved Gemini conversation was found to continue. Pass conversation=<open tab title or https://gemini.google.com/app/<id> URL>, or start a new chat with mode='new'." };
  }
  return { ok: true, matchedBy: "saved", url: canonicalUrl, canonicalUrl };
}

// The upstream CLI reads its pointer relative to its own working directory.
// Allow the DSH cwd and configured workspace; never scan beyond these paths.
export function readSavedDelegateSession({ cwd, workspace } = {}) {
  const files = [];
  if (typeof cwd === "string" && cwd) files.push(path.join(path.resolve(cwd), DELEGATE_SESSION_REL));
  if (typeof workspace === "string" && workspace) files.push(path.join(path.resolve(workspace), DELEGATE_SESSION_REL));
  const seen = new Set();
  for (const file of files) {
    const key = path.resolve(file).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const session = JSON.parse(fs.readFileSync(file, "utf8"));
      if (session && typeof session === "object" && !Array.isArray(session)) return { session, path: path.resolve(file) };
    } catch {
      // missing or invalid pointer: try the next candidate
    }
  }
  return null;
}


// Reuse an open tab at the exact canonical conversation URL; otherwise open a
// new tab. The openTarget/listTargets seams are injectable for unit tests.
export async function ensureConversationTab(plan, { port, listTargets = listCdpTargets, openTarget = openCdpTarget } = {}) {
  const wanted = normalizeGeminiConversationUrl(typeof plan === "string" ? plan : plan && plan.url);
  if (!wanted) return { ok: false, code: "invalid_conversation_url", message: "Invalid Gemini conversation URL." };
  let targets = [];
  try { targets = await listTargets(port); } catch { targets = []; }
  const existing = (Array.isArray(targets) ? targets : []).find((t) => t && t.type === "page" && normalizeGeminiConversationUrl(t.url) === wanted);
  if (existing) {
    return { ok: true, created: false, url: existing.url, canonicalUrl: wanted, id: existing.id || "", title: conversationTitleLabel(existing.title), target: existing };
  }
  let opened = null;
  try { opened = await openTarget(port, wanted); } catch { opened = null; }
  if (!opened) {
    return { ok: false, code: "cdp_unavailable", message: "The target conversation is not open and browser CDP could not open a new tab for it." };
  }
  let after = [];
  try { const again = await listTargets(port); after = Array.isArray(again) ? again : []; } catch { after = []; }
  const live = after.find((t) => t && t.id === opened.id) || after.find((t) => t && normalizeGeminiConversationUrl(t.url) === wanted) || opened;
  return { ok: true, created: true, url: normalizeGeminiConversationUrl(live.url) || wanted, canonicalUrl: wanted, id: live.id || opened.id || "", title: conversationTitleLabel(live.title || opened.title), target: live };
}
