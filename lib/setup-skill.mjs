import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Embedded, bundled skill shipped with the plugin (no user-home file is created). */
export const SETUP_SKILL_NAME = "gemlatch-setup";
export const SETUP_SKILL_PROVIDER = "dsh-gemlatch";
export const SETUP_SKILL_FILE = fileURLToPath(new URL("../skills/gemlatch-setup/SKILL.md", import.meta.url));
export const SETUP_SKILL_DIR = path.dirname(SETUP_SKILL_FILE);
export const SETUP_SKILL_DESCRIPTION = "引导完成 GemLatch 初次安装配置（默认 Tailscale Funnel，可选 Cloudflare），查找 DSH 设置参数，并以健康检查核验。";
export const SETUP_SKILL_INVOCATION = Object.freeze({ modelInvocable: true, userInvocable: true });
export const BUNDLED_PROVIDER_RANK = 600;

/** Provider bodies carry Markdown instructions only; the YAML block is discovery metadata. */
export function stripSkillFrontmatter(raw) {
  const text = String(raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return text.trim();
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return text.trim();
  return text.slice(end + 5).trim();
}

export function readSetupSkillContent() {
  return stripSkillFrontmatter(fs.readFileSync(SETUP_SKILL_FILE, "utf8"));
}

/** A provider shaped like the official bundled-skill providers. Reading is lazy so list() stays fast. */
export function createSetupSkillProvider(options = {}) {
  const filePath = typeof options.filePath === "string" && options.filePath ? options.filePath : SETUP_SKILL_FILE;
  const readContent = typeof options.readContent === "function"
    ? options.readContent
    : () => stripSkillFrontmatter(fs.readFileSync(filePath, "utf8"));
  const providerName = SETUP_SKILL_PROVIDER;
  const metadata = {
    name: SETUP_SKILL_NAME,
    description: SETUP_SKILL_DESCRIPTION,
    whenToUse: "用户第一次安装 GemLatch、尚未完成初始化、不知道 DSH 设置参数在哪里，或明确请求 /gemlatch-setup 时使用。",
    invocation: { ...SETUP_SKILL_INVOCATION },
    provider: providerName,
    source: "bundled",
  };
  const resourceBase = { kind: "directory", path: path.dirname(filePath) };
  const candidate = { ...metadata, resourceBase, rank: BUNDLED_PROVIDER_RANK, locator: { name: SETUP_SKILL_NAME } };
  return {
    name: providerName,
    list: () => Promise.resolve([candidate]),
    get: async (requested) => {
      const name = typeof requested === "string" ? requested : requested && requested.name;
      if (name !== SETUP_SKILL_NAME) return undefined;
      return { ...metadata, invocation: { ...SETUP_SKILL_INVOCATION }, resourceBase, content: await readContent() };
    },
  };
}

/** Register on DSH skills registry. Returns its disposer, or null when the optional host service is absent. */
export function registerSetupSkill(skillsService, options = {}) {
  if (!skillsService || typeof skillsService.registerProvider !== "function") return null;
  const provider = createSetupSkillProvider(options);
  const dispose = skillsService.registerProvider(() => provider);
  return typeof dispose === "function" ? dispose : null;
}

export const ONBOARDING_STAGE_LABELS = Object.freeze({
  assets: "运行资产尚未准备完成（gemlatch.exe、密钥或允许清单）",
  set_workspace: "尚未设置可用的授权工作区目录",
  cloudflare_login: "需要完成 Cloudflare 授权（仅选择了 Cloudflare 时）",
  set_hostname: "尚未设置 Cloudflare 公网域名",
  cloudflare_provision: "Cloudflare 命名隧道尚未准备完成",
  tailscale_missing: "尚未安装官方 Tailscale 客户端",
  tailscale_daemon_down: "官方 Tailscale 后台服务尚未运行",
  tailscale_login: "需要登录官方 Tailscale 客户端",
  tailscale_funnel_approval: "需要在 Tailscale 官方页面启用 Funnel",
  tailscale_elevation_required: "配置 Tailscale Funnel 需要管理员权限",
  tailscale_conflict: "Tailscale 所选端口已被其他映射占用",
});
const ONBOARDING_PROVIDERS = new Set(["tailscale", "cloudflare", "none", "unknown"]);

/**
 * Strict three-way onboarding view. Only a whitelisted incomplete stage is "true",
 * only ready is "false"; unknown/probe failures stay null and never invite a configured user to redo setup.
 * The input must be a safe summary ({stage, provider}) or an inspectSetup object; no other fields are copied.
 */
export function deriveOnboardingState(inspect, skillAvailable = false) {
  const known = inspect && typeof inspect === "object";
  const rawStage = known && typeof inspect.stage === "string" && inspect.stage ? inspect.stage : "unknown";
  const stage = rawStage === "ready" || Object.prototype.hasOwnProperty.call(ONBOARDING_STAGE_LABELS, rawStage) ? rawStage : "unknown";
  const providerRaw = known && typeof inspect.provider === "string" && ONBOARDING_PROVIDERS.has(inspect.provider) ? inspect.provider : "unknown";
  let needsSetup = null;
  let summary = "暂时无法确认初始配置状态；不会重复启动初始化。";
  if (stage === "ready") {
    needsSetup = false;
    summary = "初始配置已完成，无需再次初始化。";
  } else if (ONBOARDING_STAGE_LABELS[stage]) {
    needsSetup = true;
    summary = ONBOARDING_STAGE_LABELS[stage] + "。";
  }
  return { needsSetup, stage, provider: providerRaw, skillName: SETUP_SKILL_NAME, skillAvailable: skillAvailable === true, summary };
}
