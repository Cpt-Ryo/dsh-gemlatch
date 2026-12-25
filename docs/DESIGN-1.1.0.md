# dsh-gemlatch 1.1.0 架构与交付设计方案

- **版本目标**：`1.0.16` → `1.1.0`
- **适用仓库**：`D:\Work\test\gemlatch-dev`（`Cpt-Ryo/dsh-gemlatch`）
- **设计范围**：
  1. 设置页开关控件重样式（对齐 `dsh-deep-ptc-mode` 短轨道滑块风格）
  2. 内嵌初次配置 Skill（`gemlatch-setup`）+ 仅未配置用户可见的设置页按钮 + 基于 DSH 公开 API 的一键新开会话并自动提交机制
  3. 面向普通用户的图文并茂 `README.md` 重写（离线自绘 SVG + 真机脱敏截图）
  4. 定版 `1.1.0`、GitHub 提交推送与 `awesome-dsh-plugin/awesome-dsh-plugin`（dshmarket 收录源）PR 流程
- **强制交付顺序**：
  `代码实现与自动化测试` → `真机 DSH 验证与脱敏截图` → `README 重写与事实核查` → `定版 1.1.0 与全量复验` → `GitHub commit / tag v1.1.0 / push` → `awesome-dsh-plugin PR` → `Neon 最终验收`
  （**严禁在 README 完成与验证之前提前推送或提交收录 PR**。）

---

## 1. 总体决策与核心原则

| 决策项 | 选定方案 | 核心理由 |
| --- | --- | --- |
| 开关样式 | 沿用现有 `<button role="switch">` 结构，移除「已开启/已关闭」长文案，采用 `32×18` 胶囊轨道 + `14×14` 白色滑块，复用 DSH 语义 token | 视觉与 `dsh-deep-ptc-mode` 对齐、零第三方依赖、不破坏现有 `data-testid` / `<label htmlFor>` / 键盘与草稿逻辑 |
| 初次配置 Skill 名称 | `gemlatch-setup`（用户输入 `/gemlatch-setup` 或 `/` 菜单触发），正文放在 `skills/gemlatch-setup/SKILL.md` | 与插件 `gemlatch_setup` 工具语义一致、简短好记；随 npm/tgz 离线打包，不写用户目录 |
| Skill 注册方式 | 新增 `lib/setup-skill.mjs`，在 `index.js` 通过 `ctx.inject(["skills"], ...)` **可选注入**并注册 `ctx.skills.registerProvider` | 与现有 `webServer` 可选注入模式一致；宿主缺少 `skills` 服务或单测环境不崩溃，卸载时正确 dispose |
| 按钮可见条件 | 由认证接口 `GET /api/plugins/dsh-gemlatch/state` 返回只读 `onboarding` 摘要（三态 `true / false / null`），仅 `needsSetup === true` 显示 | 以服务端 `inspectSetup()` 为唯一真相源，拒绝 `localStorage` 猜测；`ready` 不骚扰，`unknown`/失败时 fail-closed 不误导 |
| 自动新开会话并提交 | **官方公开 API 两段式 + 一次性 Nonce 协调器**：点击调用 `ctx.uiWorkspace.startSession(undefined, { prompt, whenDraftExists: "keep" })`，会话级输入 slot 协调组件仅在 `useInput` 严格全等本次 Nonce 文本且无附件时调用 `inputActions.submit()` | 100% 公开 API，无私有调用、无 DOM 模拟点击；绝不覆盖或盲发用户草稿；15 秒自动超时清理并给出手动回车回退提示 |
| README 重写时机与图片托管 | 在实现与真机 UI 验收后、GitHub/PR 之前完成；图表用仓库内 `docs/assets/*.svg`，截图用 `docs/assets/*.png` | GitHub 与 npm/tgz 离线均可正常显示，无外链图床失效风险；同时复用 PNG 配置 `screenshots.json` 供 dsh-market 展示 |
| dshmarket 收录目标与分类 | 向 `awesome-dsh-plugin/awesome-dsh-plugin` 提交单文件 PR `data/plugins/Cpt-Ryo__dsh-gemlatch.yml`，`category: tools` | 符合权威贡献指南；插件核心价值是向 DSH 提供 5 个托管与委派工具，分类准确、描述无营销词 |

---

## 2. 改动一：设置页开关控件重样式（`client.js`）

### 2.1 DOM 最小变更与测试兼容
当前 `client.js`（L971–976）渲染开关为：
`<button type="button" id="gl-field-<key>" className="gl-switch" role="switch" aria-checked={checked} aria-describedby={helpers} data-testid="gl-field-<key>" disabled={disabled}>` 内含 `.gl-switchKnob` 与文字 `<span>已开启/已关闭</span>`。

1.1.0 **仅做最小结构瘦身**：
- **保留不变**：`type="button"`、`id="gl-field-<key>"`、`className="gl-switch"`、`role="switch"`、`aria-checked={checked}`、`aria-describedby={helpers || undefined}`、`data-testid="gl-field-<key>"`、`disabled={disabled}`、`onClick`。
- **移除**：`<span ...>{checked ? "已开启" : "已关闭"}</span>` 文本子节点。
- **保留单个视觉子节点**：`h("span", { className: "gl-switchKnob", "aria-hidden": "true" })`。
- **补充辅助属性**：增加 `title: field.label || key` 与 `aria-label: field.label || key`（左侧已有 `<label htmlFor="gl-field-<key>">` 与之绑定，双重保障在无 `<label>` 关联的读屏或测试环境中仍有清晰 accessible name；**不在 `aria-label` 中拼接开关状态**，由原生 `role="switch"` + `aria-checked` 播报）。

### 2.2 精确 CSS 规范（对齐 `.dpt-switch` 并适配 DSH 深浅主题）
替换 `client.js` 中 L222–227 的 `.gl-switch` / `.gl-switchKnob` 样式：

```css
.gl-switch {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 32px;
  height: 18px;
  min-height: 18px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2, #cfd5df);
  cursor: pointer;
  transition: background .16s ease, opacity .16s ease;
}
.gl-switch[aria-checked="true"] {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-link, #3370ff));
}
.gl-switch:disabled {
  opacity: .5;
  cursor: not-allowed;
}
.gl-switchKnob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(16, 24, 40, .28);
  transform: translateX(0);
  transition: transform .16s ease;
  pointer-events: none;
}
.gl-switch[aria-checked="true"] .gl-switchKnob {
  transform: translateX(14px);
}
```

### 2.3 无障碍、响应式与零回归保障
- **键盘交互**：原生 `<button type="button">` 自动支持 `Space` / `Enter` 触发 `onClick`，与鼠标点击共享 `setFieldValue(key, !checked)`。
- **焦点可见性**：沿用 `.gl-root button:focus-visible { outline: 2px solid var(--dsw-alias-link, #2f6feb); outline-offset: 2px; }`，焦点环贴合 `32×18` 胶囊外缘清晰可见。
- **减弱动效降级**：复用现有 `@media (prefers-reduced-motion: reduce) { .gl-root * { transition: none !important; } }`，开启系统减弱动效时滑块与轨道瞬时切换、不做位移动画。
- **亮/暗主题与窄屏**：
  - 暗色主题下 `--dsw-alias-border-l2` 需确保关闭态轨道与卡片底色可辨识（真机截图实测，若某深色主题 token 过暗，可微调 fallback/混合色 `color-mix(in srgb, var(--dsw-alias-label-tertiary, #8f98a5) 38%, transparent)` 或实测确认）。
  - 窄屏（`<= 700px`）下 `.gl-control` 左对齐，开关固定 `32×18` 不被拉伸；`恢复默认` 按钮、脏草稿计数、保存/校验/冲突处理逻辑零改动。
- **零外部依赖**：不引入图片、SVG 图标或第三方控件库。

---

## 3. 改动二：内嵌初次配置 Skill + 未配置按钮 + 一键新开会话提交

### 3.1 Host 侧：内嵌 `gemlatch-setup` Skill 注册（`lib/setup-skill.mjs`）
1. **文件位置**：
   - `skills/gemlatch-setup/SKILL.md`（静态纯文本，随 `package.json` `files` 一起打包进 `.tgz`，无需写入用户主目录）。
   - `lib/setup-skill.mjs`（导出 `SETUP_SKILL_NAME = "gemlatch-setup"`、`SETUP_SKILL_DIR`、`SETUP_SKILL_FILE`、`readSetupSkillContent()`、`createSetupSkillProvider(options)`、`registerSetupSkill(skillsService, options)`）。
2. **Provider 契约（对齐 `@deepseek-ai/dsh-skill-badge` 官方范式）**：
   - `name`: `"dsh-gemlatch"`
   - `list()`: 返回单个候选元数据 `[{ name: "gemlatch-setup", description: "引导完成 GemLatch 初次安装配置（默认 Tailscale Funnel，可选 Cloudflare），并核验健康状态。", invocation: { modelInvocable: true, userInvocable: true }, provider: "dsh-gemlatch", source: "bundled" }]`
   - `get(skillName)`: 仅当 `skillName === "gemlatch-setup"` 时异步读取 `skills/gemlatch-setup/SKILL.md`（若正文含 YAML frontmatter，按 `@deepseek-ai/dsh-skill` 规范剥离 frontmatter 或保留兼容格式，实现前核对本机 `@deepseek-ai/dsh-skill` 的 `get()` 契约），返回包含 `name`、`description`、`invocation: { modelInvocable: true, userInvocable: true }`、`provider: "dsh-gemlatch"`、`source: "bundled"`、`resourceBase: { kind: "directory", path: SETUP_SKILL_DIR }`、`content` 的对象；非本技能返回 `null`。
3. **可选注入与生命周期（`index.js`）**：
   - 顶层 `export const inject = ["tools"]` **保持不变**。
   - 新增与 `webServer` 并列的可选注入：
     ```js
     let setupSkillAvailable = false;
     if (typeof ctx.inject === "function") {
       ctx.inject(["skills"], (skillsCtx) => {
         skillsCtx.effect(() => {
           const dispose = registerSetupSkill(skillsCtx.skills);
           setupSkillAvailable = Boolean(dispose);
           return () => {
             setupSkillAvailable = false;
             if (typeof dispose === "function") dispose();
           };
         }, "dsh-gemlatch: register bundled gemlatch-setup skill");
       });
     }
     ```
   - 这样在缺少 `skills` 服务的最小测试 Context 中插件可正常启动；插件停用/卸载时自动注销 provider 且复位 `setupSkillAvailable = false`。

### 3.2 `skills/gemlatch-setup/SKILL.md` 内容设计
Frontmatter：
```yaml
---
name: gemlatch-setup
description: 引导完成 GemLatch 初次安装配置（默认 Tailscale Funnel，可选 Cloudflare），说明 DSH 设置入口与参数含义，并用 doctor 核验闭环。
user-invocable: true
---
```

正文用普通用户易懂的中文分 7 步指导 AI 与用户协作：
1. **工具名兼容与只读摸底**：提示 AI 根据当前环境调用 `gemlatch_setup`、`gemlatch_doctor`、`gemlatch_stack`（或带插件命名空间前缀的同名工具）。第一步必须只读调用 `gemlatch_setup(action="status")`，确认当前所处 `stage`、已选 `provider` 与缺失项，**绝不覆盖已经就绪的正常配置**。
2. **明确隧道默认原则**：
   - 默认推荐 **Tailscale Funnel**（无需购买域名、不需要 Cloudflare 账号、不下载 `cloudflared.exe`）。
   - 仅当用户主动希望使用自有域名时，才引导切换 `tunnelProvider = "cloudflare"`，并说明切过去后才会下载校验 `cloudflared.exe`。
3. **指路 DSH 设置页与核心参数**：
   - 明确告诉用户去哪里打开设置：**DSH 窗口左下角/右上角账号头像菜单 → 设置（或快捷键 `Ctrl+Alt+,`）→ 左侧列表点击「GemLatch」专用页**。
   - 按分组解释初次配置会用到的参数与位置：
     - **核心接入**：`workspace`（授权 Gemini 读写的本地项目目录，必填且必须存在）、`mention`（Gemini 里 MCP App 名称，默认 `Gemlatch`）、`uiMode`（`chat` 兼容性最广 / `task` 任务界面）、`webModel`（目标模型名，默认 `Neon`）；仅 Cloudflare 模式下才显示的 `hostname`。
     - **隧道、端口与下载**：`tunnelProvider`（`auto` 新装默认 Tailscale；有旧 CF 配置则自动沿用）、`tailscalePort`（默认 `443`，支持 `443/8443/10000`）。
     - **启动与专用浏览器**：`autoStart`、`enableBrowserAutoLaunch`、`browserMode`（默认 `headless` 后台无弹窗；首次登录 Gemini 时临时用 `open_browser`）。
     - **授权审批与安全姿态**：`autoApproveCards`（高风险开关，默认关闭；仅解释作用，不强迫用户开启）。
     - **专家路径与 SSE 调优**：明确告知用户「默认折叠，初次配置通常不需要改动」。
4. **本地资产与密钥自动准备**：调用 `gemlatch_setup(action="auto")` 自动下载校验 `gemlatch.exe`、生成 `allowlist.toml` 与 43 位 `secret.key`（Tailscale 模式不下载 `cloudflared`）。
5. **外部账号与官方批准边界**：
   - 若处于 `tailscale_missing` / `tailscale_daemon_down` / `tailscale_login` / `tailscale_funnel_approval` / `tailscale_elevation_required` / `cloudflare_login`，清楚告诉用户需要亲自在官方客户端或浏览器中完成安装、SSO 登录或首次 Funnel 批准（若结果含官方 `https://login.tailscale.com/...` 链接则直接展示给用户）。
   - 若环境具备浏览器自动化能力（CUA），仅可在用户同意后辅助打开官方页面，**严禁代填密码、验证码、二次验证或付款，严禁尝试绕过登录或审批**。
6. **Gemini 登录与 Developer Mode 绑定**：
   - 专用浏览器未登录 Google 时，调用 `gemlatch_setup(action="open_browser")` 让用户完成一次登录。
   - 调用 `gemlatch_setup(action="guide")`（或 `gemlatch_stack(action="url")`）引导用户在 `https://gemini.google.com/devmode` 创建或更新 Custom MCP App。
   - **安全铁律**：严禁编造密钥或 URL；仅从受信工具获取 endpoint；**严禁在聊天回复总结、日志或新建文件中打印完整 `secret.key` 或完整 `/mcp/<key>` 链接**（仅在必要的一次性引导步骤中按工具返回原样提示用户去 Dev Mode 粘贴，并提醒勿外泄）。
7. **可选预热与强制验收收尾**：
   - 告知用户可选运行 `gemlatch_setup(action="warmup")` 预热工具授权。
   - **结束前必须执行** `gemlatch_doctor(includePublic=true, includeCdp=true)`：只有所有关键检查通过（`ok: true`）才能宣告初次配置完成；若有任一 FAIL，必须如实列出卡点与下一步动作，绝不口头宣称完成。

### 3.3 按钮可见条件（服务端真相源，严格三态）
在 `index.js` 的 `getSettingsState()` 返回对象中新增只读、无敏感信息的 `onboarding` 字段（路由仍走认证的 `GET /api/plugins/dsh-gemlatch/state`，`Cache-Control: no-store`）：

```js
onboarding: {
  needsSetup: true | false | null,   // true=明确未配置, false=已就绪, null=状态未知/探测失败
  stage: String,                     // inspectSetup().stage 或 "unknown"
  provider: "tailscale" | "cloudflare" | "none" | "unknown",
  skillName: "gemlatch-setup",
  skillAvailable: Boolean,           // Host 侧 skills provider 是否已成功注册
  summary: String,                   // 一句脱敏中文摘要，例如 "尚未设置授权工作区目录"
}
```

**判定矩阵（纯函数 `deriveOnboardingState(inspect, skillAvailable)`，放 `lib/health-aggregator.mjs` 或 `lib/setup-skill.mjs` 便于单测）**：

| `inspect.stage` | `needsSetup` | 设置页按钮行为 |
| --- | --- | --- |
| `assets` / `set_workspace` / `cloudflare_login` / `set_hostname` / `cloudflare_provision` / `tailscale_missing` / `tailscale_daemon_down` / `tailscale_login` / `tailscale_funnel_approval` / `tailscale_elevation_required` / `tailscale_conflict` | `true` | **显示**未配置引导卡片与「引导 AI 完成初始配置」主按钮（若 `skillAvailable === false` 则按钮禁用并提示当前宿主未启用技能服务，可直接在对话让助手调用 `gemlatch_setup`） |
| `ready` | `false` | **完全隐藏**，不占位、不诱导已配置用户重做 |
| `unknown` / 探测异常 / 接口离线 / `onboarding` 缺失 | `null` | **完全隐藏**（fail-closed），绝不把未知或离线误报为「未配置」或「已完成」 |

**位置与交互**：
- 渲染在设置页 Hero 下方、健康卡片网格上方（独立 `.gl-banner.gl-kind-info` 轻卡片，`data-testid="gl-onboarding-banner"`），标题「尚未完成初次配置」，副文案展示 `onboarding.summary`，右侧/下方提供主按钮 `data-testid="gl-start-setup-skill"`（「引导 AI 完成初始配置」）。
- 当用户完成配置后（通过轮询刷新或点击「刷新状态」得到 `stage === "ready"`），引导卡片自动消失。

### 3.4 一键新开会话并自动提交（纯 DSH 公开 API 协调设计）

**结论：可行且可靠，无需任何私有 API、Monkey Patch 或 DOM 模拟点击。**

#### 机制全流程
1. **能力声明与可选注入**：
   - 在 `package.json` `dsh.client.inject` 中保留 `@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-client-ui-plugin-manager`，按需确认 `@deepseek-ai/dsh-client-ui-workspace`（若 DSH 将 `uiWorkspace` 作为可选服务，实现时在 `client.js` 中通过 `ctx.inject(["uiWorkspace"], ...)` 可选获取引用，不放入顶层强依赖 `inject: ["slots"]`，保证旧宿主/单测零回归）。
2. **一次性 Nonce 协调状态（内存态，不落盘）**：
   - 在 `client.js` 模块闭包内维护单一对象 `setupLaunchBridge`：
     - `pending`: `null | { id: string, prompt: string, createdAt: number, expiresAt: number, consumed: boolean, timer: number | null }`
     - `listeners`: `Set<fn>`（用于通知协调组件或设置页状态变更）。
   - 生成指令文本（`buildSetupLaunchPrompt(nonce)`）：
     ```text
     /gemlatch-setup 请引导我完成 GemLatch 初次配置（会话标识: <8位随机hex>）
     ```
   - 为什么需要不可预测的 8 位 hex nonce：
     - 区分「本次按钮点击通过 `startSession` 预填的指令」与「用户自己正在编辑的草稿（即使草稿里恰好也有 `/gemlatch-setup`）」，做到**零误发**。
3. **点击按钮动作（`startOnboardingSession()`）**：
   - **防连点**：若当前已有未过期且未消费的 `pending`（或 `launching === true`），直接忽略点击。
   - **能力检查**：若 `uiWorkspaceRef` 不存在或 `typeof uiWorkspaceRef.startSession !== "function"`，不报错崩溃，在设置页 `feedback` 显示回退提示（「当前 DSH 版本不支持从设置页自动新建对话，请手动新建对话并输入 `/gemlatch-setup`」）。
   - **登记并启动**：
     1. 写入 `pending`（TTL = `15000 ms`，设置单次 `setTimeout` 到期自动清理并触发回退提示）。
     2. 调用官方公开 API：
        ```js
        uiWorkspaceRef.startSession(undefined, {
          prompt: pending.prompt,
          whenDraftExists: "keep",
        });
        ```
     3. 必须使用 `whenDraftExists: "keep"`（绝不用 `"replace"` 或 `clearPreviousDraft: true`），确保若目标槽位存在用户未发送草稿，**绝对不被覆盖**。
4. **会话级输入 Slot 协调组件（`GemLatchSetupAutoSubmit`）**：
   - 在 `apply(ctx)` 中以可选方式注册到一个无视觉占位的会话输入 slot（实现前核对目标 DSH 版本中 `conversation.input.overlay` 与 `conversation.input.dock` 哪个会传入官方 `SessionStandardProps` `{ inputActions, useInput }` 且渲染 `null` 不产生多余间距/边框）。
   - 组件渲染始终返回 `null`（完全不可见，不干扰任何布局）。
   - 在 `useEffect` 中订阅 `setupLaunchBridge` 及 `useInput` 返回的草稿状态，**仅当全部 5 条守卫同时成立**才提交：
     1. `pending` 存在且 `!pending.consumed`；
     2. `Date.now() <= pending.expiresAt`；
     3. 当前会话输入文本 `draftText === pending.prompt`（严格全等，包含本次随机 nonce）；
     4. 当前输入无附件（若 `useInput` 暴露附件数组，需 `attachments.length === 0`）；
     5. `inputActions && typeof inputActions.submit === "function"`。
   - **单次提交保障**：在调用 `inputActions.submit()` **之前**同步设置 `pending.consumed = true`、清除超时定时器并置空 `setupLaunchBridge.pending`，彻底杜绝 React StrictMode 双重执行或状态重渲染导致的重复发送。
   - **提交异常回退**：若 `inputActions.submit()` 抛错或返回 rejected Promise，捕获异常且**不再重试**（防止循环发送），文本已安全留在输入框，用户可直接按回车发送。
5. **降级与边界处理**：
   - **用户已有草稿被 `keep` 保留**：`draftText !== pending.prompt`，协调器不提交；15 秒到期自动清空 `pending`，绝不误发用户草稿。
   - **设置页弹窗关闭**：`startSession` 往往会关闭或切离设置页，因此协调状态挂在客户端插件模块级（而非 `GemLatchSettingsPage` 组件 state），页面卸载不影响新会话完成自动提交。
   - **宿主不支持该会话 slot**：`startSession` 依然会打开新会话并预填 `/gemlatch-setup ...`，用户只需按一次回车；15 秒后 `pending` 自动过期释放，无后台常驻轮询。
   - **若实现阶段核实目标 DSH 版本的 `conversation.input.*` slot 均不接收 `inputActions.submit`**：按诚实降级原则，**绝不退回到 DOM 查询/模拟点击或私有 API**，而是保留 `ctx.uiWorkspace.startSession(undefined, { prompt: "/gemlatch-setup 请引导我完成 GemLatch 初次配置", whenDraftExists: "keep" })` 预填指令，并将按钮文案改为「新开对话并预填 `/gemlatch-setup`」，明确告知用户按回车即可开始。

---

## 4. 改动三：`README.md` 通俗重写与图文规划

> **红线顺序**：必须在全部功能与 UI 真机验证完成、拿到真实新截图之后完成 `README.md` 重写与事实核查，再执行版本升级、GitHub 推送与 `dshmarket` PR。

### 4.1 信息架构与章节顺序
面向第一次听说 GemLatch 的普通 DSH 用户，**先讲价值与效果，再讲快速上手，最后放配置与进阶**：

1. **标题与 30 秒看懂 GemLatch**：一句人话定位（「在 DSH 里安全地把工作区开放给 Gemini 网页端，帮你读代码、改文件、做审查」）+ 核心特点徽章/要点 + **架构总览图**（`docs/assets/architecture.svg`）。
2. **核心功能一览**：4 点精炼说明（本地安全代理保留工具注解、默认 Tailscale Funnel 无需域名、独立设置与 8 项健康总览页、内置 `/gemlatch-setup` 一键引导）。
3. **开始前需要什么（硬性前提）**：紧凑 5 行表格（Windows 10/11 x64、DSH、Edge/Chrome、官方 Tailscale 客户端、美区个人 Gmail）；单独一行注明「Cloudflare 命名隧道为可选方案，仅在需要自有域名时选用」。
4. **3 分钟快速开始**：
   - 安装（方式 A：Release `.tgz` 直链 / 本地包；方式 B：GitHub 仓库 URL）
   - 首次配置：打开 DSH 设置 → **GemLatch** → 点击 **「引导 AI 完成初始配置」**（或直接在对话输入 `/gemlatch-setup`），配合 **初次配置流程图**（`docs/assets/onboarding-flow.svg`）。
5. **设置页与 8 项健康总览**：嵌入 2 张真实脱敏截图，用 5 行说明读懂「正常 / 降级 / 异常 / 未运行 / 未知」与「刷新状态 / 公网探活」。
6. **日常使用示例**：3 个最常用场景（直接对话委派、指定会话续跑、后台异步长任务）；不堆砌内部 CLI 参数。
7. **常用配置速查**：只列新手最常接触的 8–10 个参数（`workspace`、`tunnelProvider`、`tailscalePort`、`mention`、`browserMode`、`uiMode`、`webModel`、`autoApproveCards`），明确标注「完整 38 项参数与内部机制详见 [`docs/DETAIL.md`](docs/DETAIL.md)」。
8. **常见问题与排障**：5 条高频问答（Tailscale 未批准、无头模式怎么首次登录 Gemini、Dev Mode 工具数不对、授权卡怎么处理、想改用 Cloudflare 怎么办）+ `gemlatch_doctor` 体检口令。
9. **安全与隐私边界**：坦诚说明工作区边界、密钥不入设置页/日志、不自动安装客户端、不代填密码/验证码、自动点卡默认关闭且永不自动点 `shell_exec`。
10. **进阶文档、致谢与许可**：链接 `docs/DETAIL.md`、上游 GemLatch 致谢、MIT License。

### 4.2 图表与截图素材清单（全部存 `docs/assets/`）
将 `docs/assets/` 随 `docs` 一并打入 `package.json` `files`（`docs` 已在 `files` 列表中），保证 GitHub 仓库与 npm 包离线均正常加载：

| 文件路径 | 类型 | 内容说明 | `alt` 文本要求 |
| --- | --- | --- | --- |
| `docs/assets/architecture.svg` | 自绘矢量图 | DSH → 本地安全代理(3006) & 网关(3007) → Tailscale Funnel（默认）/ Cloudflare（可选） → Gemini 网页端，标出「密钥仅本机/工作区隔离」 | 描述完整连接路径与组件职责 |
| `docs/assets/onboarding-flow.svg` | 自绘矢量图 | 5 步泳道图：安装插件 → 点设置页按钮/`/gemlatch-setup` → Tailscale 登录与 Funnel 批准 → Dev Mode 绑定 → Doctor 11/11 通过 | 描述首次配置五个阶段及人工确认节点 |
| `docs/assets/settings-health-dark.png` | 真机截图 | 深色主题设置页上半部：Hero、8 项健康卡片（全部正常）、（可选另配一张未配置态按钮局部图） | 说明深色设置页与 8 项机制健康总览 |
| `docs/assets/settings-switches-dark.png` | 真机截图 | 深色主题配置区：清晰展示新版 `32×18` 短轨道开关控件、分组折叠与 Tailscale 字段显隐 | 说明新版开关控件与分组配置界面 |
| `docs/assets/settings-health-light.png` | 真机截图（可选） | 浅色主题设置页总览，证明深浅主题对比度正常 | 说明浅色主题设置页外观 |

### 4.3 README 事实核对与禁用声明清单
- **必须与源码一致**：版本号 `1.1.0`、38 个配置字段、5 个 DSH 工具（`gemlatch_setup`/`gemlatch_stack`/`gemlatch_delegate`/`gemlatch_doctor`/`gemlatch_setup_guide`）、网关 18 个工具、实际测试总数（如 `150+` 以最终实测为准）、默认 `browserMode: "headless"`、默认 `autoApproveCards: false`、默认 `tunnelProvider: "auto"`（新装 Tailscale）。
- **脱敏红线**：所有截图与示例文本严禁出现真实 `secret.key`、完整 `/mcp/<key>` URL、Cookie、个人邮箱、私人侧栏对话标题或真实 Tailscale 机器域名（截图使用独立干净测试 profile 或精确裁剪至设置页主体区域）。
- **禁止夸大声明**：不得宣称「通过独立安全审计」「零人工操作」「自动绕过 Google/Tailscale 登录或审批」「支持 Workspace 账号」。

---

## 5. 精确文件清单与模块变更

| 文件 | 变更类型 | 职责 |
| --- | --- | --- |
| `skills/gemlatch-setup/SKILL.md` | **新增** | 内嵌初次配置 Skill 正文（普通用户易懂、7 步流程、DSH 设置指路、安全红线） |
| `lib/setup-skill.mjs` | **新增** | `gemlatch-setup` Skill provider 封装、`deriveOnboardingState()` 纯函数 |
| `lib/health-aggregator.mjs` | 修改 | 复用/透出 `onboarding` 安全摘要（无敏感字段），保持 8 卡结构不变 |
| `index.js` | 修改 | 可选注入 `skills` 注册 `gemlatch-setup`（含 disposer）；`getSettingsState()` 增加 `onboarding` 字段 |
| `client.js` | 修改 | 1) `.gl-switch` 重样式与最小 DOM 瘦身；2) 未配置引导卡片与按钮；3) 可选注入 `uiWorkspace` + 会话输入 slot 一次性 Nonce 自动提交协调器 |
| `lib/settings-service.mjs` | 修改 | `PLUGIN_VERSION` 升级至 `"1.1.0"`（在 T6 定版阶段） |
| `package.json` | 修改 | `files` 新增 `"skills"`；按需确认 `dsh.client.inject`；`description` 更新为 Tailscale Funnel 默认 + Cloudflare 可选；定版时 `version: "1.1.0"`；`scripts.test` 纳入新测试文件 |
| `test/unit.onboarding.test.mjs` | **新增** | 覆盖 Skill provider 注册/读取/注销、`deriveOnboardingState` 三态矩阵、Nonce 提示构建与防误发状态机 |
| `test/unit.settings-client.test.mjs` | 修改 | 更新开关断言（无「已开启/已关闭」长文字、`role="switch"`/`aria-checked`/`aria-label`、CSS 尺寸与 `prefers-reduced-motion`）；新增未配置按钮三态渲染、防连点、草稿保留与一次性自动提交测试 |
| `docs/assets/*.svg` & `*.png` | **新增** | 2 张自绘离线 SVG 图表 + 2–3 张真机脱敏 PNG 截图 |
| `screenshots.json` | **新增** | 位于仓库根目录，列出 2–3 张 `docs/assets/*.png`，供 `dsh-market` 展示商店截图 |
| `README.md` | 重写 | 通俗易懂、图文并茂的新版用户手册 |

---

## 6. 分步实施顺序（T1–T6）

1. **T1（开关重样式）**：改造 `client.js` 开关 DOM/CSS，更新 `test/unit.settings-client.test.mjs`，确认亮/暗主题与 `prefers-reduced-motion` 无回归。
2. **T2（内嵌 Skill）**：创建 `skills/gemlatch-setup/SKILL.md` 与 `lib/setup-skill.mjs`，在 `index.js` 通过 `ctx.inject(["skills"], ...)` 注册，加入 `package.json` `files`。
3. **T3（未配置按钮与公开 API 自动提交）**：先在当前 DSH profile 核实会话输入 slot 名称与 `SessionStandardProps` 字段；扩展 `getSettingsState().onboarding`；在 `client.js` 实现三态引导卡片、防连点 `startSession(..., { prompt, whenDraftExists: "keep" })` 与一次性 Nonce 协调组件。
4. **T4（自动化测试与真机全剧本验证）**：补齐 `test/unit.onboarding.test.mjs` 与 `test/unit.settings-client.test.mjs`，跑通全部测试（原 141 条全保留 + 新增用例）；打包安装至本机 DSH，按第 7 节剧本完成真机正反例验收。
5. **T5（截图、图表与 README 重写）**：在真机 DSH 截取脱敏 PNG、绘制 2 张 SVG 放入 `docs/assets/`、添加 `screenshots.json`、重写 `README.md` 并逐条过事实核对清单。
6. **T6（定版 `1.1.0`、GitHub 推送与 dshmarket PR）**：更新版本号与 `package.json` 描述 → 最终 `npm test` + `npm pack` + 真机复验 → GitHub commit / tag `v1.1.0` / push → 提交 `awesome-dsh-plugin` PR → 汇总完整证据交 Neon 最终验收。

---

## 7. 自动化测试与真机验收剧本

### 7.1 自动化测试计划（保留既有 141 条全绿）
1. **新增 `test/unit.onboarding.test.mjs`**（建议 8–10 条）：
   - `registerSetupSkill` 正常注册 `list()` / `get("gemlatch-setup")` 返回合法 `invocation` 与正文，未知名称返回 `null`，dispose 后干净移除。
   - 宿主无 `skills` 服务时不抛错且 `skillAvailable === false`。
   - `SKILL.md` 静态自检：包含必要 frontmatter、`gemlatch_setup` / `gemlatch_doctor`、DSH 设置入口说明、安全红线；不含任何真实密钥/URL。
   - `deriveOnboardingState` 覆盖全部 `stage`：未配置各阶段 → `needsSetup: true`；`ready` → `false`；`unknown`/null → `null`。
   - 一次性 Nonce 协调状态机：精确匹配且无附件时提交一次并立刻消费；文本不匹配（用户原有草稿被 `keep` 保留）不提交；有附件不提交；超时 15 秒自动过期不提交；连续触发不会二次提交。
2. **扩展 `test/unit.settings-client.test.mjs`**（建议 4–5 条）：
   - 开关渲染为 `role="switch"` + 单子元素 `.gl-switchKnob`，无「已开启/已关闭」长文案，保留 `data-testid="gl-field-*"`、`aria-checked`、`aria-describedby`、点击切换脏草稿与保存零回归。
   - `onboarding.needsSetup === true` 时显示引导卡片与按钮；`false`（`ready`）时不显示；`null`（`unknown`/离线）时不显示。
   - 点击按钮调用 `uiWorkspace.startSession(undefined, { prompt, whenDraftExists: "keep" })`，防连点生效，缺少 `uiWorkspace` 时给出友好回退提示。

### 7.2 真机 DSH 验收剧本（含正例与负例）
- **S1（开关视觉与交互）**：在深色、浅色、窄屏（`< 700px`）下检查所有开关：计算样式宽 `32px` 高 `18px`、滑块 `14px`、开态蓝色+右移 `14px`、关态灰色、`Space`/`Enter` 切换进入草稿、保存/撤销正常、禁用态半透明不可点。
- **S2（正例 — 未配置态一键引导）**：通过受控临时切换（如测试未配置 `workspace` 或 mock/临时状态）验证 `onboarding.needsSetup === true` 时出现按钮；点击按钮后自动新开 DSH 会话并自动提交 `/gemlatch-setup ...`，AI 成功读取 `gemlatch-setup` skill 并开始引导；验证完成后恢复本机正常配置。
- **S3（负例 — 已配置用户无按钮）**：恢复本机 `ready` 状态并刷新设置页，确认 `gl-onboarding-banner` 与按钮完全不渲染。
- **S4（负例 — 连点不重复发）**：在未配置态快速连点按钮两次，确认只调用一次 `startSession` 且只提交一条消息。
- **S5（负例 — 已有草稿不被覆盖/误发）**：确认使用 `whenDraftExists: "keep"`，当输入区存在其他草稿时协调器不触发 `submit()`，15 秒后静默失效。
- **S6（负例 — 离线 / `unknown` 不误导）**：模拟 `/state` 失败或 `stage: "unknown"`，确认不渲染未配置引导按钮。
- **S7（`/gemlatch-setup` 独立斜杠调用）**：在新对话直接输入 `/` 菜单可见 `gemlatch-setup`，直接发送 `/gemlatch-setup` 可触发完整引导。
- **S8（旧插件行与核心回归）**：旧 `plugins.row.config` 迁移提示正常；`npm test` 全部通过；重装 `1.1.0` 包后公网+CDP `gemlatch_doctor` 11/11 PASS。

---

## 8. 发布 `1.1.0` 与 `dshmarket`（`awesome-dsh-plugin`）收录 Checklist

### 8.1 发布前校验（GitHub 推送前）
- [ ] `README.md` 重写完成，所有 `docs/assets/*.svg` 与 `*.png` 存在、脱敏核查通过、`alt` 文本完整。
- [ ] `package.json`：`"version": "1.1.0"`、`description` 准确反映 Tailscale Funnel 默认 + Cloudflare 可选、`files` 包含 `"skills"` 与 `"docs"`、`dsh.bundle` 完整存在。
- [ ] `lib/settings-service.mjs`：`PLUGIN_VERSION = "1.1.0"`。
- [ ] `screenshots.json` 位于仓库根目录，列出 2–3 张 `docs/assets/*.png`（均已提交入仓库）。
- [ ] `npm test` 100% PASS；本地 `npm pack` 生成 `dsh-gemlatch-1.1.0.tgz` 并安装至本机 DSH 复验 11/11 PASS。
- [ ] `git status` / `git diff` 逐文件审查，确认不含任何密钥、临时证据文件、个人目录路径或测试垃圾。

### 8.2 GitHub 提交与 Topic
- [ ] 在 `D:\Work\test\gemlatch-dev` 提交 1.0.11–1.1.0 完整改动（保留清晰 commit message，不丢弃 1.0.11–1.0.16 成果）。
- [ ] 打标签 `git tag v1.1.0` 并 `git push origin main --tags`（是否顺手建 GitHub Release 挂 `.tgz` 可按需执行；若在 `README.md` 引用了 Release `.tgz` 直链，建议同步创建 `v1.1.0` Release 并上传 `dsh-gemlatch-1.1.0.tgz`）。
- [ ] 核查仓库 `Cpt-Ryo/dsh-gemlatch` 已添加 GitHub topic **`dsh-plugin`**（用 `gh repo view` / `gh repo edit --add-topic dsh-plugin`）。

### 8.3 `awesome-dsh-plugin/awesome-dsh-plugin` 收录 PR
- **仅新增单文件**：`data/plugins/Cpt-Ryo__dsh-gemlatch.yml`（**无注释、不手工改任何 README**）：
  ```yaml
  url: https://github.com/Cpt-Ryo/dsh-gemlatch
  name: Cpt-Ryo/dsh-gemlatch
  category: tools
  description:
    en: Managed GemLatch MCP gateway, Tailscale Funnel or Cloudflare tunnel, health settings page, and Gemini web delegation tools for DSH.
    zh: 面向 DSH 的 GemLatch MCP 网关托管插件，内置 Tailscale Funnel 与可选 Cloudflare 隧道、设置与健康页及 Gemini 网页端委派工具。
  ```
  *(可选：若需商店自定义图标，另行提供仓库内方形位图 `docs/assets/icon-180.png` 并加 `icon: https://raw.githubusercontent.com/Cpt-Ryo/dsh-gemlatch/main/docs/assets/icon-180.png`；不填则默认用作者头像，切勿填 SVG。)*
- **本地预检**：在 fork 仓库运行 `npm ci && node scripts/generate-readme.mjs` 仅用于验证 YAML 与 schema 合法性，**校验通过后恢复生成的 README 改动，确保 PR diff 仅含 `data/plugins/Cpt-Ryo__dsh-gemlatch.yml` 一个文件**。
- **PR 标题与正文**：
  - 标题：`Add Cpt-Ryo/dsh-gemlatch`
  - 正文：简述插件功能（DSH 托管的 GemLatch MCP 网关、默认 Tailscale Funnel / 可选 Cloudflare 隧道、专用设置与健康页、内嵌 `/gemlatch-setup` 引导技能及 5 个 DSH 工具），声明已满足 `dsh.bundle`、`dsh-plugin` topic 与无原生编译依赖要求。
- **凭据与失败处理**：全程仅使用本机已登录的 `gh` / `git` 认证，**绝不读取、打印或写入任何 token/凭据文件**。若遇 fork 权限、仓库保护或 CI 拦截，如实记录原始报错与 PR/URL 状态，绝不假称成功；若需用户手动授权（如首次 `gh auth` 或调整仓库 topic 权限），明确交由用户确认。

---

## 9. 最终验收标准（Neon 放行门禁）

1. **开关控件**：计算样式与视觉截图符合 `32×18` 轨道 + `14px` 白色滑块，无长文字，深浅主题与窄屏对比清晰，键盘/无障碍/脏草稿保存零回归。
2. **Skill 与一键引导**：`gemlatch-setup` 通过官方 `ctx.skills.registerProvider` 可选注册并可被 `/` 菜单调用；按钮严格遵循服务端 `onboarding.needsSetup` 三态（`true` 显示、`false`/`null` 隐藏）；点击仅用公开 API 新开会话并由 Nonce 协调器单次自动提交（或若宿主 slot 限制则诚实降级为预填提示），覆盖正例与全部负例。
3. **README 与脱敏**：新版 `README.md` 结构通俗、图文齐全（离线 `docs/assets/` SVG + 真机脱敏 PNG），通过事实核对与隐私零泄露核查，且**先于** GitHub 提交与 PR 完成。
4. **测试与真机复验**：全量 `npm test` 0 fail / 0 skip（保留原 141 条并新增 onboarding + 开关/按钮回归）；`dsh-gemlatch-1.1.0.tgz` 安装后源码与运行态哈希一致、公网+CDP `gemlatch_doctor` 11/11 PASS。
5. **发布与 PR 证据**：GitHub `main` 与 `v1.1.0` tag 推送成功（含 `dsh-plugin` topic），`awesome-dsh-plugin/awesome-dsh-plugin` PR 链接与 CI 状态可核查（若受外部权限阻断则有准确记录）。

---

## 10. 开放风险与实现前需现场核对项（3 项）

1. **会话输入 Slot 精确契约**：实现 T3 前需在本机 DSH 前端源码中核对 `conversation.input.overlay` 与 `conversation.input.dock` 传入的 `SessionStandardProps`（确认 `inputActions.submit` 与 `useInput` 返回值形状，以及返回 `null` 是否产生额外 DOM 包装高度）。
2. **`@deepseek-ai/dsh-skill` `get()` 正文格式**：实现 T2 前核对本机 `@deepseek-ai/dsh-skill` 加载 `SKILL.md` 时是期望 `content` 为剥离 frontmatter 后的纯正文还是保留完整文件文本，确保与官方内置 skill 行为一致。
3. **GitHub 仓库 `dsh-plugin` Topic 与 Release `.tgz` 策略**：若新 `README.md` 继续推荐「方式 A：Release `.tgz` 直链安装」，建议在推送 `v1.1.0` tag 时同步创建 GitHub Release 并附带 `dsh-gemlatch-1.1.0.tgz`，避免文档直链 404。
