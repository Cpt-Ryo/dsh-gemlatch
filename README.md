# dsh-gemlatch

**在 DeepSeek Harness（DSH）里，让 Gemini 网页版帮你读代码、改项目。** 你只需要说出任务，剩下的浏览器启动、会话恢复、公网隧道和网关托管，都交给这个插件。

`v1.1.4` · Windows 10/11 x64 · DSH 插件 · [MIT 许可](LICENSE)

![GemLatch 如何把一句话变成 Gemini 对你的项目动手](docs/assets/overview.svg)

> **一句话**：你在 DSH 里说「用 GemLatch 问 Gemini：……」，GemLatch 把这单交给一个专用的无头浏览器里的 Gemini；Gemini 通过加密隧道调用本机的受控工具，在你的项目目录里读文件、改代码，再把结果带回来。

## 这个插件到底能干什么（三句话）

1. **网页版 Gemini 和 DSH 能互相调用。** 在 Gemini 网页里说一句话，它就能读写你本机的项目文件；反过来，你在 DSH 里说「问 Gemini……」，DSH 会用后台的无头浏览器把任务发给网页版 Gemini，再把结果带回来。两个方向共用同一套受控工具，改文件前有快照、可回退。
2. **合规使用，不做反向代理。** 这条链路全部由公开、现成的部件拼成：Gemini 网页版自带的 MCP 连接能力 + GemLatch（受控工具网关）+ Tailscale Funnel（官方隧道）。插件不伪造网页请求、不劫持会话、不绕过登录，也不改 Gemini 客户端；你只需要在专用浏览器里正常登录一次。也就是说，它没有「反代型」的封号面。需要说清楚：能不能用，取决于你 Google 账号本身的地区/语言/账号类型是否符合下方「硬性前提」，插件不会替你规避这些规则。
3. **初始化一次，之后基本无感。** 首次安装后，设置页出现「引导 AI 完成初始配置」，内置的 `gemlatch-setup` 技能会带你跑完下载校验、密钥、隧道和浏览器登录。之后隧道掉线、网关重启、浏览器崩溃都会自动恢复，长程任务还会自动回收闲置的 Gemini 标签。链路状态随时可查：「设置 → GemLatch」的 8 张健康卡会分别说明隧道、网关、代理、专用浏览器和 Gemini 网页端现在怎么样、参数是多少。

## 为什么值得装

| 你想要的 | GemLatch 给你的 |
| --- | --- |
| **不想翻日志猜哪里坏了** | DSH → **设置 → GemLatch**：一页把 38 项参数讲清楚、能修改校验保存；8 张健康卡把隧道、网关、代理、专用浏览器和 Gemini 网页端的状态说人话。正常、降级、异常、未运行、未知分得清，异常会给下一步建议。 |
| **第一次装不想背参数** | 尚未配置好时，设置页出现「**引导 AI 完成初始配置**」。点一下会新开一个会话，自动把内嵌的 [`gemlatch-setup` 技能](skills/gemlatch-setup/SKILL.md)交给 AI：先检查真实状态，再逐个问你真正需要决定的授权工作区、隧道方案等，最后用体检收尾。 |
| **不想它突然弹窗抢键盘** | 新安装默认 `browserMode: headless`，真无头运行，专用 Edge/Chrome 不占桌面窗口，不接收系统键盘焦点。长程任务里自动回收闲置的 Gemini 标签（保留上限 + 安全探针），不会越用越多把专用浏览器拖垮。默认不需要自购域名：走官方 **Tailscale Funnel**；Cloudflare 保留为显式可选，只有选了才提示并下载 `cloudflared.exe`。 |
| **聊到一半、换了标签、重启电脑** | `conversation` 可指定目标会话的 URL 或当前已打开标签的精确标题；`mode: "continue"` 在浏览器重启后按保存的会话 URL 自动找回，不会发错会话。 |
| **长任务、权限和修改都想可管可查** | 支持异步长任务与进度查询；写入前有快照，`rollback_last` 可回退；默认关闭自动审批，显式开启后也只当次派单、只对同一 App、只点 Allow/Always allow、`shell_exec` 永不自动点，每次点击都有审计。 |

想直接看安装与配置：[安装](#安装) · [AI 向导式初次配置](#第一次使用让-ai-向导带你上手) · [可视化设置与健康](#可视化设置与机制健康) · [工具与用法](#工具) · [常见问题](#常见问题)。

---

## 硬性前提

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10/11 x64 |
| DSH | 能打开「插件」页并从 GitHub / tgz 安装插件 |
| 浏览器 | Microsoft Edge 或 Google Chrome（自动探测，不用装 Chrome） |
| 隧道（默认） | 官方 Tailscale 客户端（>= 1.38.3）已安装并登录 tailnet，启用 MagicDNS/HTTPS；首次开启 Funnel 需由用户/管理员在官方网页批准。Windows 下管理 Funnel 通常需管理员权限。插件**不会**自动安装或代你登录 Tailscale |
| 域名 / Cloudflare（仅可选方案） | 只有显式选择 `tunnelProvider: "cloudflare"` 才需要一枚托管在 Cloudflare 的域名与 Cloudflare 授权；Tailscale 默认方案不需要自有域名、Cloudflare 账号或 `cloudflared.exe` |
| Google 账号 | 界面语言 **English (US)**、地区 **美国** 且 18+、**个人 Gmail**（Workspace 账号不行）、已开启「Gemini 应用活动」 |
| 网络 | 能访问 GitHub、gemini.google.com，以及 Tailscale/Funnel（或所选 Cloudflare）；美国住宅 IP 通常是必需的 |

> DSH 的「从 GitHub 仓库地址安装」依赖本机有 `git`。没有 git 时，请改用 Release 页面里的 `.tgz` 下载地址/本地路径安装（见下文）。

## 安装

> 最省事的方式是下面的「方式 A」：把 Release 的 .tgz 直链填进 DSH 的「添加插件」，不需要本机安装 git。

### 方式 A：用 Release 的 .tgz URL 安装（推荐，不需要 git）

1. 打开 DSH → **插件（Plugins）** → 添加插件。
2. 安装来源填最新 Release 的 `.tgz` 直链：`https://github.com/Cpt-Ryo/dsh-gemlatch/releases/download/v<版本>/dsh-gemlatch-<版本>.tgz`（本仓库当前源码版本 **1.1.4**（尚未发布 Release 时请用本地 `npm pack` 的 tgz））。也可以在 [Releases](https://github.com/Cpt-Ryo/dsh-gemlatch/releases) 下载同名文件后填本地绝对路径；若该版本还没有挂出 Release 资产，在仓库根目录运行 `npm pack`，用生成的 `dsh-gemlatch-1.1.4.tgz`。
3. 安装完成后插件默认启用（`autoStart: true`）。首次启用只会自动准备 `gemlatch.exe`（v0.8.0，约 24 MB，下载并校验 SHA-256）与本地 `allowlist.toml` / `secret.key`（默认数据目录 `%USERPROFILE%\GemLatch`；本机已配置 `gemlatchDir` 时用该目录）。默认 Tailscale 方案使用官方已安装的 `tailscale.exe`，**不会要求域名、Cloudflare 授权，也不会下载 `cloudflared.exe`**。只有你显式选择 `tunnelProvider: "cloudflare"` 后，设置/健康页才会提示缺少 `cloudflared.exe`（2026.12.0，约 56 MB）并由 `gemlatch_setup action=auto` 下载校验；已经安装旧版 `gemlatch.exe` 的机器会在下一次检查本地资产时自动升级到 v0.8.0（升级前先 `gemlatch_stack action=stop` 释放旧 exe）。

### 方式 B：从 GitHub 仓库地址安装（本机必须先有 git）

1. 确认 `git --version` 可用（DSH 的 GitHub 仓库安装依赖 git，没有 git 请用方式 A）。
2. 安装来源填：`https://github.com/Cpt-Ryo/dsh-gemlatch`

> **同一个 Cloudflare 账号要装第二台电脑（仅可选 Cloudflare 方案）？** 每台电脑用各自独立的子域名与隧道名：新电脑把 `hostname` 设为尚未占用的子域名（例如 `gemlatch2.example.com`），把 `tunnelName` 设为新名字（例如 `gemlatch-pc2`）。两台机器不要共用同一个 hostname，也不能在没有本机凭据的情况下复用另一台机器的同名隧道。
>
> **Tailscale（默认）装第二台电脑？** 官方客户端登录同一（或另一）tailnet 后，每台机器自动得到自己的 `<machine>.<tailnet>.ts.net` MagicDNS 名，不需要手动分配域名；每台仍需各自完成首次 Funnel 批准。旧机升级 1.0.16 且已有 `hostname`/隧道 ID/受管 `cloudflared.yml` 时，`tunnelProvider:"auto"` 会沿用 Cloudflare；想改用 Tailscale，在设置里显式选 `tailscale` 并保存应用（之后仍可切回，原配置保留）。

## 第一次使用：让 AI 向导带你上手

![五个步骤：准备 Tailscale → 启动向导 → AI 检查并询问 → 接入 Gemini → 体检通过](docs/assets/onboarding-flow.svg)

### 最快路径

1. **先准备 Tailscale（只需一次）**：用[官方 Windows 客户端](https://tailscale.com/download/windows)登录你的 tailnet，确认已启用 MagicDNS 与 HTTPS。个人免费计划就够用。插件不会代装、代登录或绕过官方批准。
2. **在设置页启动向导**：DSH → **设置 → GemLatch**。如果尚未配置完成，页面顶部出现引导卡片，点 **「引导 AI 完成初始配置」**。也可以在新会话里直接输入 `/gemlatch-setup` 后按 Enter。
3. **和 AI 向导一起做几个决定**：向导先只读检查，再问你授权的工作区目录、想用的隧道方案等；只保存你确认的选择。官方登录、验证码和 Funnel 首次批准都由你本人操作；密钥不会写进会话摘要或设置页。
4. **把 Gemini 接上**：专用浏览器第一次可能需要登录 Google（见下方「登录 Gemini」）。然后在 Gemini 的 [Developer Mode](https://gemini.google.com/devmode) 注册自定义 MCP App，名称和一次性 endpoint 按向导提示填写。
5. **体检通过就开始用**：让向导或助手运行 `gemlatch_doctor`（含公网和 CDP 探活），11 项全部 PASS 后，对 DSH 说「用 GemLatch 问 Gemini：……」。之后日常无需重复配置。

> **关于“自动新开会话”**：按钮只调用 DSH 的公开 `uiWorkspace.startSession` API，并用会话级输入 slot 的一次性随机标识确认“这是我们刚预填的请求”。已有的用户草稿或附件绝不会被覆盖或误发；15 秒没等来确切的新会话输入就退回提示，让你手动按 Enter。默认只有 `needsSetup === true` 才显示按钮；已配置好时隐藏。

### 手动步骤（向导也会带你做）

#### 1. 确认 Tailscale 与 Funnel

- 官方 Tailscale 客户端需 **>= 1.38.3**，已登录且 `tailscale status --json` 为 Running；tailnet 启用 MagicDNS 与 HTTPS，Windows 管理 Funnel 通常需要管理员权限。
- `gemlatch_setup action=status` / 健康页初始化卡会区分 `tailscale_missing`、`tailscale_daemon_down`、`tailscale_login`、`tailscale_funnel_approval`、`tailscale_elevation_required`、`tailscale_conflict`，并给对应步骤。
- 首次需要同意 Funnel 时，`gemlatch_setup action=auto` 返回官方 `approvalUrl`。在浏览器完成批准后再次 `auto` 或 `gemlatch_stack action=start`。插件只管理自己有归属标记的本机端口映射，不会执行 `serve reset`，也不停官方客户端。
- 备选 Cloudflare：只有显式把 `tunnelProvider` 设为 `cloudflare` 才需要域名、Cloudflare 授权和 `cloudflared.exe`。缺组件时页面会明确提示原因；`gemlatch_setup action=auto`（或 `cloudflare_login` → `provision`）会下载、校验并启动它。已有旧 Cloudflare 配置的机器升级后 `auto` 会沿用，不中断。

#### 2. 在设置里检查核心字段

- `workspace`：请填一个**真实存在、愿意授权给 Gemini 读写的项目目录**（例如 `D:\\MyProject`）。不要填整个磁盘或包含无关敏感资料的上级目录。
- `mention`：Gemini Developer Mode 中**当前有效** Custom MCP App 的精确名称，默认 `Gemlatch`。它应与自动补全候选的显示名匹配；若换过隧道或重建过连接器，先在 Dev Mode 清理旧的同名/近名 App，不要用 `mention` 去迁就旧候选。
- `tunnelProvider`：新装默认 `auto` 会走 Tailscale；显式 `tailscale` 也可。`tailscalePort` 默认 443（只支持 443 / 8443 / 10000）。Tailscale 模式下不需要 `hostname` / `tunnelName`，相关旧值保留但隐藏。
- `browserMode` 默认 `headless`；`autoStart` 与 `enableBrowserAutoLaunch` 默认开启。其余保持默认即可。改动会先进入草稿，点「保存设置」后才生效。

#### 3. 让助手准备本地资产

在对话里说「调用 `gemlatch_setup` 的 `auto` 动作初始化 GemLatch」，或让向导继续。它会检查/补齐 `gemlatch.exe`（v0.8.0，SHA-256 校验）、`allowlist.toml` 与 `secret.key`。默认 Tailscale 路径不要求也不下载 `cloudflared.exe`。

#### 4. 登录 Gemini 与注册 MCP App

- 专用浏览器默认无头、使用独立 profile；如果从未登录过 Google，调用 `gemlatch_setup action=open_browser` 开一次可见窗口完成登录；之后可在设置里改回 `headless` 并 `gemlatch_stack` 先 `stop` 再 `start` 应用模式。无需使用你平时工作的 Edge。
- 获取一次性 endpoint：让助手调用 `gemlatch_setup action=guide` 或 `gemlatch_stack action=url`。**完整 URL 含密钥**，只粘贴到 Gemini Developer Mode 的对应 App，不要贴到聊天日志、截图或 issue。Tailscale 地址形如 `https://<machine>.<tailnet>.ts.net[:port]/mcp/<key>`。
- 打开 Gemini Developer Mode → 新建/选择 Custom MCP App → 名称填 `mention`（默认 `Gemlatch`）→ URL 填 endpoint。DSH 管理的 v0.8.0 网关会显示 **18 个工具**；以 `gemlatch_doctor` 第 2 项报告的 `/health tools=` 为准。
- 从 Cloudflare 切到 Tailscale 或反向会更换 endpoint：按 `endpointChanged` 提醒在 Gemini 里更新或切换到对应 App。另一方案配置保留，可无损切回。迁移后若保留了两个近名 App，请删除或停用旧的那个；否则 `@` 自动补全可能仍只给出指向旧入口的候选。

#### 5. 可选：预热授权卡 / 自动审批

- 首次对新 App 的写入类工具（如 `safe_patch` / `report_task_done`）会弹 Google 原生 Allow/Deny 卡。可以点一次 **Always allow**，让同一 App 的同一工具以后不再问。`gemlatch_setup action=warmup` 会在一次派单里依次触发 11 个核心工具并核对覆盖率；写入演练净变更为 0，不会运行 `shell_exec`。
- `autoApproveCards` **默认关闭**。显式打开后只在当前这次 `gemlatch_delegate` 生命周期内运行：只对同一 App 的已知工具、只点 Allow / Always allow、绝不自动点 `shell_exec`，单次最多 12 次并有同卡熔断，每次写入 `<logDir>/approval-audit.jsonl`。开启会改变 Google 账号的授权记忆并可能带来风控，请只为信任的任务开启。

---

## 可视化设置与机制健康

入口：DSH 左下角账号菜单 → **设置**（或 `Ctrl + Alt + ,`）→ 左栏 **GemLatch**。页面由插件在 DSH 原生设置中注册，与 DSH 宿主同源同登录，不是另一个网站。

![GemLatch 设置页：真实 DSH 界面，状态总览与 8 项健康](docs/assets/settings-health-dark.png)

### 先看：机制是否在正常运转

打开页面即读一次快速状态，并异步做一次深度只读探活；之后每 10 秒刷新快速状态，标签页隐藏时暂停。**没有数字或空白代表未知，不冒充正常**：

| 健康卡 | 看什么 | 异常时做什么 |
| --- | --- | --- |
| 初始配置与运行资产 | setup 阶段、选定方案的组件/授权/工作区 | 缺资产/工作区/登录时给可执行指引，例如运行 `gemlatch_setup action=auto` |
| GemLatch 网关 | 是否 owned、`/health` 的版本/工具数/委派与活动任务 | 未运行可显式 `gemlatch_stack action=start` 并看真实错误 |
| 本机代理 | 端口、请求、保留注解、工具调用、密钥冲突候选 | 检查本地防火墙/端口占用；候选异常按提示修密钥 |
| 隧道 | Tailscale Funnel 或 Cloudflare 所有权、有效协议、重连/退避 | 区分登录、MagicDNS、Funnel 批准、权限不足或映射冲突 |
| 专用浏览器 CDP | 专用 Edge/Chrome 的 CDP 可达、模式、版本 | 确认 profile/端口/启动项；改了模式要重开专用浏览器 |
| Gemini 网页端 | 深度探活：登录态、输入区就绪、实际 UI 模式/模型是否与配置偏离 | 重新登录；Deep 过期显示未知并降级，点「刷新状态」重探 |
| 密钥一致性 | 代理拒绝的旧 key 前缀/长度/摘要（脱敏） | 用 `gemlatch_setup action=adopt_key` 或更新 Gemini 里的 App URL |
| 自动审批与看门狗 | `autoApproveCards` 姿态、近 24 小时点击、看门狗、两种恢复计数 | 外部未登记点击器会降级提示；本地崩溃与隧道重连分别看 |

- **五态图例**：正常、降级、异常、未运行、未知，图标 + 文字不只靠颜色；异常卡有具体建议。**到期缓存故意显示未知/降级**，直到下次 Deep 成功。
- **只读**：看健康不会启动、停止或修复服务，不会替你点授权卡，不会碰用户自己的浏览器。要启动/停止仍由你明确调用 `gemlatch_stack`。
- **网络边界**：状态来自 DSH 本地认证的 Host 路由，不走公网 MCP 代理；响应 `Cache-Control: no-store` 与 `nosniff`。聚合时按白名单脱敏，不返回 `secret.key` 内容、完整 MCP URL、Cookie、Cloudflare 凭据、会话原文；检查完整 URL 请主动用 `gemlatch_setup action=guide`。

### 再调：38 项设置，真实反映保存与生效

![紧凑的蓝色滑块开关：圆角轨道与白色滑块，切换不会丢失已有草稿](docs/assets/settings-switches-dark.png)

<sub>截图为真实运行界面。这台已配置的电脑为自动处理授权卡显式开启了 `autoApproveCards`；新安装的代码默认仍为关闭。图中「自动点卡默认关闭」指产品默认姿态，蓝色开关表示本机当前选择。</sub>


- **配置分六组**：核心接入（5）、浏览器（6）、授权与审批（2）、隧道/端口/下载（10）、看门狗（3）、专家路径与调优（12，默认折叠）。共 **38 项**，与 Config schema 和 `lib/config.mjs` 默认值同源。
- **开关是紧凑滑块**：`32×18` 圆角轨道 + `14×14` 白色滑块，开态对齐 Deep PTC 的蓝色强调，关态灰色；仍有原生 `role="switch"`、`aria-checked`、`aria-label`、键盘 Space/Enter、禁用态与减少动效支持。切换开关与文本/数字输入走同一份草稿，不改变既有保存逻辑。
- **草稿保护**：单字段/整组恢复默认、只改草稿；保留「撤销修改」「仅看已修改」。切方案时隐藏字段的草稿仍保留并计数。校验错误、网络中断、版本冲突都不会清空你的输入；关键宿主机字段恢复默认先确认。
- **保存状态不撒谎**：请求带 revision，别处改了会提示冲突并提供「载入最新值」或「用我的草稿覆盖」；需要重启时默认勾选「保存后自动应用并重启托管栈」，有活动任务会提醒可能中断。页面区分 `saved_applied`（已保存并应用/下次派单生效）、`saved_pending_restart`（已存等待重启）、`saved_needs_browser_restart`（还需重开专用浏览器）、`saved_stack_failed`（落盘但栈没起来，显示真实错误）。刚启动未在本页保存时显示「本次启动后尚无保存操作」，不误报未运行。
- **字段随方案显隐**：Tailscale 只显示适用字段；Cloudflare 字段保留但隐藏。改 `browserMode` / `browserExe` / `browserProfileDir` / `cdpPort` / `offscreenBrowserWindow` 等浏览器参数后，`stop` 不强杀专用浏览器；按页面引导重开才会用新参数。

<details>
<summary><strong>展开：常用设置项速查</strong></summary>

| 字段 | 默认 | 作用 / 注意 |
| --- | --- | --- |
| `workspace` | 空，首次必填 | Gemini 唯一可读写的授权目录；只接受你明确填写的已存在文件夹。 |
| `mention` | `Gemlatch` | Gemini 里 Custom MCP App 的名字；改后要同步改 App 名称/选择。 |
| `enableTunnel` | `true` | 关闭后只留本机 `127.0.0.1:<proxyPort>`，Gemini 网页端无法远程连接。 |
| `tunnelProvider` | `auto` | 新装选 Tailscale；检测到旧 Cloudflare 域名/隧道 ID/受管配置时沿用 Cloudflare。显式 `tailscale`/`cloudflare` 优先，切换保留另一方案字段。 |
| `tailscalePort` | `443` | 仅 Tailscale：Funnel 端口只支持 443 / 8443 / 10000。 |
| `tailscaleExe` / `tailscaleHostname` | 空（自动） | 仅专家/特定环境覆写；一般不用填，主机名必须是合法 `*.ts.net` 裸名。 |
| `hostname` | 空 | 仅 Cloudflare：托管在 Cloudflare 的裸域名；Tailscale 忽略旧值。 |
| `tunnelName` / `tunnelId` | `gemlatch` / 空 | 仅 Cloudflare：命名隧道与可选 UUID；多台电脑不要共用同名但无本机凭据的隧道。 |
| `tunnelProtocol` | `auto` | 仅 Cloudflare：优先 QUIC，被 TUN/VPN 拦截就自动回落 HTTP/2 并记住，也可固定。 |
| `browserMode` | `headless` | `headless` 真无头；`background` 有头最小化（可被召回，非无头）；`visible` 正常窗口，用于手动诊断。改后要整套 `stop` → `start`。 |
| `offscreenBrowserWindow` | `false` | 实验选项：仅 `background`/`visible` 时改用屏外坐标并抑制后台节流；`headless`/forceVisible 优先。 |
| `autoStart` / `enableBrowserAutoLaunch` | `true` / `true` | DSH 启动时自动拉起托管栈与专用浏览器。 |
| `autoApproveCards` | `false` | 自动点 Google 原生 Allow 卡。四重守卫、单次 delegate 生命周期、同 App 已知工具、安全硬边界与审计；高风险，默认关。 |
| `autoApproveMode` | `always` | `always` 优先 Always allow，找不到才 Allow once；`once` 只用本次。 |
| `proxyPort` / `gatewayPort` / `cdpPort` | 3006 / 3007 / 9222 | 本机端口，三者必须不同。 |
| `uiMode` / `webModel` | `task` / `Neon` | 派单目标页面模式与模型，`webModel` 必须与 Gemini 页面实际所选一致；健康页会指出偏离。 |
| `downloadMirrorBase` | 空（官方 GitHub） | 可选下载镜像前缀或 `{url}` 模板；失败/哈希不符自动回退官方源，支持 `.part` 断点续传与进度。 |
| `watchdogEnabled` / `watchdogIntervalMs` / `watchdogMaxRestarts` | true / 15000 / 5 | 看门狗巡检；本地 gateway/proxy 崩溃消耗重启配额，隧道断线独立退避 5→10→20→30→60 秒，不互相拖累。 |
| `gemlatchDir`、`browserProfileDir`、`gemlatchExe`、`browserExe`、`tailscaleExe`、`cloudflaredExe`、`allowlistPath`、`keyFile`、`cloudflaredConfig`、`logDir`、`runtimeDir`、`ssePingMs`、`sseCloseMs` 等 | 自动/默认 | 高级路径与 SSE 调优，大多无需改；设置页专家分组逐项有说明和默认值。`keyFile`/`runtimeDir` 只显示路径，不展示文件内容。 |

</details>

> 完整实现与 API：见 [docs/DETAIL.md](docs/DETAIL.md)。设计来源：[settings 1.0.15](docs/DESIGN-1.0.15-SETTINGS.md)、[Tailscale 1.0.16](docs/DESIGN-1.0.16-TAILSCALE.md)、[1.1.0 开关与 AI 向导](docs/DESIGN-1.1.0.md)；设计对照与偏差见下文「版本 1.1.0 变化」。

---

## 工具

| 工具 | 作用 |
| --- | --- |
| `gemlatch_setup` | 首次引导：`status`（缺什么 + `downloads` 进度/速率/ETA）/ `auto`（下载、校验、建隧道、启动、拉浏览器）/ `cloudflare_login` / `provision` / `open_browser` / `warmup`（一次 delegate 内预热 11 个工具并核对覆盖率）/ `adopt_key`（把 Gemini 里旧 App 的 key 安全接回本机，需带 `keyPrefix`）/ `guide`（中文步骤+endpoint）/ `configure`（经 DSH 配置编辑器保存配置并重启链路） |
| `gemlatch_stack` | `status` / `start` / `stop` / `restart` / `url` / `ensure_browser` |
| `gemlatch_delegate` | 向 Gemini 派单并返回 `report`（默认新对话；支持 `conversation`（指定目标会话）、`continue`、`force`、`template`、`workspace`、`uiMode`、`webModel`、`timeoutSec`）。内部会等 Gemini 就绪、处理 exit 12/15 的一次自动恢复；开了 `autoApproveCards` 时 exit 4 会先尝试点卡再续跑（最多 3 轮，遇登录/验证码立即停），结果附 `autoApprovals`。长任务可加 `async: true` 立即拿 `jobId`，之后只传 `jobId` 查询；详见下节 |
| `gemlatch_doctor` | 11 项体检：文件、网关 health、代理、安全边界、tools/list 注解、隧道、公网探活（可选）、CDP/登录态、自动点卡姿态 + 无外部 approve-agent、配置一致、MCP key 一致性（发现旧 key 时给出前缀与两条修法） |
| `gemlatch_setup_guide` | 旧版 Developer Mode schema 同步 / 一次性 Always allow 预热指南（含 CUA 配方） |

日常你只需要在对话里说「用 GemLatch 问 Gemini：……」；助手会调 `gemlatch_delegate`。

### 内嵌初次配置技能 `gemlatch-setup`

插件 1.1.4 自带一份中文引导技能 [`skills/gemlatch-setup/SKILL.md`](skills/gemlatch-setup/SKILL.md)，跟随 npm 包/tgz 离线安装。宿主提供 `ctx.skills` 时由 `lib/setup-skill.mjs` 以 bundled provider 注册：

- 可以直接在 DSH 新会话输入 `/gemlatch-setup`，也可以从设置页的未配置卡片点击按钮自动开启会话。
- 技能只给你一份有顺序的操作剧本：**先只读查看真实状态 → 解释选项并征求你的决定 → 仅保存你确认的字段 → 官方登录/授权由你本人 → 最后 `gemlatch_doctor` 全绿才收尾**。它不代填密码/验证码，不把完整 endpoint 或密钥写入摘要，也不会自动同意高风险选项。
- 不是新的 DSH 工具；原有五个工具与默认值保持不变。宿主没有 skills 服务时自动跳过注册，原有设置/健康与手动配置路径仍可用。


### 异步长任务（`async: true`）

8–15 分钟的深度推理容易超过 DSH 单次工具调用的耐心上限，可让助手以异步方式提交：

```jsonc
// 1) 提交（默认 false，仍然走原来的同步返回）
{ "async": true, "prompt": "……", "timeoutSec": 900 }
// → { "jobId": "dgj_…", "status": "running" }

// 2) 查询：同一工具只带 jobId，不会再派一次单
{ "jobId": "dgj_…" }
// 运行中 → { "jobId": "…", "status": "running" }
// 完成   → { "jobId": "…", "status": "completed", "ok": true, "finishedAt": "…", "result": { /* 与同步 gemlatch_delegate 相同的 ok/exitCode/policy/report/autoApprovals */ } }
// 子进程异常 → { "jobId": "…", "status": "failed", "error": "…" }
```

每个任务在独立的 Node 子进程中执行，提交后立即返回；规格与最终结果保存在 `<runtimeDir>/delegate-jobs/`（超过 7 天的已完成任务会自动清理），所以重启 DSH 后仍可用 `jobId` 读回结果。子进程只从父进程取得配置，不会复制 `secret.key` 的内容；父 DSH 进程仍负责网关/代理/隧道的托管，子进程只做这一次 delegate（含可选的审批、就绪等待）。`status: "completed"` 只表示任务已结束并给出了结果，任务本身成功与否看 `ok` 与 `result.exitCode`。任务进程若崩溃没有写出结果，查询返回 `status: "failed"` 并说明没有结果文件。

> 普通状态/配置/未就绪报错里的 `endpoint` 只显示密钥前 4 位和长度（防止口令写入日志）。需要完整 URL 时用 `gemlatch_setup action=guide` 或 `gemlatch_stack action=url`，只把它贴进 Gemini 的 Developer Mode，不要外传。

### 指定目标会话与重启后的自动续聊（1.0.12 起；1.0.13 兼容较早会话）

`gemlatch_delegate` 新增可选 `conversation` 参数，可选两种写法，二选一：

```jsonc
// A. 完整 Gemini 会话 URL：已打开就复用，未打开就在当前专用浏览器中新开标签页，再只向它派单
{ "prompt": "继续核对第 3 节", "conversation": "https://gemini.google.com/app/3d79f93f671689d1" }

// B. 当前已打开的某个 Gemini 标签页的标题：忽略大小写、空白差异和末尾的 " - Google Gemini"
{ "prompt": "把结论写短一点", "conversation": "Dsh-gemlatch 插件功能优化方案" }

// C. 不指定目标时，继续上一次保存的会话（默认行为，向后兼容）
{ "prompt": "接着刚才的做", "mode": "continue", "force": true }
```

- **显式指定优先于保存的指针**。`conversation` 自带 `continue` 语义：不写 `mode` 即可；写 `mode: "new"` 与之冲突，会返回 `ok:false / exitCode:1 / policy.status:"conversation_target_error"`，不会发出任何请求。
- **URL 白名单**：只接受 `https://gemini.google.com/app/<id>`（也接受 `/u/<n>/app/<id>` 并规范成 `/app/<id>`；查询串、锚点会被忽略）。`http`、其它域名、`javascript:`、没有会话 id 的 `/app` 一律拒绝。显式 URL 指向的会话未打开时，插件通过 CDP `/json/new` 新建标签页，不会导航或占用任何现有（可能是你正在打字的）标签页。
- **标题精确匹配**：只匹配当前打开且 URL 合法可寻址的 Gemini 会话页；同名标题对应两个不同会话 URL 时返回 `conversation_ambiguous`，找不到返回 `conversation_not_found`，错误里带 `error.candidates`（可用标题与 URL），方便换用完整 URL。不会再猜一个「最像的」发出去。没有打开的标签页时，请用完整 URL。
- **重启后自愈**：`mode:"continue"`（或 `conversation`）会读取工作区 `.mcp-trash/delegate-session.json` 里的 `chat_url`，不信任可能过期的 `target_id`；该会话标签还在就复用；完整重启后标签没了就按 URL 重新打开，然后给上游 `gemlatch.exe delegate` 传 `--continue --tab-url <url>`。上游附着到该标签并重新写回 `delegate-session.json` 的 `target_id`，不需要再手工改运行时文件。没有保存过会话时返回 `no_saved_conversation`，不会默认发到某个无关会话。
- **浏览器没起来时**：`enableBrowserAutoLaunch:true` 下会先走已有托管入口拉起专用浏览器并等 Gemini 就绪；不可用则返回 `exitCode:12`、`policy.status:"cdp_unavailable"`（可重试），不会退回任意标签页。
- 成功结果新增 `conversation: { matchedBy: "saved"|"url"|"title", url, canonicalUrl, title, createdTab, legacyGateFallback? }`，可看出这次实际发到了哪。`async:true` 也支持 `conversation`（保存在 job spec 中，由子进程按同样规则解析）。审批点的 exit 4 自动续跑沿用同一个 `--tab-url`，不会漂移到别的会话。
- **较早会话缺 UI 模式元数据时（1.0.13）**：上游 v0.8.0 对较早的对话可能先拒发，返回 `exitCode:13` 且 `report.detail` 含 `cannot verify required --ui-mode 'chat' on --continue tab (saved session ui_mode: None)`。插件只在已通过安全解析的 `conversation` 或 saved `chat_url` 目标、且命中这条精确缺失元数据原因时，对**同一个标签、同一个 `--tab-url`** 自动重试一次：保留 `--continue --tab-url`，仅去掉可选的 `--ui-mode` / `--web-model` 门禁。真正的 UI 模式或模型不匹配、未解析到合法目标、登录/CAPTCHA/授权卡等其它失败都不会走此回退。触发时结果为 `retried:true`，`conversation.legacyGateFallback:true`；回退由上游成功响应证实，不伪造 saved 元数据。
- 单元测试覆盖 URL 白名单与规范化、标题精确匹配/歧义/缺失、保存指针读取、复用或新开标签、`--tab-url` 只用于 continue、冲突/无效目标在调用外部程序前即被拒绝，以及真实 HTTP 模拟 CDP 的 `PUT /json/new` 新标签页；1.0.13 另用假上游可执行文件 + 假 CDP 做集成测试，确认真实 UI 不匹配不重试，只有缺元数据的旧会话走同一标签的无 UI 门禁回退。实现见 `lib/conversations.mjs`；CDP 新标签打开函数 `openCdpTarget` 在 `lib/cdp.mjs`；回退判定与重试在 `lib/dispatcher.mjs`。

## 它如何工作

```
Gemini Web ──HTTPS──┬──> Tailscale Funnel（默认）──> 本机 Funnel 映射 127.0.0.1:3006
                   │      https://<machine>.<tailnet>.ts.net[:port]/mcp/<key>
                   │
                   └──> Cloudflare 命名隧道（仅可选）──> cloudflared ──> 127.0.0.1:3006
                                                                 │
                                                                 v
                                       127.0.0.1:3006  glm 代理（保留工具注解、修 schema、HEAD 探活）
                                                                 │
                                                                 v
                                       127.0.0.1:3007  gemlatch.exe 网关（--root workspace --enable-delegate）
                                                                 │
                                                                 v
                                                            你的 workspace
```

- DSH 插件（本仓库）负责：下载/校验 `gemlatch.exe`、生成 key/allowlist、选择并托管隧道方案、启动/看门狗、设置与健康页、DSH 工具。Tailscale 路径只封装官方 `tailscale` CLI（Funnel），不安装客户端、不执行 `serve reset`、不改系统后台服务；只撤销自己带归属标记的端口映射。Cloudflare 路径仍复用原有授权/provision/协议回落。
- `gemlatch.exe` 是运行时从官方 GitHub Release 下载的未修改可执行文件，不随本仓库分发；`cloudflared.exe` 同样是官方未修改文件，但**只有显式选 Cloudflare 才下载**。Tailscale 客户端由用户按官方渠道安装，不由插件分发或静默安装。
- 稳定公网地址 = 固定 App = Google 对「Always allow」的记忆得以保留；Tailscale 用本机稳定的 MagicDNS `*.ts.net` 名，Cloudflare 用固定 `hostname`。从旧 Cloudflare 切到 Tailscale（或反向）会换 endpoint，需要按 `endpointChanged` 提示在 Gemini Dev Mode 更新/切换到对应 App；原方案配置会保留以便切回。

## 安全边界

- 默认 `allowlist.toml` 中 `allow_shell_exec = false`：Gemini 只能在工作区内使用只读工具 + `safe_patch` / `scoped_exec` / `rollback_last` 等 18 个工具（v0.8.0 新增只读 `code_context`、6 个 `batch_*` 编排工具与 `workspace_switch`）。
- 读不到 `.env`、`id_rsa*`、`*.pem`、`*.key` 等敏感文件；疑似密钥会被替换为 `[REDACTED]`。
- `secret.key` 就是 URL 口令（43 位随机串），不要泄露、不要提交到 git。本仓库的 `.gitignore` 已忽略它。Tailscale Funnel 暴露的公网入口仍是同一个 43 位 key 保护的 MCP 代理，没有额外的 Google OAuth 层；完整 URL 泄露等同泄露该工作区受控工具访问权。
- 代理只接受当前方案的 Host（Cloudflare 为 `hostname`；Tailscale 为本机 MagicDNS 名，非 443 时含端口）；带 `x-forwarded-for` / `x-forwarded-host` / `tailscale-user-login` 等转发头的本机 `/_proxy/stats` 请求被拒绝，公网 `/health` 保持 403。健康页与状态接口只返回脱敏摘要，不返回完整 endpoint/key。
- 写操作会在 `safe_patch` 前自动做快照，`rollback_last` 可撤销上一步。
- 默认**不会**自动点 Google 的 Allow/Deny 授权卡（`autoApproveCards` 默认 `false`）。新安装默认 `browserMode=headless`，不会弹出桌面窗口抢键盘；这台机器若由用户在设置中显式启用 `autoApproveCards:true`，即为下面描述的受限自动点卡。打开 `autoApproveCards` 后仍是受限行为：只在单次 `gemlatch_delegate` 生命周期内（`AbortSignal` + `try/finally`，绝不常驻）、只对该 App、只点 Allow / Always allow，正向文案匹配失败或同容器没有拒绝按钮就不点，`shell_exec` 是硬红线，单次上限 12 次并带熔断，每次点击写 `<logDir>/approval-audit.jsonl`；`gemlatch_doctor` 第 9 项会如实报告当前姿态。
- 任何情况下都不绕过登录、2FA、验证码；检测到登录页或 reCAPTCHA 立即放弃。
- 本仓库不包含、也不会上传你本机的 GemLatch 数据目录（默认 `%USERPROFILE%\GemLatch`，本机可为 `D:\Software\GemLatch`）、`~/.cloudflared`、secret.key、Tailscale 登录态或浏览器登录态。

## 退出码（`gemlatch_delegate` 的 `exitCode`）

```
0 成功   2 失败   3 需要回答   4 需要人工（授权卡/登录/验证码）
5 超时   6 已取消  7 完成但未调用 report_task_done
10 网关不可达  11 工作区冲突  12 CDP 不可用  13 模式/模型不匹配
14 交叉审核被拒 15 限流
```

注意：上游也把 `@mention` 未选中归入 `exitCode:12`，所以请同时看 `policy.status`。真正的 CDP/页面未就绪仍为 `cdp_unavailable`（保留一次有界重试）；已弹出菜单却无精确候选为 `mention_not_found`（不重试）；`menu_not_found` / `chip_not_confirmed` 仍失败时为 `mention_selection_failed`（有界重试后不重试）。

## 常见问题

- **派单很快失败，`exitCode:12` / `policy.status:"mention_not_found"`（`report.detail` 含 `stage=option_not_clicked, candidates=[…]`）？** 这次不是 CDP 故障：Gemini 的 `@` 菜单已弹出，但可见候选没有显示名精确匹配配置的 `mention`。从旧 Cloudflare 入口迁移到 Tailscale 后，Google 账号里残留的近名旧 App 可能让自动补全只给出旧候选。**不要盲目把 `mention` 改成那个候选**：它可能指向已停用隧道，任务会「发出」却永远没有工具调用，随后空等直到超时/无报告。安全恢复：① 打开 `https://gemini.google.com/devmode`，核对当前有效连接器并删除/停用旧重复项；② 或在有效连接器上选择 `More options → Use now`，然后把这个已验证会话的 URL 作为 `conversation` 交给 `gemlatch_delegate` 续跑。插件不会猜测或点击名称不同的候选；返回的 `mentionFailure` 只含脱敏的 mention/stage/candidates，`retryable:false`。
- **设置页没显示「引导 AI 完成初始配置」按钮？** 它只在服务端确认 `needsSetup: true`（至少一项真实配置未完成）且插件页面已加载时显示。已经配置完成（ready）或状态未知/离线时故意隐藏；若卡片出现但按钮灰色，是宿主未提供 `skills` 服务或内嵌技能未加载，可刷新/重载插件，或直接新建会话手动输入 `/gemlatch-setup`。
- **点了引导按钮，为什么有时只预填没自动发送？** 按钮会新开 DSH 会话并预填带 8 位一次性标识的 `/gemlatch-setup` 请求；仅当会话输入框在 15 秒内严格等于这段请求、无附件、你已有草稿被 `keep` 保留时，协调器才提交一次。若看到只预填的提示，请在新会话按 Enter 或再点一次；它绝不覆盖你已有草稿，也不会重复发送。
- **设置页健康总览过一会从「正常」变「降级」？** Deep 探活结果缓存 60 秒，过期后 Gemini 卡显示「未知 · 上次结果已过期」，总体就如实降级；点页面顶部「刷新状态」立即重探。快速轮询只读缓存，不会每 10 秒反复打扰 Gemini。真正掉线会显示异常/未运行和具体原因。
- **设置保存了但浏览器参数没变？** 浏览器相关字段只保存不会自动杀浏览器；用 `gemlatch_stack action=stop` → `start` 重开专用浏览器。停止不会关闭你平时用的 Edge，也不会关闭专用浏览器进程本身时需按页面/故障指引关闭该专用窗口（不是用户浏览器）。
- **滑块开关怎么用键盘切？** 聚焦开关后按 Space/Enter，与点击一样只进入草稿或撤销；打开/关闭状态由读屏 announce，旁边的文字标签仍然可点击。
- **安装时提示 git 相关错误**：安装 git 后重试，或用 Release 的 .tgz 地址安装。
- **装完不懂为什么还不能用 Tailscale**：默认需要官方客户端已安装并登录、MagicDNS/HTTPS 可用，且首次在官方批准页同意 Funnel。`gemlatch_setup action=status` / 设置页初始化卡会分别显示 `tailscale_missing`（去 tailscale.com 安装，插件不代装）、`tailscale_login`（在官方客户端完成 SSO）、`tailscale_funnel_approval`（打开返回的官方 `approvalUrl` 批准，再 `gemlatch_stack start`）、`tailscale_elevation_required`（在管理员权限运行或按提示手动配置）、`tailscale_conflict`（端口已有别人的映射，换 `tailscalePort` 或手工解决，插件不覆盖）。
- **没有自己的域名 / 不想用 Tailscale，可以吗？** 可以。默认 Tailscale 不需要自有域名/Cloudflare；若偏好 Cloudflare，在设置把 `tunnelProvider` 设为 `"cloudflare"`，填 `hostname`/`tunnelName` 并授权；只有这时才提示并下载 `cloudflared.exe`，不会在默认路径要求它。旧版升级若已有 Cloudflare 配置，`auto` 会继续沿用而不中断。
- **Tailscale 与 Cloudflare 可以来回切吗？** 可以，显式选择优先于旧配置。切换会重配并重启托管栈、更换 endpoint，需要按 `endpointChanged` 提示在 Gemini Dev Mode 更新或切换到对应 App；另一方案的字段保留（Tailscale 模式下隐藏），不会删除。
- **`gemlatch_setup` 返回 `stage: "set_hostname"`（仅显式选 Cloudflare）**：去插件设置填 `hostname` 并保存。
- **`stage: "set_workspace"`**：去插件设置填一个已存在、愿意授权给 Gemini 的文件夹路径（如 `D:\MyProject`）并保存。插件不再把 DSH 的 profile 当前目录当成默认工作区。
- **`tunnel-credentials-missing` / `tunnel-name-invalid`（仅 Cloudflare）**：同账号的另一台机器已有同名隧道但本机没有它的凭据。把 `tunnelName` 与 `hostname` 都换成一个新的（见上方「第二台电脑」提示），再调 `gemlatch_setup action=auto`。
- **`stage: "cloudflare_login"`（仅显式选 Cloudflare）**：看 Cloudflare 授权页有没有弹出来（被拦就去浏览器窗口里完成）；完成后再次调用 `auto`。
- **`stage: "cloudflare_provision"`（仅显式选 Cloudflare）**：再调 `auto` 即可（或 `provision`）。
- **Gemini 页面打不开 / 账号不符合**：见上方硬性前提；地区、语言、账号类型不对 Gemini 会拒绝开启 Developer Mode。
- **每次重启都要重新授权？** 不会。固定的公网地址（Tailscale MagicDNS 名或 Cloudflare `hostname`）使 Gemini 里同一个 Custom MCP App 的 Always allow 得以保留。换隧道方案或改域名/主机名会换 endpoint，需要切换到对应的 App。
- **改了 `browserMode` 或 `offscreenBrowserWindow` 没生效**：浏览器进程一旦起来就不会自己换参数，改完要用 `gemlatch_stack action=stop` + `action=start`（或直接关掉那个 Edge 窗口）才会按新参数重开。
- **浏览器重启后第一次派单报「blocked by a permission policy change」**：Google 对新会话偶发这个提示，其实权限都还在，下一次就好。插件已自动重试一次（`exitCode=2` 且报告命中该文案时），无需手动干预。
- **`scoped_exec` / `git_diff` 报 `program not found`**：`gemlatch.exe` 由 DSH 拉起，继承的是 DSH 启动那一刻的 PATH 快照。之后新装的 git / node 等工具在网关里看不到，重启 DSH 主机即可。
- **点了 Always allow 仍返回 exitCode 4**：`gemlatch.exe` 看到屏幕上有授权卡就会报 `needs_human`，即使那张卡刚刚被回答（Google 会把按钮留在原地、只置灰）。插件已经做了三件事：把「按钮全置灰」判定为已回答、点击后在原标签页轮询直到卡片消失（最长 6 秒）、以及用 `--continue --force` 最多补两次「推一把」。仍失败说明卡片确实没被接受，看 `approval-audit.jsonl` 与 `gemlatch_setup action=status` 的 `geminiReadyReason`。
- **改设置后没生效**：等 3–5 秒；如果仍不行，查看 `gemlatch_setup action=status` 的 `stage`（可能要补 `workspace`；只有显式 Cloudflare 才要 `hostname`），再调 `gemlatch_setup action=auto`。改 `tunnelProvider`/`tailscalePort` 等需要重启托管栈，页面默认勾选自动应用并会如实显示 `saved_stack_failed`。

## 卸载

DSH → 插件 → dsh-gemlatch → 卸载（或关闭开关）。停用会停掉它拉起的网关/代理/隧道；若当前是插件拥有的 Tailscale Funnel，会对自建端口调用 `tailscale funnel off` 并删除自己的归属标记（不会停 Tailscale 服务、不会 `serve reset`，也不会卸载官方 Tailscale 客户端或删除你的 Cloudflare 凭据）。想彻底清理可以手动删 GemLatch 数据目录（默认 `%USERPROFILE%\GemLatch`）、`%USERPROFILE%\.cloudflared` 以及专用浏览器 profile —— 删除前请确认里面没有你还要用的映射/登录态。

## 结构

```
index.js                    主机入口：Config schema、5 个工具、生命周期与可选 webServer/skills 注册
client.js                   设置与机制健康页；紧凑滑块；未配置引导卡片；一次性会话协调器（纯 React.createElement，无构建）
skills/gemlatch-setup/SKILL.md  内嵌中文 AI 初次配置向导技能
lib/setup-skill.mjs       技能 provider 注册、frontmatter 读取、onboarding 三态推导
lib/tailscale.mjs          官方 tailscale CLI 只读检查、Funnel owned 生命周期、归属标记、错误分类
lib/settings-service.mjs   38 字段/6 组元数据、校验、revision、影响分析（Host/Client 共用）
lib/health-aggregator.mjs  8 卡只读聚合；Fast/Deep/Public 分层、TTL、single-flight、脱敏
lib/web-routes.mjs         DSH 认证路由：GET state/health、POST config
lib/supervisor.mjs         网关/代理/隧道/专用浏览器托管、双 Provider、看门狗
lib/dispatcher.mjs         派单退出码状态机、会话预检、审批恢复、thinking cutoff
lib/conversations.mjs      URL/标题解析、歧义拒绝、保存会话指针、标签复用/新开
lib/card-approver.mjs      Allow 卡识别、屏外滚动、单在途、熔断与审计
lib/bootstrap.mjs          资产下载校验（断点续传/进度/镜像）、allowlist/key、setup 状态机
lib/proxy.mjs              保留注解的 MCP 代理、Host/转发头边界、mismatch、有界日志
lib/doctor.mjs             11 项体检
lib/config.mjs             配置归一化与默认值
lib/cdp.mjs                零依赖 CDP 客户端与标签页/窗口辅助
templates/allowlist.toml   官方默认 allowlist（shell_exec 关闭）
docs/DESIGN-1.1.0.md       Neon 的 1.1.0 设计：开关、技能、三态卡片、公开 API 协调器
docs/assets/               架构图、流程图与真实设置页截图
test/unit.onboarding.test.mjs          技能读取/注册/onboarding 三态 5 条
test/unit.settings-client.test.mjs      真实有状态渲染：滑块、草稿保留、引导按钮、协调器、Provider 显隐
test/unit.settings.test.mjs             元数据/校验/聚合/缓存/安全路由/保存/技能与 onboarding 集成
test/unit.tailscale*.test.mjs           Tailscale 状态机、所有权、Host 安全与代理回归
test/unit.test.mjs / unit.cdp.test.mjs 既有行为回归（CLI/下载/看门狗/审批/续聊等）
```

## 开发验证

```powershell
npm test
```

`npm test` 运行 8 个测试文件：`test/unit.test.mjs`、`test/unit.cdp.test.mjs`、`test/unit.settings.test.mjs`、`test/unit.settings-client.test.mjs`、`test/unit.tailscale-proxy.test.mjs`、`test/unit.tailscale.test.mjs`、`test/unit.onboarding.test.mjs`、`test/unit.tab-hygiene.test.mjs`。**共 190 条用例**；1.1.1 原有的 156 条、1.1.2 的 17 条、1.1.3 的 17 条全部保留。1.1.4 在原有 doctor 探针、健康聚合与端到端体检用例上补充“旧版模式开关缺失（`not-exposed`）”正常态、已观测模式/模型漂移 WARN、未登录/输入未就绪/模型未知仍 fail-closed 的断言，并继续保留暗色对比度、保存校验、审批、续聊、下载、无头与 Tailscale 回归。

真实界面运行还需按 [docs/DETAIL.md](docs/DETAIL.md) 的说明打包并在本机 DSH profile 安装。设置页上线前实测：宽屏深/浅色、390px 窄屏、真实键盘输入、校验错误草稿保留、保存并重启后 watchdog 值回原、未配置三态卡片、真实按钮拉起会话并加载技能。未在 README 中放入包含个人侧栏信息或密钥的原始全屏截图；`docs/assets/` 中为脱敏/裁切后的插件画面与自绘 SVG。

---

## 版本 1.1.4 变化

1. **不再把已退役的 UI 模式开关报成长期 WARN**：`gemlatch_doctor` 的 `8_cdp_gemini` 过去总显示 `ui_mode=unknown` 并告警，提示“检查页面是否加载完”却永远无法消除。真机 `probe-cdp` 返回 `logged_in=true`、`input_ready=true`、`ready_state=complete`、`web_model=Neon`、`page_lang=en`，只有 `ui_mode: null`；当前英文 Gemini 输入区只有统一的 `Open mode picker, currently Neon`，没有旧版 Chat/Task 切换控件。上游 v0.8.0 与对照验证的 v0.8.3 都返回 `null`。1.1.4 在登录、输入区、英文页面与模型都已确认时，把缺失的旧模式开关记为 `ui_mode=not-exposed` 并判为 PASS；不猜测、不伪造为 chat 或 task。
2. **真实异常仍然告警**：只有 `ui_mode=not-exposed` 是正常态。已观测到 `chat`/`task` 但与配置 `uiMode` 不同、页面 `web_model` 与配置 `webModel` 不同、模型未识别、非英文页面仍无法识别模式、未登录或输入区未就绪，都会继续 WARN 并给出可操作提示。健康页 `gemini_web` 卡只在模型与登录/输入均确认且模式不适用时显示正常；无法解释的 `ui_mode=unknown` 仍保持降级，不会误报全绿。
3. **边界与兼容**：不修改上游 `gemlatch.exe`（仍固定 v0.8.0）、不新增设置项或依赖、不改默认值与派单的 legacy gate 回退逻辑；上游原始 `probe-cdp` 字段保持原样。修改集中在 `lib/doctor.mjs` 的 `evaluateGeminiProbe` 与 `lib/health-aggregator.mjs` 的 `buildGeminiHealth`。
4. **验证与记录**：`npm test` 8 个测试文件 **190 条用例全部通过**；部署后本机 `gemlatch_doctor` 由 `10 PASS / 1 WARN` 变为 **11 PASS / 0 WARN / 0 FAIL**，`gemini_web` 健康卡恢复 `ok`。根因证据、测试范围与真机结果见 `docs/DETAIL.md`、`gemlatch/acceptance/gemlatch-acceptance-1.1.4.md` 与交接 §25。1.1.4 仅本地，未推送 GitHub、未建 tag 或 Release。

---

## 版本 1.1.3 变化

1. **闲置 Gemini 标签自动回收**：长程任务里 Gemini 每次派单都会新开标签且从不回收，专用无头浏览器最终被拖垮。1.1.3 新增 `lib/tab-hygiene.mjs`：派单结束后清扫，并在 ≥10 个 Gemini 标签时于派单前紧急清扫（单次最多关 5 个）；headless 保留上限 2、可见浏览器 4，同 canonical URL 的重复会话合并，永远至少留 1 个 Gemini 标签。零新增配置项、零持久标签表。
2. **安全探针 fail-closed**：每个候选标签都经 CDP 只读探针确认「未在生成、没有草稿、没有待处理的 Allow/Deny 卡片、不是守卫页、可见模式下未聚焦」才关闭；探针异常/超时即跳过。后台标签可能被 Chrome 冻结，首次求值需要唤醒，故探针超时放宽到 4 秒并在 `probe_failed` 时重试一次（仍失败则跳过）。存在其他活跃异步任务或网关任务时不清扫；以需人工处理的退出码（3/4/5/7/15）结束时不清扫。清扫失败永不影响派单结果。
3. **可观测性**：`gemlatch_stack action=status` 增加只读 `tabHygiene`；设置页 `browser_cdp` 健康卡暴露 `openTabs`/`openGeminiTabs`/`lastSweepAt`/`lastSweepClosed`/`lastSweepReason`，≥15 个 Gemini 标签时降级告警；清扫只在有动作时往 `gemlatch-suite.log` 写一条脱敏 `tab-hygiene-sweep`（不含 URL/标题）。
4. **验证与交付记录**：8 个测试文件共 **190 条用例全部通过**（旧 173 条全保留 + 新增 17 条）；真机连续 4 次派单均 exit 0，派单后 Gemini 标签数稳定为 2（详见 `docs/DETAIL.md` 与验收记录）。设计稿 `docs/DESIGN-1.1.3-TAB-HYGIENE.md` 来自既有 GemLatch 讨论会话（复用而非新开会话）。1.1.3 仅本地，未推送 GitHub、未建 Release。

---

## 版本 1.1.2 变化

1. **并入真实环境修复包**：从 1.1.1 基线手工重放并保留 `@mention` 失败防误重试修复；新增日志有界轮转（覆盖启动与看门狗重启安全时机）、Tailscale 只读检查的 5 秒 TTL/single-flight 缓存、探针模型名去 Material 图标后缀、浏览器路径复用的参数修正、已安装压缩包/临时目录清理，以及预热时以实际 `/health` 的 `delegate` 能力为准。
2. **未知不再报绿**：Doctor 第 8 项仅在登录、输入区、`ui_mode` 与 `web_model` 均实际可观测时 PASS；本地化页面或无法识别的模式/模型返回 WARN 并给下一步。健康页的 Gemini 卡同样将“已登录但模式/模型未识别”标为降级，仍保留真实不一致时的明确原因；状态不再用配置值填补未观测值。
3. **缓存与并发状态收紧**：Tailscale 检查缓存在启动/停止的入口与 `finally` 都失效，并用代次阻止失效前在途的旧结果回填；保存、接管密钥、打开浏览器和托管栈操作后刷新健康缓存。非重启保存只确认本次实际写入的字段，保存窗口内到达的外部 volatile 编辑仍由看守处理；持久化后抛异常不会提前盖章。
4. **指向真实可达的地址**：关闭隧道时首次引导不再提供 Gemini 无法访问的回环 MCP 地址；端点更新提示只在仍有效的公网来源/方案实际变化时出现，Tailscale 生效时改旧的 Cloudflare 域名不会误导用户重写 Dev Mode。
5. **前端低风险修复**：数字下拉保留数值类型；公网探活冷却计时器到期自清；各类保存反馈都按服务器标记追加端点变更提示。测试通过真实保存按钮和可注入的 `fetch` 验证提示链路，并保留窄屏、草稿、校验与真实设置页回归。
6. **验证与交付记录**：本地保留清晰的 1.1.1 基线提交与 1.1.2 整合提交；7 个测试文件共 **173 条用例全部通过**。真实运行环境仍使用默认无头与 Tailscale Funnel，并保留本机显式开启的 `autoApproveCards`（新安装默认仍关闭）。1.1.2 仅本地整合，未推送或建 Release。详见验收记录。

---
## 版本 1.1.1 变化

1. **把 `@mention` 候选不匹配与真正的 CDP 故障分开**：新增纯函数 `parseMentionSelectionFailure(report)`，只解析并脱敏上游 `report.detail` 的结构化 stage/candidates（候选最多 10 个、每项最多 80 字，URL/长 token 不回显给结果）。当 `exitCode:12` 且 `stage=option_not_clicked` 时，说明 `@` 菜单已弹出、CDP 正常，插件不再 `ensureBrowserCdp` 或原样重跑：`retried:false`，`policy.status:"mention_not_found"`、`retryable:false`、`action:"check_gemini_connector"`，并附 `mentionFailure` 与安全恢复提示。保留 `exitCode:12` 和原始 `report` 以兼容调用方。
2. **冷启动类阶段保留有界恢复，其余真实 CDP 故障不变**：`menu_not_found` / `chip_not_confirmed` 仍允许原有的一次浏览器就绪检查与重试；成功则正常返回，仍失败则返回 `mention_selection_failed` / `inspect_gemini_page` / `retryable:false`。真正的 CDP/页面未就绪或其他 exit 12 完全保留原有 `cdp_unavailable`、重试与提示。同步与 `async:true` 的结果共用同一派单出口。
3. **严格 fail-closed，不替用户猜测连接器**：不模糊匹配、不自动改 `mention`、不注入 chip、不点另一个 App；该上游归类问题在 v0.8.0–v0.8.2 均存在，单纯升级二进制不是本事故的已证实修复。设置项说明、内嵌首次引导与 README FAQ 同步提醒：迁移隧道或重建连接器后，以 Dev Mode 当前有效 App 的精确名称为准，清理旧的同名/近名项；或在有效连接器上用 `More options → Use now` 打开会话，再把该会话 URL 作为 `conversation` 续跑。
4. **验证与交付记录**：保留全部 152 条旧测试，新增 4 条；详见 [docs/DETAIL.md](docs/DETAIL.md) 的 1.1.1 节和验收记录。未修改上游二进制、未放宽登录/授权/白名单/密钥边界。

---
## 版本 1.1.0 变化

1. **设置页开关换成 Deep PTC 风格的紧凑滑块**：所有 boolean 字段仍使用原生 `<button role="switch">`，但视觉换成 `32×18` 圆角胶囊轨道 + `14×14` 白色圆形滑块（开态右移 14px），移除「已开启/已关闭」长文案，保留可访问名称 `aria-label`/`title`、`aria-checked`、键盘 Space/Enter、禁用态与 `prefers-reduced-motion`。草稿、保存、校验、恢复默认、撤销完全沿用原有路径。真机暗/浅色实测了计算样式、颜色、切换后草稿保留与撤销，不会把视觉变更带进保存逻辑。
2. **对齐真实 Deep PTC，而不是照抄一个失真的 token**：Neon 设计草案用 `--dsw-alias-button-primary-fill`；实现前实测 DSH 暗色下该 token 是近白色、会变成“白轨道 + 白滑块”。参考已安装 `dsh-deep-ptc-mode` 的 `.dpt-switch` 源码后，改用它真实使用的强调色 `var(--dpt-brand, var(--dsw-alias-link, #3370ff))`（有 Deep PTC 时浅色 `#3370ff` / 深色 `#5b8cff`，否则回退 DSH 链接蓝），并按参考使用 `border: 0`、`top/left: 2px`、160ms 过渡。其余尺寸、颜色角色与设计意图一致。
3. **内嵌 `gemlatch-setup` AI 向导技能**：新增 `skills/gemlatch-setup/SKILL.md` 与 `lib/setup-skill.mjs`。打包 `files` 包含 `skills/`；宿主提供 skills 服务时以 bundled provider 注册（rank 600、可 `/` 菜单发现、按需读取正文、有 disposer），无该服务时静默降级，不影响原工具与配置。技能正文给出真实状态优先、征求确认、安全边界、官方 Tailscale 登录/Funnel 批准、Gemini Dev Mode 绑定及 doctor 全绿收尾的向导步骤。
4. **未配置引导卡片，严格三态**：认证的 `GET /api/plugins/dsh-gemlatch/state` 增加只读 `onboarding`（`needsSetup: true/false/null`、stage、provider、skillName、skillAvailable、summary）。仅真实的 11 种未完成阶段映射为 `true`；`ready` 为 `false`；未知/异常/离线为 `null` 并隐藏，不把未知误报成“待配置”或“已完成”。`needsSetup===true` 时在 Hero 下方显示「初次配置 · AI 引导」卡片和「引导 AI 完成初始配置」按钮；`skillAvailable=false` 时按钮禁用并说明。
5. **公开 API 的一键新开会话 + 一次性自动提交**：按钮调用 `ctx.uiWorkspace.startSession(undefined, { prompt, whenDraftExists: "keep" })`；可选注入 `conversation.input.overlay` 会话 slot 的协调器只在该新会话的输入严格等于本次 8 位随机 hex nonce 的 `/gemlatch-setup` 请求、无附件、仍处于 plain 阶段时，调用 `inputActions.submit()` 一次。提交前同步消费 pending/取消计时器，异常不重试；用户已有草稿被保留且不提交，15 秒过期退回手动按 Enter。没有 DOM 点击模拟、私有 API 或新依赖；无 `uiWorkspace` 时显示清晰的手动指引。
6. **真实端到端验证**：把真实已保存的 `workspace` 临时改成不存在路径（`restart:false`）后，健康聚合如实变成 `stage:set_workspace`，页面轮询自动出现真实引导卡片；点击按钮后实际创建了新 DSH 会话并自动提交请求，记录显示加载了 `gemlatch-setup`、AI 开始只读检查并向用户询问授权工作区（用户本人也可以在该会话回答）。验证后取消了这次测试任务，恢复 `D:\Work\test` 并 `restart:true` 拉起栈，没有让向导保存 `D:\Work` 或任何未确认字段。该次真实点击验证发生于最终安装前的候选构建；最终构建只进一步对齐了 8 位 nonce、颜色/几何和标点，单测复验，见验收记录。
7. **文案小修**：真实未配置画面发现后端 `summary` 已带句号时，设置页又补一个句号会显示「。。」。现已去掉重复标点并加回归断言；最终安装后复验 ready 隐藏按钮、真实未配置卡片、修复后的正文和修复后的开关。
8. **文档与发布**：README 按“先懂怎么用、再看怎么调”的顺序重写顶部与首次配置；新增 `docs/assets/overview.svg`、`onboarding-flow.svg` 自绘示意图和脱敏插件截图；[docs/DESIGN-1.1.0.md](docs/DESIGN-1.1.0.md) 保存 Neon 方案，`docs/DETAIL.md` 记录实现、偏差和验证。源码版本、tgz 与 tag 对齐 `1.1.0`。原先 1.0.11–1.0.16 的开发改动随本次提交一起发布；历史版本说明保留在下方。

---

## 版本 1.0.16 变化

1. **Tailscale Funnel 成为新安装默认隧道**：新增 4 个 `.volatile()` 字段，共 **38 项**：`tunnelProvider`（默认 `auto`）、`tailscalePort`（443 / 8443 / 10000，默认 443）、`tailscaleHostname`、`tailscaleExe`。`auto` 在全新配置下选 Tailscale（`auto-default-tailscale`），不需要自有域名或 Cloudflare 凭据；检测到旧 `hostname`/`tunnelId`/本插件管理的 `cloudflared.yml` 时沿用 Cloudflare（`auto-legacy-cloudflare`），显式 `tailscale`/`cloudflare` 始终优先，另一方案字段保留。官方 Tailscale 客户端仍是安装前提（>= 1.38.3），插件不安装/登录/提权、不绕过首次 Funnel 网页批准，也不支持仅 tailnet 可见的 Serve。
2. **Funnel 生命周期与归属权**：新 `lib/tailscale.mjs` 只调用官方 CLI。`inspectTailscale` 区分 missing / daemon down / login / funnel approval / elevation required / conflict / ready；需要批准时保留官方 `approvalUrl` 引导用户批准。启动只登记自己端口到 `127.0.0.1:<proxyPort>` 的映射，归属标记为 `<runtimeDir>/tailscale-funnel.json`（0600）；只在目标与标记都匹配时认领，外部已有映射/冲突不覆盖、不撤销。停止插件自有的 Funnel 只对自建端口调用 `tailscale funnel --https=<port> off` 并删标记，绝不 `serve reset`、停 tailscaled 或卸载客户端。断线重连使用独立退避，不消耗本地崩溃配额。
3. **Cloudflare 保留为按需可选**：新装 Tailscale 路径不要求、不探测、不下载 `cloudflared.exe`。只有显式选 `cloudflare` 且缺少该组件时，`gemlatch_setup action=status` / 健康初始化卡才显示 `stage:"assets"`，并明确说明“因为选择了 Cloudflare”需要下载；`gemlatch_setup action=auto` 才下载、SHA-256 校验并启动它。原有 Cloudflare 授权、命名隧道、DNS、HTTP/2 回落、key 一致性、warmup/下载进度全部保留，可随时切回。切换方案会更换 endpoint，`configure` 返回 `endpointChanged:true` 提醒在 Gemini Dev Mode 更新/切换 App。
4. **安全与可观测性适配双 Provider**：代理按当前方案验证 Host（Tailscale MagicDNS 名/端口，或 Cloudflare hostname）；带转发头访问本机 `/_proxy/stats` 被拒绝，公网健康探活仍不能读统计。新 API/状态/日志不包含完整 Tailscale 凭据、endpoint 或密钥。设置页的 38 字段按生效 Provider 显隐；8 张健康卡、`gemlatch_stack status` 与 doctor 均按 Tailscale/Cloudflare 报告相应状态；`tailscale_missing/login/funnel_approval/conflict` 有单独中文指引；doctor 保持 11 项 ID 兼容。
5. **Tailscale 真机链路暴露并修复的两个自动审批缺陷**：① 活动授权卡在滚动视口下方时，旧逻辑只跳过不可见匹配卡。现在扫描会为按钮打临时标记，仅将严格识别出的允许按钮 `scrollIntoView({block:"center"})` 后重新完整扫描/守卫再点，最多滚动重扫 2 次；始终不在视口内绝不盲点。② live approver 在 `gemlatch.exe` 仍运行/退出瞬间异步点卡时，dispatcher 的 exit4 兜底可能并发扫描，且拿不到 live 已确认的点击。现在 exit4 先 `await approver.stop()` 等待在途扫描结束、收集权威 `autoApprovals`，确认已点的卡消失后才用 `--continue --force` 有限续跑。新增 3 条真实假 CDP/子进程集成回归，最终真实 Tailscale 派单 `exitCode:0`、`retried:true`、`autoApprovals` 记录 `report_task_done` 的 Always allow 且 `dismissed:true`。
6. **设计、测试与实测**：Neon 的方案保存为 [`docs/DESIGN-1.0.16-TAILSCALE.md`](docs/DESIGN-1.0.16-TAILSCALE.md)；核心状态机、38 字段、归属权、代理安全、Provider 感知的设置/健康/Doctor 均按方案落地。额外修复上条真机审批问题；设置页补齐有状态 Hook 的隐藏草稿测试（切回保存的 Provider 只移除该字段差异，被隐藏的 Cloudflare 字段草稿仍保留并计数）。`npm test` 共 **141 个用例，全部通过**（原 121 全部保留，新增 Tailscale/代理/审批/隐藏草稿回归）。本机真实验证：官方 Tailscale 登录与 Funnel 批准、owned 在线、公网 HEAD 200 / health 403、doctor 11 PASS、经 Tailscale 的 Gemini 任务成功、精确停栈撤销、显式 Cloudflare 回归（含移走 `cloudflared.exe` 后按提示重新下载并校验 `55,584,112` 字节、SHA-256 `d0e5ea55…82bcba` 后启动）。详细证据、已知边界与未覆盖项见工作区验收记录 `gemlatch-acceptance-1.0.16.md` 与交接 §20。

## 版本 1.0.15 变化

1. **专用设置页**：在真实 DSH 设置导航注册 `GemLatch`（`settings.section` + 匹配 icon，唯一 `gemlatch` id）。页面不是另起站点：由 Host 的认证路由提供状态/保存，纯 React 客户端使用 DSH 主题变量（`--dsw-alias-*`），无新依赖、无构建步骤，宽屏双列健康卡/窄屏单列，深色浅色均实测。旧插件 Configure 行保留为迁移提示。
2. **34 项集中编辑**：`lib/settings-service.mjs` 统一元数据与默认值，分核心、浏览器、审批、网络、看门狗、专家 6 组；专家路径/超时覆盖默认折叠。显示生效范围，标出已修改字段，支持单字段/组恢复默认、撤销、仅看已修改、关键宿主机字段恢复确认。草稿只在保存成功时清空；校验/网络/版本冲突均保留草稿。保存有真实 `saved_applied` / `saved_pending_restart` / `saved_needs_browser_restart` / `saved_stack_failed` 反馈。 刚加载、尚未从本页保存时 `applyState` 为 `idle`，页面写「本次启动后尚无保存操作」，不会把后台已自动启动的托管栈误报成“尚未应用”。
3. **8 张只读健康卡**：初始化与资产、网关（版本/工具数/任务）、代理（请求/注解/工具计数）、隧道（协议/重连/公网探活）、专用浏览器 CDP、Gemini 网页端（登录/输入就绪/页面模式）、密钥一致性（仅脱敏候选）、自动审批与看门狗（模式/近 24 小时审计点击/两类恢复计数）。Fast/Deep/Public 分层，单项超时隔离、同层 single-flight、TTL 与 `checkedAt/stale`，失败留上次快照并显示错误；不把未知或过期冒充正常。
4. **Host API 与安全**：`GET /api/plugins/dsh-gemlatch/state`、`GET /api/plugins/dsh-gemlatch/health?mode=fast|deep|public`、`POST /api/plugins/dsh-gemlatch/config`（`{patch,revision,forceOverwrite,restart}`）。走可选注入的 DSH `webServer`（保持原 `inject:["tools"]`，无 webServer 时不阻塞插件）；默认 DSH auth required、no-store/nosniff、写接口同源/JSON/16 KiB/版本冲突/字段校验。只读聚合与脱敏白名单，不返回密钥、完整 MCP URL、Cookie、会话原文；不新增启动/停止/点卡按钮。
5. **相对 Neon 方案的实现取舍**：核心信息架构、34 字段、8 卡、三层缓存、草稿/保存状态机与 API 前缀按方案落地。偏差：①旧插件 Configure 行只作迁移提示，不再复用旧 `form.mutate` 表单作为第二写入路径，保存统一走可校验/带 revision 的 Host API；②`applyState` 增加 `pending_restart/pendingKeys`，让“已存但未重启/仅需重开浏览器”与“已应用”可区分；③客户端使用共享纯元数据模块做本地范围提示，Host 仍逐字段二次校验；④实测发现暗色主按钮误配 `--dsw-alias-label-on-color` 导致白底白字，改为 `--dsw-alias-label-primary-foreground` 并加回归断言。
6. **测试与文档**：新增 `test/unit.settings.test.mjs`（15 条）与 `test/unit.settings-client.test.mjs`（2 条），覆盖元数据/默认值、校验与影响、聚合与状态、超时/单飞/TTL、脱敏、真实 HTTP 路由的 401/405/413/415/403/no-store、保存冲突/校验/落盘与应用状态，以及真实插件 `apply`；保留旧测试，总计 **121 个用例**。设计文档与验收记录保存在工作区，详见 `docs/DETAIL.md` 的 Settings and health page 一节。

## 版本 1.0.14 变化

1. **新安装默认真正无头**：`lib/config.mjs` 的 `normalizeConfig` 在未指定、空值或非法值时将 `browserMode` 落到 `headless`，`index.js` 的主机配置 schema 与 `lib/supervisor.mjs` 的启动兜底也改为 `headless`。显式 `background`、`visible` 以及 `headless` 都仍被支持；`offscreenBrowserWindow`、`autoApproveCards` 默认值不变。此前已保存为 `background` 的实例不会让默认切换自动生效，需要显式改配置并重启浏览器。
2. **为什么改**：`background` 实际是「最小化但有界面」的 Edge，仍可能在新开标签或 `exitCode=4` 需要人工时被恢复到前台（插件在非 headless 的 exit4 会主动召回）。抢占焦点会让正在输入的键盘落在 Gemini 输入框，形成未发送草稿，随后上游按 `exitCode=12` 的 draft guard 拒发。`headless`（`--headless=new`）没有桌面窗口，不会成为系统键盘输入目标；dispatcher 也不会在 headless 下召回浏览器。
3. **自动点卡仍然默认关闭**：`autoApproveCards` 的代码默认保持 `false`。无头且未开启自动点卡时，隐藏的授权卡无人可点，上游 `exitCode=4` 只能报告需要人工；如需完全无窗口地处理已知工具的授权卡，可显式开启 `autoApproveCards:true`（风险与受限边界不变：仅 delegate 期间、同 App、已知工具、只点 Allow/Always allow、`shell_exec` 永不自动、审计与熔断）。切回可见诊断：把 `browserMode` 设为 `"visible"` 或 `"background"`，`gemlatch_stack stop` → `start`；改回 `headless` 同样要重启浏览器。
4. **测试与文档**：更新两个默认值断言并新增回归用例，覆盖未指定/空/非法值默认 headless、显式三种模式、默认启动参数不含 `--start-minimized`/屏外坐标且 `autoApproveCards` 仍默认 false；旧用例全部保留，总计 104 个用例。
5. **修复 continue 会话自己的授权卡看不到（1.0.14 真机发现）**：启用 `autoApproveCards` 后，向已打开且被 `continue` 复用的会话派单时，目标标签页也会出现在派单前的快照里；审批器只扫快照外标签页，于是真实授权卡被报成 `autoApprovalsReason:"gemini_tab_unavailable"` 并停在 `exitCode=4`。现在预检返回本次解析出的精确目标标签 id，`approvalBaselineIds(baselineTabs, conversationTargetId)` 只把这一页从基线排除；其余派单前已存在的人类会话/旧标签仍绝不扫描，无基线的保守规则不变。新增回归用例验证目标页的卡被点击而其他旧页从未被 `Runtime.evaluate`。同一轮真机复核又发现提示区扫描表达式引用了只在插件进程存在的 `MAX_NOTICES` / `MAX_NOTICE_TEXT`，页面执行报 `MAX_NOTICES is not defined`，使自动点卡实际变成 `scan_failed`；现在两个上限内联在页面表达式内，并新增用独立 `node:vm` 页面上下文实际执行完整表达式的回归测试，确保不依赖闭包常量。

## 版本 1.0.13 变化

1. **较早会话的显式续聊补齐**：指定与 saved 不同的较早历史会话时，上游可能因缺少 `saved session ui_mode` 元数据在发送前返回 exitCode 13。`lib/dispatcher.mjs` 的 `isLegacyConversationGate(report)` 只识别这条精确原因，并在回退前把可选 UI/模型门禁从本次重试参数移除；仍锁死同一已解析标签的 `--continue --tab-url`。真实模式/模型不匹配保持 fail-closed，不重试。
2. **可审计的成功结果**：实际使用兼容回退时顶层 `retried:true`、`conversation.legacyGateFallback:true`；没触发时字段不出现、行为与 1.0.12 完全相同。
3. **测试与文档**：用真实子进程（假 gemlatch 脚本）与本地假 CDP 的集成测试覆盖旧会话重试、同标签/同 URL、仅首次带 UI/模型门禁、第二次移除门禁，以及真实 `saved session ui_mode: chat` 不匹配仅尝试一次；总计 101 个用例。

## 版本 1.0.12 变化

1. **浏览器重启后续聊自动找回**：`mode:"continue"` 从保存的 `chat_url` 重新打开/复用目标会话，并通过上游官方接管开关 `--continue --tab-url <url>` 刷新 `delegate-session.json` 的 `target_id`；不再出现「保存的标签 id 已随重启失效 → exitCode 12 no matching previous delegate session conversation found」而需要手工导航加改文件。
2. **可以明确指定发到哪个会话**：`gemlatch_delegate` 新增 `conversation`（完整 Gemini 会话 URL，或当前已打开会话标签的精确标题）。不唯一、找不到、不是 Gemini 会话 URL 都 fail-closed，返回 `error.code` 与候选，不会把任务发错；显式 URL 尚未打开时会新开标签页。
3. **默认行为兼容**：不传 `conversation` 的 `new` 仍开新会话；不传目标的 `continue` 仍续上次保存的会话，只是现在能自愈。`async:true`、审批自动续跑与异步 job 都能携带固定的目标会话。
4. **测试与文档**：新增 8 个用例（总计 100 个），覆盖 URL 白名单、标题匹配、歧义/缺失拒绝、保存指针、标签复用/新开、冲突与非法目标预检、`--tab-url` 参数接线。

## 版本 1.0.11 变化

1. **上游 gemlatch 升级到 v0.8.0**：固定版本、下载地址与 `SHA256SUMS.txt` 校验同步更新；新增只读工具 `code_context` 进入已知工具清单与 `warmup` 剧本（DSH 管理的网关加 `--enable-delegate` 启动时从 10 个工具变为 18 个：9 个基础工具 + 2 个任务总线 + 6 个 `batch_*` + `workspace_switch`；`warmup` 剧本固定覆盖其中 11 个基础工具）。已装旧版 exe 的机器在插件升级后运行 `gemlatch_setup action=auto`（或任何触发本地资产检查的入口）时会先探测 `gemlatch --version`，与固定版本不一致就重新下载、校验并替换。
2. **断点续传真正生效**：下载重试（超时、连接中断）不再无条件删除 `.part`；只有校验和不匹配、服务端明确拒绝续传（HTTP 400/401/403/404/405/410/416/451）或切换镜像源时才丢弃部分文件重下。
3. **实时点卡收到正确的约束**：`startCardApprover` 现在真的把 `forbiddenTools`（`shell_exec` 永不自动点）与 `baselineIds`（启动前就存在的旧标签页排在后面）传给每一次扫描；此前这两个参数只在 exit 4 后的兜底扫描里生效。
4. **该停手时真停手**：自动恢复只对允许类原因续跑；`login_page`、`login_required`、`blocked_path`、`captcha` 四种需要人来处理的页面状态一律立即中止。
5. **只认真正的 `tools/list`**：MCP 代理判断「这是否是一次拉取工具清单」改为先解析 JSON-RPC 信封再比对 `method`，批量请求数组里任一项是 `tools/list` 也算；工具参数里出现这串字符不再误判。
6. **日志有界、断管安全退出**：`cli.mjs` 对 stdout/stderr 的 `EPIPE` 直接以退出码 0 结束，`uncaughtException` 报告带 `crashing` 重入锁；新增共用 `appendLogWithRotate(filePath, line, maxBytes = 5 MB)`，`proxy.log` 与 `approval-audit.jsonl` 在追加会超过 5 MB 前把旧文件轮转为 `.1`（只保留一个备份），主文件受控。
7. **看门狗把「网络抖」与「进程崩」分开算**：网关/代理异常退出仍受 `watchdogMaxRestarts`（默认 5）熔断；cloudflared 缺失走独立的隧道重连退避 5s → 10s → 20s → 30s → 60s 封顶，不消耗本地崩溃配额，网络恢复后还能继续拉起。`gemlatch_stack action=status` 分别显示 `tunnelReconnects` 与 `localCrashRestarts`（以及 `tunnelReconnectBackoffMs` / `tunnelNextRetryAt`），两者各自在稳定运行 5 分钟后清零。
8. **审批器单在途防冻结、保护人类聊天标签、识别思考截断**：`startCardApprover` 增加 `inFlight` 单在途门控与 `HARD_SCAN_TIMEOUT_MS`（5 秒）硬超时；一次扫描超过预算仍在等待时，后续 tick 只跳过，不会再叠加并发 CDP 请求。有 `baselineIds` 时只扫描快照之后新开的 Gemini 标签页；没有基线时，带历史对话 URL 的标签页只有其 `lastActiveTime` 不早于本次 delegate 启动时间才会被扫描（不提供该字段的 Chromium 构建按「无法证明较新」保守跳过）。`buildScanExpression` 额外收集页面 snackbar / 提示区（排除模型回答正文）；命中官方思考超时/回复中断文案时 `scanAndApproveOnce` 返回 `reason: "thinking_cutoff"`，`startCardApprover` 立即停止轮询，`gemlatch_delegate` 的结果带 `reason: "thinking_cutoff"` 与拆分任务提示，自动续跑也对该原因立即停手。
9. **可选的屏外无节流窗口与异步长任务（默认关闭 / 按次启用）**：`offscreenBrowserWindow: false` 是新增配置默认值；只有显式开启且不是 `headless` / `forceVisible` 时才用 `--window-position=-32000,-32000` 代替 `--start-minimized`，并关闭遮挡、渲染、后台计时器节流与 Windows 原生遮挡计算（`--disable-backgrounding-occluded-windows` / `--disable-renderer-backgrounding` / `--disable-background-timer-throttling` / `--disable-features=CalculateNativeWinOcclusion`）；`gemlatch_stack action=status` 会显示这个开关的当前值。`gemlatch_delegate` 新增可选 `async: true`：立即启动独立 Node 子进程并返回 `{jobId, status:"running"}`，同一工具只带 `jobId` 可查 `running/completed/failed` 与完整 `result`；规格/结果在 `<runtimeDir>/delegate-jobs/` 原子落盘并按年龄清理。不传 `async` 时走的还是原来的同步路径，所有旧测试保留、无行为变更。

## 版本 1.0.10 变化

这一版修的是「换一台新电脑，只做初始配置就能用」这条路上真正会绊倒人的地方：

1. **全新 Cloudflare 账号不再卡住**：账号里一条隧道都没有时，`cloudflared tunnel list --output json` 输出里没有 `[`，旧版直接抛 `tunnel-list-failed`。现在把「No tunnels were found」识别为空列表。
2. **UDP 被拦时自动回落 HTTP/2**：TUN / VPN 模式会拦 QUIC，隧道表现为连不上边缘。`tunnelProtocol=auto` 时启动过程看隧道日志：出现 `Failed to dial a quic connection` 且 4 秒内没有 `Registered tunnel connection`，就杀掉进程、把 `protocol: http2` 写回 `cloudflared.yml`、记住这个结论（`<runtimeDir>/tunnel-transport.json`）再重启；`cloudflaredConfigMatches` 在 auto 下忽略该行，避免反复重配。
3. **key 不一致能被发现并接回**：换成另一台电脑后，Gemini 里那个 Custom MCP App 还存着旧 key，表现为工具全部 404。现在代理把任何未通过的 `/mcp/<key>` 一律脱敏成 `/mcp/[UNVERIFIED_KEY]`（旧版会把 key 明文写进日志，属于隐私缺陷），并记录 `keyPrefix/keyLen/keySha256` 前 12 位；`gemlatch_doctor` 第 11 项报出来，`gemlatch_setup action=adopt_key`（必须带前缀，防止被公网扫描器顺手利用）备份旧 key 后原子替换并重启。
4. **下载可续传、可显示进度、可走镜像**：`cloudflared.exe` 有 56 MB，直连 GitHub 常常只有几十 KB/s。现在流式落盘到 `<gemlatchDir>/.downloads/<asset>.part`，支持 Range 续传（206 追加 / 200 重写 / 416 重下）、30 秒空闲看门狗、三次退避重试、边下边算 SHA-256 并在校验通过后原子 rename；`gemlatch_setup action=status` 的 `downloads` 给出百分比、速率（EWMA）与 ETA；`downloadMirrorBase` 可把 `https://github.com` 前缀换成镜像（或 `{url}` 模板），镜像失败或哈希不符会自动删 `.part` 回退官方源。

自动点卡这一版还修了三个只在真机上才暴露的问题：Gemini 把工具名渲染成空格形式（卡片写的是 `rollback last` 而不是 `rollback_last`）；授权卡不是 dialog 而是内联 `section.gem-banner-container`，且回答后按钮只是被置灰；Gemini 每次 delegate 都会新开标签页、旧标签页里的旧卡仍然可见，因此插件以「本次运行新开的标签页」优先扫描，并把「按钮全灰」视为已回答。

同版本还加了：`browserMode`（当时默认 `background`，有头但最小化、关掉遮挡/后台节流；`headless` 真无头；`visible` 正常窗口。**1.0.14 起默认已改为 `headless`**）、`autoApproveCards`（默认关闭，边界见「安全边界」）、`gemlatch_setup action=warmup`（一次 delegate 内预热全部工具并核对覆盖率）。设计取舍记录见 `docs/DESIGN-1.0.10.md`。

## 许可

本插件代码 MIT。运行时下载的 [gemlatch](https://github.com/DicSeek/gemlatch) 是 GPL-3.0 以上许可（见其官方发布包），[cloudflared](https://github.com/cloudflare/cloudflared) 是 Apache-2.0。详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
