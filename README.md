# dsh-gemlatch

在 DeepSeek Harness (DSH) 里一键安装、自动托管的 [GemLatch](https://github.com/DicSeek/gemlatch) 插件：让 Gemini 网页版通过 GemLatch 的安全 MCP 网关读取/修改你的工作区。

- **一次安装、自动准备**：自动下载并校验 `gemlatch.exe` / `cloudflared.exe`，生成 `allowlist.toml` 与 43 位 `secret.key`。
- **首次引导**：用你的 Cloudflare 域名跑通命名隧道，给出 Gemini Developer Mode 注册 MCP App 的完整步骤。
- **之后无感**：DSH 启动时自动拉起网关、保留工具注解的安全代理、cloudflared 隧道和浏览器；断线有看门狗；冷启动会等 Gemini 输入框真正就绪再派单。
- **设置有界面**：DSH → 插件 → dsh-gemlatch → 配置（Configure）即可改 hostname、workspace、mention、端口等，热更新。
- **5 个 DSH 工具**：`gemlatch_setup`、`gemlatch_stack`、`gemlatch_delegate`、`gemlatch_doctor`、`gemlatch_setup_guide`。

---

## 硬性前提

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10/11 x64 |
| DSH | 能打开「插件」页并从 GitHub / tgz 安装插件 |
| 浏览器 | Microsoft Edge 或 Google Chrome（自动探测，不用装 Chrome） |
| 域名 | 一枚托管在 Cloudflare 的域名（例如 `gemini.example.com`） |
| Google 账号 | 界面语言 **English (US)**、地区 **美国** 且 18+、**个人 Gmail**（Workspace 账号不行）、已开启「Gemini 应用活动」 |
| 网络 | 能访问 GitHub、Cloudflare、gemini.google.com；美国住宅 IP 通常是必需的 |

> DSH 的「从 GitHub 仓库地址安装」依赖本机有 `git`。没有 git 时，请改用 Release 页面里的 `.tgz` 下载地址/本地路径安装（见下文）。

## 安装

> 最省事的方式是下面的「方式 A」：把 Release 的 .tgz 直链填进 DSH 的「添加插件」，不需要本机安装 git。

### 方式 A：用 Release 的 .tgz URL 安装（推荐，不需要 git）

1. 打开 DSH → **插件（Plugins）** → 添加插件。
2. 安装来源填：`https://github.com/Cpt-Ryo/dsh-gemlatch/releases/download/v1.0.9/dsh-gemlatch-1.0.9.tgz`
   （也可以在 [Releases](https://github.com/Cpt-Ryo/dsh-gemlatch/releases) 下载同名文件，再填本地绝对路径。）
3. 安装完成后插件默认启用（`autoStart: true`）。首次启用会在后台下载 `gemlatch.exe`（v0.6.5，约 19 MB）和 `cloudflared.exe`（2026.12.0，约 56 MB）到 `%USERPROFILE%\GemLatch`，校验 SHA-256，并生成 `allowlist.toml`、`secret.key`。

### 方式 B：从 GitHub 仓库地址安装（本机必须先有 git）

1. 确认 `git --version` 可用（DSH 的 GitHub 仓库安装依赖 git，没有 git 请用方式 A）。
2. 安装来源填：`https://github.com/Cpt-Ryo/dsh-gemlatch`

> **同一个 Cloudflare 账号要装第二台电脑？** 每台电脑用各自独立的子域名与隧道名：新电脑请把 `hostname` 设为尚未占用的子域名（例如 `gemlatch2.example.com`），把 `tunnelName` 设为新名字（例如 `gemlatch-pc2`）。两台机器不要共用同一个 hostname，也不能在没有本机凭据的情况下复用另一台机器的同名隧道。

## 首次一次性设置（约 3 分钟）

1. **填设置**：DSH → 插件 → dsh-gemlatch → **配置 / Configure**：
   - `hostname`：例如 `gemini.example.com`（你是 Cloudflare 域名的 zone 下的一枚子域名，不要带 `https://`）
   - `workspace`：授权 Gemini 读写的目录（例如 `D:\MyProject`）
   - `mention`：给 Gemini 里 MCP App 起的名字，默认 `Gemlatch`；如果你要中文/自定义名字，改它
   - 其余默认即可，点「保存」。
2. **让助手自动初始化**：在 DSH 对话里说：
   > 调用 gemlatch_setup 的 auto 动作初始化 GemLatch。
   
   它会检查/补齐本地文件 → 若还没授权就打开 Cloudflare 授权页（选择域名所在 zone → Authorize；浏览器没弹出时，返回结果里带有可点的登录 URL）→ 创建名为 `<tunnelName>` 的 Cloudflare 隧道（同名隧道只有在**本机持有其凭据文件**时才会复用）→ 写 DNS CNAME（使用 `--overwrite-dns`，改 hostname 会覆盖旧记录）→ 在 `<gemlatchDir>\cloudflared.yml` 生成插件专属隧道配置（绝不修改未托管的全局 `~/.cloudflared/config.yml`）→ 启动网关 / 代理 / 隧道，打开浏览器并等 Gemini 就绪。完成后它会返回 **endpoint**（`https://<hostname>/mcp/<43 位密钥>`）。
3. **登录 Gemini**：在它打开的浏览器里登录 Google 账号（只用一次）。
4. **注册 MCP App**：打开 `https://gemini.google.com/devmode` → Developer Mode → 新建 Custom MCP App：
   - 名称：填 `mention` 的值（默认 `Gemlatch`）
   - URL：填上一步返回的 **endpoint**（Streamable HTTP）
   - 应显示 **10 个工具** → 保存（Save）。
5. **（可选，建议）写入类工具预热**：首次对一个新 App 使用 `safe_patch` / `report_task_done` 时会弹 Google 原生 Allow/Deny 卡片；点一次 **Always allow**，以后同一 App 的同一工具就不会再问。不要用脚本自动点授权卡。
6. 回到 DSH，对助手说：「用 GemLatch 问 Gemini：……」。它调用 `gemlatch_delegate` 即可。

> 到此为止之后（每次重启 DSH、重启电脑）都不需要任何额外配置：插件 `autoStart` 会自动拉起整套链路。

## 设置项

在 DSH 插件页打开 dsh-gemlatch 的 Configure 页面。所有字段保存即写入用户 profile 的 `cordis.patch.yml`（是 DSH 自己的设置机制，插件不会去改你的 profile 文件）。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `hostname` | 空（仅从本插件托管的 `cloudflared.yml` 自动读取） | 对外域名，例如 `gemini.example.com`（关闭 `enableTunnel` 时可留空） |
| `enableTunnel` | `true` | 是否启用 Cloudflare 公网隧道；关闭后跳过 Cloudflare 配置，使用本地 `http://127.0.0.1:<proxyPort>/mcp/<key>` |
| `workspace` | 空（首次设置必填） | Gemini 能读写的根目录。只接受你明确填写的已存在文件夹，**不会**再回退到 DSH profile 的当前目录 |
| `mention` | `Gemlatch` | Gemini Developer Mode 里 MCP App 的名字，用于 `--mention` |
| `uiMode` | `task` | `task`（推荐）或 `chat`。插件刚拉起的 Gemini 页可能是 chat；`gemlatch_delegate` 默认会带 `--ui-mode task`，由 GemLatch 自动切到 task 再发送。`gemlatch_doctor` 的 CDP 检查只看「已登录 + 输入框就绪」，显示的 `ui_mode=chat` 是页面当前模式，不代表配置错误。 |
| `webModel` | `Neon` | 必须和 Gemini 页面实际选择的模型一致 |
| `autoStart` | `true` | DSH 启动时自动拉起全部组件 |
| `enableBrowserAutoLaunch` | `true` | 自动拉起 Edge/Chrome（独立配置目录）并等待 Gemini 输入框就绪 |
| `tunnelName` | `gemlatch` | Cloudflare 命名隧道名；每台电脑请用不同名字（字母/数字/`-`/`_`，1–64 位） |
| `proxyPort` / `gatewayPort` / `cdpPort` | 3006 / 3007 / 9222 | 本地端口 |
| `browserExe` | 自动探测 | 可填 `msedge.exe` 或 `chrome.exe` 的绝对路径 |
| `browserProfileDir` | `%LOCALAPPDATA%\gemlatch-chrome-profile` | 用于 Gemini 的浏览器 profile（登录态放这里） |
| `gemlatchDir` | 自动探测 | 数据目录；都不存在时用 `%USERPROFILE%\GemLatch` |
| `watchdogEnabled` / `watchdogIntervalMs` / `watchdogMaxRestarts` | true / 15000 / 5 | 看门狗自动重启 |
| `tunnelId` | 空（自动读 cloudflared 配置） | 隧道 UUID，一般不用填 |

保存后插件约 2 秒内自动发现设置变化并 `stop` 旧链路；若链路原来正在运行或 `autoStart=true`，会在状态为 ready 时按新配置重新启动（hostname、proxyPort、tunnelName 或 tunnelId 变了会先重新生成 cloudflared 配置 / DNS），无需手动 `restart`。`autoStart=false` 且链路未运行时只保存设置，不会拉起；可手动 `gemlatch_stack action=start` 或调用 `gemlatch_setup action=auto`。若自动流程卡住，再让助手调用 `gemlatch_setup action=auto`。

## 工具

| 工具 | 作用 |
| --- | --- |
| `gemlatch_setup` | 首次引导：`status`（缺什么）/ `auto`（下载、校验、建隧道、启动、拉浏览器）/ `cloudflare_login` / `provision` / `open_browser` / `guide`（中文步骤+endpoint）/ `configure`（经 DSH 配置编辑器保存配置并重启链路） |
| `gemlatch_stack` | `status` / `start` / `stop` / `restart` / `url` / `ensure_browser` |
| `gemlatch_delegate` | 向 Gemini 派单并返回 `report`（默认新对话；支持 `continue`、`force`、`template`、`workspace`、`uiMode`、`webModel`、`timeoutSec`）。内部会等 Gemini 就绪、处理 exit 12/15 的一次自动恢复 |
| `gemlatch_doctor` | 10 项体检：文件、网关 health、代理、安全边界、tools/list 注解、隧道、公网探活（可选）、CDP/登录态、无恶意 approve-agent、配置一致 |
| `gemlatch_setup_guide` | 旧版 Developer Mode schema 同步 / 一次性 Always allow 预热指南（含 CUA 配方） |

日常你只需要在对话里说「用 GemLatch 问 Gemini：……」；助手会调 `gemlatch_delegate`。

> 普通状态/配置/未就绪报错里的 `endpoint` 只显示密钥前 4 位和长度（防止口令写入日志）。需要完整 URL 时用 `gemlatch_setup action=guide` 或 `gemlatch_stack action=url`，只把它贴进 Gemini 的 Developer Mode，不要外传。

## 它如何工作

```
Gemini Web  ──HTTPS──>  Cloudflare 边缘  ──>  cloudflared 命名隧道
          https://<hostname>/mcp/<key>             │
                                                   v
                                 127.0.0.1:3006  glm 代理（保留工具注解、修 schema、HEAD 探活）
                                                   │
                                                   v
                                 127.0.0.1:3007  gemlatch.exe 网关（--root workspace --enable-delegate）
                                                   │
                                                   v
                                              你的 workspace
```

- DSH 插件（本仓库）负责：下载/校验二进制、生成 key/allowlist、Cloudflare 授权与 provision、启动/看门狗、设置页、DSH 工具。
- `gemlatch.exe` 与 `cloudflared.exe` 是**运行时从官方 GitHub Release 下载的未修改可执行文件**，不随本仓库分发。
- 固定域名 = 固定 App = Google 对「Always allow」的记忆得以保留；每次重启不需要重新填 URL。

## 安全边界

- 默认 `allowlist.toml` 中 `allow_shell_exec = false`：Gemini 只能在工作区内使用只读工具 + `safe_patch` / `scoped_exec` / `rollback_last` 等 10 个工具。
- 读不到 `.env`、`id_rsa*`、`*.pem`、`*.key` 等敏感文件；疑似密钥会被替换为 `[REDACTED]`。
- `secret.key` 就是 URL 口令（43 位随机串），不要泄露、不要提交到 git。本仓库的 `.gitignore` 已忽略它。
- 写操作会在 `safe_patch` 前自动做快照，`rollback_last` 可撤销上一步。
- 插件不会自动点 Google 的 Allow/Deny 授权卡，也不绕过登录/验证码。
- 本仓库不包含、也不会上传你本机的 `D:\GemLatch`、`~/.cloudflared`、secret.key 与浏览器登录态。

## 退出码（`gemlatch_delegate` 的 `exitCode`）

```
0 成功   2 失败   3 需要回答   4 需要人工（授权卡/登录/验证码）
5 超时   6 已取消  7 完成但未调用 report_task_done
10 网关不可达  11 工作区冲突  12 CDP 不可用  13 模式/模型不匹配
14 交叉审核被拒 15 限流
```

## 常见问题

- **安装时提示 git 相关错误**：安装 git 后重试，或用 Release 的 .tgz 地址安装。
- **`gemlatch_setup` 返回 `stage: "set_hostname"`**：去插件设置填 `hostname` 并保存。
- **`stage: "set_workspace"`**：去插件设置填一个已存在、愿意授权给 Gemini 的文件夹路径（如 `D:\MyProject`）并保存。插件不再把 DSH 的 profile 当前目录当成默认工作区。
- **`tunnel-credentials-missing` / `tunnel-name-invalid`**：同账号的另一台机器已有同名隧道但本机没有它的凭据。把 `tunnelName` 与 `hostname` 都换成一个新的（见上方「第二台电脑」提示），再调 `gemlatch_setup action=auto`。
- **`stage: "cloudflare_login"`**：看 Cloudflare 授权页有没有弹出来（被拦就去浏览器窗口里完成）；完成后再次调用 `auto`。
- **`stage: "cloudflare_provision"`**：再调 `auto` 即可（或 `provision`）。
- **Gemini 页面打不开 / 账号不符合**：见上方硬性前提；地区、语言、账号类型不对 Gemini 会拒绝开启 Developer Mode。
- **每次重启都要重新授权？** 不会。固定 `hostname` 使 Gemini 里同一个 Custom MCP App 的 Always allow 得以保留。
- **改设置后没生效**：等 3–5 秒；如果仍不行，查看 `gemlatch_setup action=status` 的 `stage`（可能要补 `workspace`/`hostname`），再调 `gemlatch_setup action=auto`。

## 卸载

DSH → 插件 → dsh-gemlatch → 卸载（或关闭开关）。停用会停掉它拉起的网关/代理/隧道（不会删你的文件）。想彻底清理可以手动删 `%USERPROFILE%\GemLatch`、`%USERPROFILE%\.cloudflared` 以及 `%LOCALAPPDATA%\gemlatch-chrome-profile` —— 删除前请确认里面没有你还要用的隧道/登录态。

## 结构

```
index.js            主机入口：Config schema、5 个工具、生命周期自动拉起
client.js           设置面板（plugins.row.config，React.createElement，无构建步骤）
lib/bootstrap.mjs   首次部署：下载+校验、allowlist/key、cloudflared 授权/provision、setup 状态机
lib/supervisor.mjs  网关/代理/隧道进程管理、看门狗、等 Gemini 就绪
lib/proxy.mjs       保留 annotations 的 MCP 代理（对 Gemini 做 schema 归一化）
lib/doctor.mjs      10 项体检
lib/dispatcher.mjs  gemlatch delegate 退出码状态机
lib/config.mjs      配置归一化与探测
lib/cua-guides.mjs  Gemini Developer Mode / Always allow 指南
templates/allowlist.toml  官方默认 allowlist 模板（shell_exec 关闭）
test/unit.test.mjs  单元测试：hostname 校验、显式路径、配置匹配
```

## 开发验证

在仓库根目录运行 `npm test`（或 `node --test test/unit.test.mjs`）。

## 许可

本插件代码 MIT。运行时下载的 [gemlatch](https://github.com/DicSeek/gemlatch) 是 GPL-3.0 以上许可（见其官方发布包），[cloudflared](https://github.com/cloudflare/cloudflared) 是 Apache-2.0。详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
