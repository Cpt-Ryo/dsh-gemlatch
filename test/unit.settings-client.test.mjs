import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { HEALTH_CARD_ORDER } from "../lib/health-aggregator.mjs";
import { settingsSchema, DEFAULT_CONFIG_VALUES } from "../lib/settings-service.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.resolve(here, "..", "client.js");
const source = fs.readFileSync(clientPath, "utf8");

function loadFactory() {
  let captured = null;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: Object.assign({}, props || {}, { children: children.length <= 1 ? children[0] : children }) }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
  };
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { captured = definition; } } },
    console,
    fetch: () => { throw new Error("fetch must not run during module load"); },
  };
  vm.runInNewContext(source, sandbox, { filename: clientPath });
  assert.ok(captured, "client module must register with the DSH module loader");
  assert.equal(captured.id, "dsh-gemlatch");
  const plugin = captured.factory((id) => {
    assert.equal(id, "react", "the client module only requires public React");
    return React;
  });
  return { plugin, React };
}

function captureSlots() {
  const registrations = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(name, callback) { injected.push(name); return callback(); },
      register(options, component) { registrations.push({ options, component }); return () => {}; },
    },
  };
  return { ctx, registrations, injected };
}

test("client registers dedicated settings section, matching icon and legacy plugin row", () => {
  const { plugin } = loadFactory();
  assert.equal(plugin.name, "dsh-gemlatch-client");
  assert.deepEqual(Array.from(plugin.inject), ["slots"]);
  const { ctx, registrations, injected } = captureSlots();
  plugin.apply(ctx);
  assert.deepEqual(injected, ["conversation.input.overlay", "plugins.row.config", "settings.section", "settings.section.icon"]);
  const section = registrations.find((r) => r.options.name === "settings.section");
  const icon = registrations.find((r) => r.options.name === "settings.section.icon");
  const legacy = registrations.find((r) => r.options.name === "plugins.row.config");
  assert.ok(section && icon && legacy);
  assert.equal(section.options.id, "gemlatch");
  assert.equal(section.options.label, "GemLatch");
  assert.equal(icon.options.id, section.options.id, "icon must address the section by the same id");
  assert.equal(legacy.options.key, "dsh-gemlatch#dsh-gemlatch");
  assert.equal(typeof section.component, "function");
  assert.equal(typeof icon.component, "function");
  assert.equal(typeof legacy.component, "function");
  const legacySummary = legacy.component({ view: "summary" });
  assert.match(String(legacySummary.props.children), /设置页/);
});

test("client uses authenticated relative routes and does not inject raw HTML or read secrets", () => {
  assert.match(source, /API_PREFIX = "\/api\/plugins\/dsh-gemlatch"/);
  assert.match(source, /credentials: "same-origin"/);
  assert.match(source, /\/state/);
  assert.match(source, /\/health\?mode=/);
  assert.match(source, /\/config/);
  for (const token of ["ok", "degraded", "fail", "idle", "unknown"]) assert.match(source, new RegExp("\\b" + token + "\\b"));
  assert.deepEqual(Array.from(HEALTH_CARD_ORDER), ["setup_stage", "gateway", "proxy", "tunnel", "browser_cdp", "gemini_web", "key_consistency", "approval_watchdog"]);
  assert.match(source, /healthItems\.map/);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML\s*=|document\.cookie|localStorage|sessionStorage/);
  assert.doesNotMatch(source, /secret\.key|readFile|require\(["\x27]node:/);
  assert.match(source, /visibilitychange/);
  assert.match(source, /function adoptLatest/);
  assert.match(source, /revision_conflict/);
  assert.match(source, /validation_error/);
  assert.match(source, /gl-confirm/);
  assert.match(source, /function undoDraft/);
  assert.match(source, /data-testid": "gl-only-dirty"/);
  // The host dark theme has a near-white primary fill, so its official dark-text token is required.
  const primaryRule = source.slice(source.indexOf(".gl-btnPrimary {"), source.indexOf(".gl-btnPrimary {") + 360);
  assert.match(primaryRule, /background: var\(--dsw-alias-button-primary-fill/);
  assert.match(primaryRule, /color: var\(--dsw-alias-label-primary-foreground/);
  assert.doesNotMatch(source, /--dsw-alias-label-on-color/);
  // After a fresh plugin start the stack may already be owned; do not label that state "not applied".
  assert.match(source, /idle: "本次启动后尚无保存操作"/);
  assert.doesNotMatch(source, /idle: "尚未应用"/);
  const switchRule = source.slice(source.indexOf(".gl-switch {"), source.indexOf(".gl-switch {") + 1450);
  assert.match(switchRule, /width: 32px; height: 18px;/);
  assert.match(switchRule, /background: var\(--dpt-brand, var\(--dsw-alias-link, #3370ff\)\)/);
  assert.match(switchRule, /border: 0; border-radius: 999px/);
  assert.match(switchRule, /top: 2px; left: 2px/);
  assert.match(switchRule, /transform: translateX\(14px\)/);
  assert.match(source, /actions\.submit\(\)/);
  assert.match(source, /scoped\.uiWorkspace/);
  assert.doesNotMatch(source, /location\.href|window\.open\(|dispatchEvent\(new KeyboardEvent|simulate/);
});

function loadStatefulPlugin(options = {}) {
  let captured = null;
  let slots = [];
  let cursor = 0;
  const effects = [];
  const timers = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: Object.assign({}, props || {}, { children: children.length <= 1 ? children[0] : children }) }),
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: typeof initial === "function" ? initial() : initial };
      const slot = slots[index];
      return [slot.value, (next) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index];
    },
    useMemo(fn) { return fn(); },
    useEffect(fn, deps) { effects.push({ fn, deps }); },
  };
  const intervals = [];
  const sandbox = {
    window: {
      __ModuleLoader__: { load(definition) { captured = definition; } },
      setInterval(fn, ms) { const interval = { fn, ms, cleared: false }; intervals.push(interval); return interval; },
      clearInterval(handle) { if (handle) handle.cleared = true; },
    },
    console,
    fetch: options.fetch || (() => { throw new Error("fetch must not run in the pure render harness"); }),
    setTimeout(fn, ms) { const timer = { fn, ms, cancelled: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cancelled = true; },
  };
  vm.runInNewContext(source, sandbox, { filename: clientPath });
  const plugin = captured.factory((id) => { assert.equal(id, "react"); return React; });
  const { ctx, registrations } = captureSlots();
  if (options.workspaceApi) {
    ctx.inject = (names, callback) => {
      assert.deepEqual(Array.from(names), ["uiWorkspace"]);
      callback({
        uiWorkspace: options.workspaceApi,
        effect(fn) { const cleanup = fn(); if (options.disposals) options.disposals.push(cleanup); return cleanup; },
      });
    };
  }
  plugin.apply(ctx);
  const section = registrations.find((entry) => entry.options.name === "settings.section");
  return {
    render() { cursor = 0; return section.component({}); },
    slots, effects, timers, intervals, sandbox, registrations,
    coordinator() { return registrations.find((entry) => entry.options.name === "conversation.input.overlay").component; },
    runLatestEffect() { return effects[effects.length - 1].fn(); },
  };
}
function walkTree(node, visit) {
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (Array.isArray(node)) { for (const child of node) walkTree(child, visit); return; }
  if (typeof node !== "object") return;
  visit(node);
  if (node.props) walkTree(node.props.children, visit);
}

function treeNode(tree, predicate) {
  let found = null;
  walkTree(tree, (node) => { if (!found && predicate(node)) found = node; });
  return found;
}

function treeText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(treeText).join("");
  if (node && node.props) return treeText(node.props.children);
  return "";
}

test("provider visibility switches hide fields without discarding hidden drafts", () => {
  const { render, slots } = loadStatefulPlugin();
  render();
  const schemaMeta = settingsSchema();
  const cfg = { ...DEFAULT_CONFIG_VALUES, tunnelProvider: "tailscale", enableTunnel: true, workspace: "D:\\Work\\test", hostname: "legacy.example.com" };
  const health = { overall: "ok", items: [], checkedAt: new Date().toISOString() };
  const server = { ok: true, writable: true, revision: "sha256-test", schemaMeta, config: cfg, effective: { ...cfg, effectiveTunnelProvider: "tailscale", autoTunnelProvider: "tailscale" }, defaults: DEFAULT_CONFIG_VALUES, applyState: { status: "applied" }, health, downloads: [], generatedAt: health.checkedAt };
  slots[0].value = server; slots[1].value = health; slots[2].value = []; slots[3].value = false; slots[5].value = Date.now(); slots[21].value = Date.now();
  let tree = render();
  const field = (key) => treeNode(tree, (node) => node.props && node.props["data-field"] === key);
  const control = (key) => treeNode(tree, (node) => node.props && node.props["data-testid"] === "gl-field-" + key);
  assert.ok(field("tailscalePort"), "explicit Tailscale shows its Funnel port field");
  assert.equal(field("hostname"), null, "an explicit Tailscale setting hides Cloudflare-only fields even if a legacy hostname is stored");
  assert.equal(control("tunnelProvider").props.value, "tailscale");
  control("tunnelProvider").props.onChange({ target: { value: "cloudflare" } });
  tree = render();
  assert.ok(field("hostname"), "choosing Cloudflare in the draft reveals its hostname input");
  assert.equal(field("tailscalePort"), null, "Tailscale-only fields hide when Cloudflare is selected");
  control("hostname").props.onChange({ target: { value: "draft-only.example.com" } });
  tree = render();
  control("tunnelProvider").props.onChange({ target: { value: "tailscale" } });
  tree = render();
  assert.equal(field("hostname"), null, "switching back hides the Cloudflare field again");
  assert.ok(field("tailscalePort"));
  assert.equal(slots[9].value.hostname, "draft-only.example.com", "the hidden field remains in the draft");
  assert.equal(Object.hasOwn(slots[9].value, "tunnelProvider"), false, "switching back to the saved provider removes only that field from the diff map");
  assert.equal(server.config.hostname, "legacy.example.com", "editing the draft never mutates the saved server config");
  assert.match(treeText(treeNode(tree, (node) => node.props && node.props["data-testid"] === "gl-dirty-count")), /已修改 1 项/);
});

test("boolean settings render as a compact switch with an accessible label and blue checked rail", () => {
  const { render, slots } = loadStatefulPlugin();
  render();
  const schemaMeta = settingsSchema();
  const cfg = { ...DEFAULT_CONFIG_VALUES, workspace: "D:/Work/test" };
  const now = new Date().toISOString();
  const health = { overall: "ok", items: [], checkedAt: now };
  const server = { ok: true, version: "1.1.0", writable: true, revision: "sha256-switch", schemaMeta, config: cfg, effective: cfg, defaults: DEFAULT_CONFIG_VALUES, applyState: { status: "idle" }, health, downloads: [], onboarding: { needsSetup: false, skillAvailable: true }, generatedAt: now };
  slots[0].value = server; slots[1].value = health; slots[3].value = false; slots[5].value = now; slots[21].value = now;
  let tree = render();
  const findSwitch = () => treeNode(tree, (node) => node.props && node.props["data-testid"] === "gl-field-autoApproveCards");
  const expectedLabel = schemaMeta.fields.find((f) => f.key === "autoApproveCards").label;
  let sw = findSwitch();
  assert.ok(sw, "the real switch control must exist");
  assert.equal(sw.type, "button");
  assert.equal(sw.props.type, "button");
  assert.equal(sw.props.role, "switch");
  assert.equal(sw.props["aria-checked"], false);
  assert.equal(sw.props["aria-label"], expectedLabel);
  assert.equal(sw.props.title, expectedLabel);
  assert.ok(sw.props["aria-describedby"].includes("gl-help-autoApproveCards"));
  assert.equal(sw.props.disabled, false);
  assert.ok(!Array.isArray(sw.props.children), "the switch has one visual knob, not a text label");
  assert.equal(sw.props.children.type, "span");
  assert.equal(sw.props.children.props.className, "gl-switchKnob");
  assert.equal(sw.props.children.props["aria-hidden"], "true");
  assert.equal(treeText(sw), "", "no visible on/off wording is nested inside the compact switch");
  sw.props.onClick();
  tree = render();
  sw = findSwitch();
  assert.equal(sw.props["aria-checked"], true);
  assert.equal(slots[9].value.autoApproveCards, true, "clicking still writes only the draft through the existing save path");
  sw.props.onClick();
  tree = render();
  assert.equal(findSwitch().props["aria-checked"], false);
  assert.equal(Object.hasOwn(slots[9].value, "autoApproveCards"), false, "toggling back to the saved value removes the draft entry");
  const css = source.slice(source.indexOf(".gl-switch {"), source.indexOf(".gl-switch {") + 1350);
  assert.match(css, /width: 32px; height: 18px; min-height: 18px; padding: 0;/);
  assert.match(css, /border-radius: 999px/);
  assert.match(css, /background: var\(--dsw-alias-border-l2, #cfd5df\)/);
  assert.match(css, /background: #fff/);
  assert.match(css, /width: 14px; height: 14px/);
  assert.match(css, /background: var\(--dpt-brand, var\(--dsw-alias-link, #3370ff\)\)/);
  assert.match(css, /border: 0; border-radius: 999px/);
  assert.match(css, /transform: translateX\(14px\)/);
  assert.match(source, /prefers-reduced-motion: reduce/);
});

function onboardingHarness(onboarding, workspaceApi) {
  const h = loadStatefulPlugin(workspaceApi ? { workspaceApi } : {});
  h.render();
  const now = new Date().toISOString();
  const schemaMeta = settingsSchema();
  const cfg = { ...DEFAULT_CONFIG_VALUES, workspace: "D:/Work/test", tunnelProvider: "tailscale" };
  const health = { overall: "fail", checkedAt: now, items: [{ id: "setup_stage", title: "初始配置", status: onboarding.needsSetup ? "fail" : "ok", summary: "initial setup stage", metrics: { stage: onboarding.stage || "ready", provider: "tailscale" }, checkedAt: now }] };
  const server = { ok: true, version: "1.1.0", writable: true, revision: "sha256-onboarding", schemaMeta, config: cfg, effective: cfg, defaults: DEFAULT_CONFIG_VALUES, applyState: { status: "idle" }, health, downloads: [], onboarding, generatedAt: now };
  h.slots[0].value = server; h.slots[1].value = health; h.slots[3].value = false; h.slots[5].value = now; h.slots[21].value = now;
  return { ...h, renderPage() { return h.render(); } };
}

test("onboarding card appears only for confirmed incomplete setup and respects skill availability", () => {
  const find = (tree, id) => treeNode(tree, (node) => node.props && node.props["data-testid"] === id);
  for (const onboarding of [
    { needsSetup: false, stage: "ready", skillAvailable: true, skillName: "gemlatch-setup", summary: "已就绪" },
    { needsSetup: null, stage: "unknown", skillAvailable: true, skillName: "gemlatch-setup", summary: "未知" },
    { needsSetup: null, skillAvailable: false },
  ]) {
    const h = onboardingHarness(onboarding, { startSession() { throw new Error("must not be called for hidden onboarding"); } });
    const tree = h.renderPage();
    assert.equal(find(tree, "gl-onboarding-banner"), null);
    assert.equal(find(tree, "gl-start-setup-skill"), null);
  }
  const h = onboardingHarness({ needsSetup: true, stage: "tailscale_login", provider: "tailscale", skillAvailable: true, skillName: "gemlatch-setup", summary: "需要在官方客户端完成登录" }, { startSession() { throw new Error("not clicked"); } });
  let tree = h.renderPage();
  assert.ok(find(tree, "gl-onboarding-banner"));
  assert.ok(find(tree, "gl-health-grid"), "the onboarding card and existing health overview coexist");
  assert.match(treeText(find(tree, "gl-onboarding-summary")), /需要在官方客户端完成登录/);
  assert.doesNotMatch(treeText(find(tree, "gl-onboarding-summary")), /。。/);
  assert.match(treeText(find(tree, "gl-onboarding-summary")), /登录。完整的公网地址/);
  assert.match(treeText(find(tree, "gl-onboarding-banner")), /Tailscale/);
  assert.equal(find(tree, "gl-start-setup-skill").props.disabled, false);
  assert.match(treeText(find(tree, "gl-onboarding-skill-state")), /gemlatch-setup/);

  const unavailable = onboardingHarness({ needsSetup: true, stage: "assets", skillAvailable: false, skillName: "gemlatch-setup", summary: "缺少资产" }, null);
  tree = unavailable.renderPage();
  assert.ok(find(tree, "gl-onboarding-banner"));
  assert.equal(find(tree, "gl-start-setup-skill").props.disabled, true);
  assert.match(treeText(find(tree, "gl-onboarding-skill-state")), /未加载/);
});

test("the onboarding button starts one real new-session request without overwriting an existing draft", () => {
  const calls = [];
  const workspaceApi = { startSession(...args) { calls.push(args); } };
  const h = onboardingHarness({ needsSetup: true, stage: "set_workspace", skillAvailable: true, skillName: "gemlatch-setup", summary: "请选择工作区" }, workspaceApi);
  let tree = h.renderPage();
  let button = treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-start-setup-skill");
  button.props.onClick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], undefined);
  assert.equal(calls[0][1].whenDraftExists, "keep");
  assert.match(calls[0][1].prompt, /^\/gemlatch-setup 请引导我完成 GemLatch 初次配置（会话标识: [0-9a-f]{8}）$/);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 15000);
  tree = h.renderPage();
  button = treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-start-setup-skill");
  assert.equal(button.props.disabled, true, "the button reports that it is launching");
  assert.match(treeText(button), /正在打开新会话/);
  button.props.onClick();
  assert.equal(calls.length, 1, "a second click while the request is pending never starts another session");
});

test("without a workspace API the onboarding button degrades to a manual slash-command hint", () => {
  const h = onboardingHarness({ needsSetup: true, stage: "assets", skillAvailable: true, skillName: "gemlatch-setup", summary: "缺少资产" }, null);
  let tree = h.renderPage();
  const button = treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-start-setup-skill");
  button.props.onClick();
  assert.equal(h.timers.length, 0, "no pending auto-submit is left behind");
  tree = h.renderPage();
  const notice = treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-setup-launch-notice");
  assert.ok(notice);
  assert.match(treeText(notice), /\/gemlatch-setup/);
  assert.match(treeText(notice), /按 Enter/);
  assert.equal(treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-start-setup-skill").props.disabled, false);
});

test("the new-session coordinator submits only the exact untouched disposable prompt and never retries", () => {
  const calls = [];
  const h = onboardingHarness({ needsSetup: true, stage: "assets", skillAvailable: true, skillName: "gemlatch-setup" }, { startSession(...args) { calls.push(args); } });
  let tree = h.renderPage();
  treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-start-setup-skill").props.onClick();
  const prompt = calls[0][1].prompt;
  const coordinator = h.coordinator();
  const actions = { submitted: 0, submit() { this.submitted += 1; if (this.submitted === 1) throw new Error("submission threw after accepting"); } };
  const run = (state) => {
    coordinator({ useInput(selector) { return selector(state); }, inputActions: actions });
    return h.runLatestEffect();
  };
  run({ draft: "用户正在写的内容", phase: "plain", attachmentIds: [] });
  assert.equal(actions.submitted, 0, "a human draft is untouched");
  run({ draft: prompt, phase: "plain", attachmentIds: ["receipt-1"] });
  assert.equal(actions.submitted, 0, "drafts with attachments are untouched");
  run({ draft: prompt, phase: "sending", attachmentIds: [] });
  assert.equal(actions.submitted, 0, "busy inputs are left alone");
  assert.equal(h.timers[0].cancelled, false);
  run({ draft: prompt, phase: "plain", attachmentIds: [] });
  assert.equal(actions.submitted, 1, "the exact generated prompt alone is submitted");
  assert.equal(h.timers[0].cancelled, true);
  run({ draft: prompt, phase: "plain", attachmentIds: [] });
  assert.equal(actions.submitted, 1, "a rerender or StrictMode replay cannot submit twice; a throw is not retried");

  // A fresh request expires through its own timer rather than submitting a late draft.
  h.renderPage();
  tree = h.renderPage();
  treeNode(tree, (n) => n.props && n.props["data-testid"] === "gl-start-setup-skill").props.onClick();
  assert.equal(calls.length, 2);
  const secondPrompt = calls[1][1].prompt;
  assert.notEqual(secondPrompt, prompt, "every launch uses its own nonce");
  const secondTimer = h.timers[h.timers.length - 1];
  secondTimer.fn();
  assert.equal(secondTimer.cancelled, false);
  actions.submitted = 0;
  coordinator({ useInput(selector) { return selector({ draft: secondPrompt, phase: "plain", attachmentIds: [] }); }, inputActions: actions });
  h.runLatestEffect();
  assert.equal(actions.submitted, 0, "after 15 seconds even the exact old prompt is no longer auto-submitted");
});

test("the coordinator is registered as harmless session-scoped overlay UI and uses only public workspace and input actions", () => {
  assert.match(source, /name: "conversation\.input\.overlay", id: "gemlatch-setup-launch"/);
  assert.match(source, /ctx\.inject\(\["uiWorkspace"\]/);
  assert.match(source, /startSession\(undefined, \{ prompt: entry\.prompt, whenDraftExists: "keep" \}\)/);
  assert.match(source, /typeof actions\.submit !== "function"/);
  assert.match(source, /actions\.submit\(\)/);
  assert.match(source, /if \(draft !== pending\.prompt\) return;/);
  assert.match(source, /phase !== "plain" \|\| attachmentCount > 0/);
  assert.match(source, /pending\.consumed = true;\s*clearSetupLaunch\(pending\);/);
  assert.match(source, /SETUP_LAUNCH_TTL_MS = 15000/);
  assert.match(source, /return null;\n    }\s*const GL_CSS/);
});

test("numeric select field (tailscalePort) preserves numeric type and clears dirty state when reverted", () => {
  const { render, slots } = loadStatefulPlugin();
  render();
  const schemaMeta = settingsSchema();
  const cfg = { ...DEFAULT_CONFIG_VALUES, tunnelProvider: "tailscale", tailscalePort: 443, enableTunnel: true, workspace: "D:\\Work\\test" };
  const health = { overall: "ok", items: [], checkedAt: new Date().toISOString() };
  const server = { ok: true, writable: true, revision: "sha256-port", schemaMeta, config: cfg, effective: { ...cfg, effectiveTunnelProvider: "tailscale" }, defaults: DEFAULT_CONFIG_VALUES, applyState: { status: "idle" }, health, downloads: [], generatedAt: health.checkedAt };
  slots[0].value = server; slots[1].value = health; slots[2].value = []; slots[3].value = false; slots[5].value = Date.now(); slots[21].value = Date.now();
  let tree = render();
  const control = (key) => treeNode(tree, (node) => node.props && node.props["data-testid"] === "gl-field-" + key);
  control("tailscalePort").props.onChange({ target: { value: "8443" } });
  tree = render();
  assert.equal(slots[9].value.tailscalePort, 8443, "select option coerces back to the schema's numeric value");
  control("tailscalePort").props.onChange({ target: { value: "443" } });
  tree = render();
  assert.equal(Object.hasOwn(slots[9].value, "tailscalePort"), false, "reverting tailscalePort back to 443 clears the draft entry");
});

test("public probe cooldown stops its interval when elapsed or cleaned up", async () => {
  const h = loadStatefulPlugin();
  h.render();
  let now = Date.now();
  h.slots[20].value = now + 120; h.slots[21].value = now;
  h.render();
  const effect = [...h.effects].reverse().find((entry) => String(entry.fn).includes("setInterval"));
  assert.ok(effect, "the public cooldown must run a ticking effect");
  const cleanup = effect.fn();
  assert.equal(h.intervals.length, 1); assert.equal(h.intervals[0].ms, 250);
  await new Promise((resolve) => setTimeout(resolve, 160));
  h.intervals[0].fn();
  assert.equal(h.intervals[0].cleared, true, "the 250ms timer clears itself once the cooldown ends");
  assert.equal(h.slots[20].value, 0, "expiry resets publicUntil");
  assert.equal(h.slots[21].value >= now, true, "the tick updates the displayed clock");
  now = Date.now(); h.slots[20].value = now + 10000; h.slots[21].value = now; h.render();
  const effect2 = [...h.effects].reverse().find((entry) => String(entry.fn).includes("setInterval"));
  const cleanup2 = effect2.fn();
  const second = h.intervals[h.intervals.length - 1];
  assert.equal(second.cleared, false); cleanup2(); assert.equal(second.cleared, true, "unmount/effect cleanup clears the pending interval");
});

test("every saved feedback branch appends the endpoint update hint only when the server flags a real origin change", async () => {
  const schemaMeta = settingsSchema();
  const now = new Date().toISOString();
  const health = { overall: "ok", items: [], checkedAt: now };
  const cases = [["saved_stack_failed", {}], ["saved_needs_browser_restart", { restarted: true }], ["saved_pending_restart", {}], ["saved_applied", { restarted: true }], ["saved_applied", { restarted: false }]];
  for (const [savedState, extra] of cases) {
    for (const endpointChanged of [true, false]) {
      const cfg = { ...DEFAULT_CONFIG_VALUES, workspace: "D:/Work/test", autoApproveCards: false };
      const server = { ok: true, version: "1.1.2", writable: true, revision: "r1", schemaMeta, config: cfg, effective: cfg, defaults: DEFAULT_CONFIG_VALUES, applyState: { status: "applied" }, health, downloads: [], onboarding: { needsSetup: false, skillAvailable: true }, generatedAt: now };
      const nextState = { ...server, config: { ...cfg, autoApproveCards: true }, revision: "r2" };
      const calls = [];
      const data = { ok: true, saved: { autoApproveCards: true }, changedKeys: ["autoApproveCards"], revision: "r2", endpointChanged, endpointChangedHint: "ENDPOINT-HINT", warnings: [], impact: { changedKeys: ["autoApproveCards"], effectScopes: [], needsStackRestart: false, needsProvision: false, needsBrowserRestart: false }, needsBrowserRestart: false, applyState: { status: "applied", updatedAt: now, lastError: "boom" }, savedState, health, downloads: [], ...extra };
      const fetch = async (url, opts = {}) => {
        calls.push({ url: String(url), method: opts.method || "GET", body: opts.body });
        if (opts.method === "POST") return { ok: true, status: 200, json: async () => data };
        if (String(url).endsWith("/state")) return { ok: true, status: 200, json: async () => nextState };
        throw new Error("unexpected fetch " + url);
      };
      const h = loadStatefulPlugin({ fetch });
      h.render();
      h.slots[0].value = server; h.slots[1].value = health; h.slots[2].value = []; h.slots[3].value = false; h.slots[5].value = now; h.slots[21].value = now;
      h.slots[9].value = { autoApproveCards: true };
      const tree = h.render();
      const save = treeNode(tree, (node) => node.props && node.props["data-testid"] === "gl-save");
      assert.ok(save, "a dirty draft renders the real save button");
      save.props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].url, "/api/plugins/dsh-gemlatch/config");
      assert.deepEqual(JSON.parse(calls[0].body), { patch: { autoApproveCards: true }, revision: "r1", restart: false, forceOverwrite: false });
      assert.equal(calls[1].method, "GET");
      assert.equal(calls[1].url, "/api/plugins/dsh-gemlatch/state", "a successful save refreshes the real server state");
      const feedback = h.slots[12].value;
      assert.ok(feedback, savedState + " must produce visible feedback");
      if (endpointChanged) assert.match(feedback.message, /ENDPOINT-HINT/, savedState + " must surface the endpoint change");
      else assert.doesNotMatch(feedback.message, /ENDPOINT-HINT/, savedState + " must not suggest an unchanged endpoint");
      assert.equal(feedback.message.includes("undefined"), false);
      assert.equal(feedback.kind, savedState === "saved_stack_failed" ? "error" : savedState === "saved_applied" ? "success" : savedState === "saved_pending_restart" ? "info" : "warning");
      assert.equal(h.slots[9].value.autoApproveCards, undefined, "the accepted draft is cleared");
      assert.equal(h.slots[15].value, false, "saving state resets after the response");
    }
  }
});
