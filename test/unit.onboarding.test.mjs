import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  SETUP_SKILL_NAME, SETUP_SKILL_PROVIDER, SETUP_SKILL_FILE, SETUP_SKILL_DIR, SETUP_SKILL_DESCRIPTION,
  SETUP_SKILL_INVOCATION, BUNDLED_PROVIDER_RANK, ONBOARDING_STAGE_LABELS, stripSkillFrontmatter,
  readSetupSkillContent, createSetupSkillProvider, registerSetupSkill, deriveOnboardingState,
} from "../lib/setup-skill.mjs";

test("the bundled gemlatch-setup skill has valid discovery metadata and actionable onboarding instructions", () => {
  const raw = fs.readFileSync(SETUP_SKILL_FILE, "utf8");
  assert.match(raw, /^---\r?\nname: gemlatch-setup\r?\n/);
  assert.match(raw, /^description: .+初始配置/m);
  assert.match(raw, /^user-invocable: true\s*$/m);
  assert.equal(SETUP_SKILL_NAME, "gemlatch-setup");
  assert.equal(SETUP_SKILL_PROVIDER, "dsh-gemlatch");
  assert.equal(SETUP_SKILL_DIR, path.dirname(SETUP_SKILL_FILE));
  assert.deepEqual({ ...SETUP_SKILL_INVOCATION }, { modelInvocable: true, userInvocable: true });
  assert.ok(Object.isFrozen(SETUP_SKILL_INVOCATION));
  assert.match(SETUP_SKILL_DESCRIPTION, /Tailscale Funnel/);
  const content = readSetupSkillContent();
  assert.ok(content.length > 3000);
  assert.ok(content.startsWith("# GemLatch 初次配置向导"));
  assert.doesNotMatch(content, /\nname: gemlatch-setup\n/);
  for (const phrase of ["gemlatch_setup", "gemlatch_doctor", "includePublic", "includeCdp", "Tailscale Funnel", "Ctrl+Alt+,", "专家", "cloudflared.exe", "选择 Cloudflare 后才会按需下载", "autoApproveCards", "shell_exec", "按 Enter", "引导 AI 完成初始配置", "会话"]) {
    assert.ok(content.includes(phrase), "skill must mention " + phrase);

  }
  assert.match(content, /用户本人/);
  assert.match(content, /不要.*密码|绝不.*密码|密码.*验证码/);
  assert.match(content, /完整 endpoint 内含访问密钥/);
  assert.match(content, /不要把.*密钥|不要把它复制进最终摘要/);
  assert.match(content, /ok: true/);
});

test("frontmatter is stripped for provider bodies and plain Markdown passes through", () => {
  const sample = "\uFEFF---\r\nname: gemlatch-setup\r\ndescription: x\r\n---\r\n\r\n# Body\r\n\r\nText\r\n";
  assert.equal(stripSkillFrontmatter(sample), "# Body\n\nText");
  assert.equal(stripSkillFrontmatter("  # Plain\nBody  "), "# Plain\nBody");
  assert.equal(stripSkillFrontmatter("---\nname: x\nno closing"), "---\nname: x\nno closing");
  assert.equal(stripSkillFrontmatter(null), "");
});

test("the setup skill provider follows the official bundled-skill provider contract and reads lazily", async () => {
  let reads = 0;
  const provider = createSetupSkillProvider({ readContent: () => { reads += 1; return "# Guided body"; } });
  assert.equal(provider.name, "dsh-gemlatch");
  assert.equal(reads, 0, "list must not read the body");
  const listed = await provider.list({});
  assert.equal(reads, 0);
  assert.equal(listed.length, 1);
  const candidate = listed[0];
  assert.equal(candidate.name, "gemlatch-setup");
  assert.equal(candidate.description, SETUP_SKILL_DESCRIPTION);
  assert.equal(candidate.provider, "dsh-gemlatch");
  assert.equal(candidate.source, "bundled");
  assert.equal(candidate.rank, BUNDLED_PROVIDER_RANK);
  assert.equal(candidate.rank, 600);
  assert.deepEqual({ ...candidate.invocation }, { modelInvocable: true, userInvocable: true });
  assert.equal(candidate.resourceBase.kind, "directory");
  assert.equal(candidate.resourceBase.path, SETUP_SKILL_DIR);
  assert.deepEqual({ ...candidate.locator }, { name: "gemlatch-setup" });
  const fromCandidate = await provider.get(candidate);
  assert.equal(reads, 1);
  assert.equal(fromCandidate.name, "gemlatch-setup");
  assert.equal(fromCandidate.description, SETUP_SKILL_DESCRIPTION);
  assert.equal(fromCandidate.content, "# Guided body");
  assert.equal(fromCandidate.provider, "dsh-gemlatch");
  assert.equal(fromCandidate.source, "bundled");
  assert.equal(fromCandidate.content.includes("name: gemlatch-setup"), false);
  assert.equal(fromCandidate.invocation.modelInvocable, true);
  assert.equal(fromCandidate.invocation.userInvocable, true);
  assert.notEqual(fromCandidate.invocation, candidate.invocation, "metadata invocation is not a shared mutable object");
  assert.equal(fromCandidate.resourceBase.path, SETUP_SKILL_DIR);
  assert.equal((await provider.get({ name: "gemlatch-setup" })).content, "# Guided body");
  for (const other of ["other", { name: "other" }, {}, null, undefined, 42]) assert.equal(await provider.get(other), undefined);
  const real = createSetupSkillProvider();
  assert.equal((await real.get({ name: "gemlatch-setup" })).content, readSetupSkillContent());
});

test("registerSetupSkill uses the public provider registry, returns its disposer, and tolerates an absent service", async () => {
  let factory = null;
  let registeredArg = null;
  let disposed = 0;
  const service = { registerProvider(fn) { registeredArg = fn; return () => { disposed += 1; }; } };
  const disposer = registerSetupSkill(service, { readContent: () => "BODY" });
  assert.equal(typeof disposer, "function");
  assert.equal(typeof registeredArg, "function");
  factory = registeredArg();
  assert.equal(factory.name, "dsh-gemlatch");
  assert.equal((await factory.get("gemlatch-setup")).content, "BODY");
  disposer();
  assert.equal(disposed, 1);
  assert.equal(registerSetupSkill(null), null);
  assert.equal(registerSetupSkill(undefined), null);
  assert.equal(registerSetupSkill({}), null);
  assert.equal(registerSetupSkill({ registerProvider() { return undefined; } }), null);
});

test("onboarding state is strict three-way: incomplete shows it, ready hides it, unknown never invites setup", () => {
  const ready = deriveOnboardingState({ stage: "ready", provider: "tailscale" }, true);
  assert.equal(ready.needsSetup, false);
  assert.equal(ready.skillAvailable, true);
  assert.match(ready.summary, /已完成/);
  assert.deepEqual(Object.keys(ready).sort(), ["needsSetup", "provider", "skillAvailable", "skillName", "stage", "summary"].sort());
  assert.equal(ready.skillName, "gemlatch-setup");
  for (const [stage, label] of Object.entries(ONBOARDING_STAGE_LABELS)) {
    const state = deriveOnboardingState({ stage, provider: "cloudflare" }, false);
    assert.equal(state.needsSetup, true, stage + " must be actionable");
    assert.equal(state.stage, stage);
    assert.equal(state.provider, "cloudflare");
    assert.equal(state.skillAvailable, false);
    assert.ok(state.summary.includes(label), "summary carries the actionable stage label for " + stage);
    assert.equal(state.skillName, "gemlatch-setup");
  }
  assert.equal(Object.keys(ONBOARDING_STAGE_LABELS).length, 11);
  for (const value of [undefined, null, {}, { stage: null }, { stage: "" }, { stage: "mystery" }, { stage: "ready", provider: "unexpected" }, { stage: "assets", skillAvailable: "yes" }]) {
    const state = deriveOnboardingState(value, value && value.skillAvailable);
    if (value && value.stage === "ready") {
      assert.equal(state.needsSetup, false);
      assert.equal(state.provider, "unknown");
      continue;
    }
    if (value && value.stage === "assets") {
      assert.equal(state.needsSetup, true);
      assert.equal(state.skillAvailable, false, "availability must be an actual boolean");
      continue;
    }
    assert.equal(state.needsSetup, null, "unknown status never triggers the onboarding invitation");
    assert.equal(state.stage, "unknown");
    assert.equal(state.provider, "unknown");
    assert.match(state.summary, /无法确认/);
  }
  // Defensive allowlist: an inspect object may contain sensitive fields, but none can cross this projection.
  const state = deriveOnboardingState({ stage: "assets", provider: "tailscale", endpoint: "https://secret.invalid/mcp/VERY_LONG_KEY", secretKey: "TOP-SECRET", approvalUrl: "https://example.invalid/private", workspace: "C:/private" }, true);
  assert.deepEqual(Object.keys(state).sort(), ["needsSetup", "provider", "skillAvailable", "skillName", "stage", "summary"].sort());
  const json = JSON.stringify(state);
  assert.doesNotMatch(json, /VERY_LONG_KEY|TOP-SECRET|secret\.invalid|example\.invalid|C:\/private/);
});
