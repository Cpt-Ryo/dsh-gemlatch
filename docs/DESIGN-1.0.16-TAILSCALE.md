# dsh-gemlatch 1.0.16 设计方案：Tailscale Funnel 默认隧道与双 Provider 架构

- **目标版本**：`dsh-gemlatch` `1.0.16`（基于当前 `1.0.15` 源码基线）
- **状态**：架构评审与书面设计方案（未修改实现代码、未安装软件、未触碰凭据）
- **核心目标**：将公网隧道默认方案从 Cloudflare Tunnel 切换为 **Tailscale Funnel**，消除「必须自购域名 + 配置 Cloudflare Zone」的首装门槛；同时完整保留 Cloudflare Tunnel 作为一等可选 Provider，保证存量 Cloudflare 用户升级零中断，且未选择 Cloudflare 时绝不下载或要求 `cloudflared.exe`。

---

## 1. 可行性与边界结论

### 1.1 架构判断：可行，建议设为新装默认

- **能否满足 Gemini 云端访问本机 MCP**：**可以**。Google Gemini Developer Mode 的 Custom MCP App 由 Google 云端向用户配置的公网 HTTPS URL 发起 `HEAD` / `GET` / `POST` 请求。Tailscale **Funnel** 通过 Tailscale 边缘中继提供公网 HTTPS（`https://<machine>.<tailnet>.ts.net[:port]`）并自动签发可信 TLS 证书，转发至本机 `http://127.0.0.1:<proxyPort>`，可完整承载 Streamable HTTP 与 SSE。
- **Serve 不可替代 Funnel**：Tailscale **Serve** 仅对同一 tailnet 内部设备可见，Google 云端无法访问，因此本方案**只支持 Funnel，不支持仅 Serve 模式**。
- **`*.ts.net` 与自有域名的区别**：用户不再需要购买域名或托管 DNS，Tailscale 为每台设备分配稳定的 `${machine}.${tailnet}.ts.net` 公网域名；但该域名受 tailnet 命名与策略管理，不能绑定自定义域名。
- **为何建议新装默认 Tailscale（而非仅作为可选）**：
  - 相比 Cloudflare Tunnel 必须「注册域名 → 接入 Cloudflare DNS → 授权 Zone → 建命名隧道」，Tailscale Personal 免费计划只需安装客户端并用个人 SSO（Google/GitHub/Microsoft 等）登录，MagicDNS 默认开启，门槛显著更低。
  - 通过下述 `tunnelProvider: "auto"` 确定性迁移策略，可在「新装默认 Tailscale」的同时做到「老 Cloudflare 用户升级零中断」，不存在必须降级为可选的架构阻塞。

### 1.2 必须如实告知用户的前提与边界（非零步骤）

1. **账号与客户端前提**：需安装官方 Tailscale 客户端（`>= 1.38.3`）并完成 SSO 登录加入 tailnet（个人邮箱默认进入免费 Personal 计划）。
2. **首次 Funnel 需网页批准**：tailnet 需启用 MagicDNS、HTTPS 证书，且 ACL policy 具备 `funnel` nodeAttr。首次通过 CLI 开启 Funnel 时，官方 CLI 会输出批准链接并提示在浏览器中由 Owner/Admin/Network admin 同意启用 Funnel——**插件必须识别并原样引导用户完成，绝不尝试绕过**。
3. **Windows 管理员权限**：Windows 上执行 `tailscale funnel --bg ...` / `off` 写入服务配置通常需要管理员权限（如 DSH 以普通权限运行，CLI 会返回权限错误，插件需识别为 `tailscale_elevation_required` 并给出明确单行命令，绝不自动弹 UAC 提权）。
4. **端口与传播边界**：Funnel 仅支持 TLS 端口 `443`、`8443`、`10000`（默认 `443`）；存在官方未公开的带宽限速；首次 DNS 与证书传播可能耗时数分钟（官方说明最长可达 10 分钟）；Funnel 目前仍处于官方 beta 状态。
5. **与参考项目 `Finch0714/Gemini-Bridge-Tailscale` 的划界**：该仓库无根 LICENSE，**零代码复制、零 vendoring**；且 `dsh-gemlatch` 已有完善的 Rust/Node 网关、注解保留代理与自动点卡，无需引入 Python 或浏览器扩展，仅以纯 Node 封装官方 `tailscale` CLI。

---

## 2. 配置模型与存量 Cloudflare 零中断迁移

### 2.1 新增配置字段（34 → 38 个 `.volatile()` 字段）

所有新字段同步加入 `index.js`（`Config` L35–70、`FIELDS` L72–80）、`lib/config.mjs`（`normalizeConfig` L180–248）与 `lib/settings-service.mjs`（`SETTINGS_FIELDS` L32–67）。**不新增任何密钥/token 配置字段**。

| 字段 key | 分组 | 控件 | 类型 & 默认值 | 校验规则 | effectScope | 可见条件 (`visibleWhen`) |
| --- | --- | --- | --- | --- | --- | --- |
| `tunnelProvider` | `network` | `select` | `string`, 默认 `"auto"` | 枚举 `auto` / `tailscale` / `cloudflare` | `provision_and_stack_restart` | 始终可见（`enableTunnel=false` 时弱化提示） |
| `tailscalePort` | `network` | `select` | `number`, 默认 `443` | 严格枚举 `443` / `8443` / `10000` | `provision_and_stack_restart` | 生效 provider 为 `tailscale` |
| `tailscaleExe` | `expert` | `text` | `string`, 默认 `""` | 留空自动探测；非空禁止换行/空字符 | `stack_restart` | 生效 provider 为 `tailscale` |
| `tailscaleHostname` | `expert` | `text` | `string`, 默认 `""` | 留空自动取 `Self.DNSName`；非空须为合法 `*.ts.net` 裸主机名 | `provision_and_stack_restart` | 生效 provider 为 `tailscale` |

**既有 Cloudflare 字段全部保留原默认值与存储值**：
- `hostname`（`core`）、`tunnelName`（`network`）、`tunnelId`（`network`）、`tunnelProtocol`（`network`）、`cloudflaredExe`（`expert`）、`cloudflaredConfig`（`expert`）。
- 全部标上 `visibleWhen: { effectiveProvider: ["cloudflare"] }`：选择 Tailscale 时自动折叠/隐藏，但**绝不清空已保存值或隐藏态草稿**，切回 Cloudflare 时一键无缝恢复。

### 2.2 零中断迁移算法：`resolveTunnelProvider()`（纯函数，放 `lib/config.mjs`）

为什么 Schema 默认用 `"auto"` 而不是硬编码 `"tailscale"`？因为老用户的配置里没有 `tunnelProvider` 键，若 Schema 默认硬写 `"tailscale"`，升级后会瞬间覆盖其正在运行的 `gemlatch.cptlu.cn` Cloudflare 配置。

```js
// lib/config.mjs 新增纯函数签名
export const TUNNEL_PROVIDERS = ["auto", "tailscale", "cloudflare"];
export const TAILSCALE_PORTS = [443, 8443, 10000];

/**
 * 确定性推导实际生效的隧道 Provider。
 * @returns {{ provider: "none"|"tailscale"|"cloudflare", source: "disabled"|"explicit"|"auto-legacy-cloudflare"|"auto-default-tailscale" }}
 */
export function resolveTunnelProvider(input = {}, signals = {}) { ... }
```

**优先级与全组合真值表**：

| 序号 | `enableTunnel` | `tunnelProvider` (raw) | 旧 CF 痕迹信号 (`hasLegacyCf`) | `effectiveTunnelProvider` | `providerSource` | 行为说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `false` | 任意 | 任意 | `"none"` | `"disabled"` | 仅本机 `127.0.0.1` 代理 |
| 2 | `true` | `"tailscale"` | 任意 | `"tailscale"` | `"explicit"` | 强制 Tailscale，不下载 `cloudflared.exe` |
| 3 | `true` | `"cloudflare"` | 任意 | `"cloudflare"` | `"explicit"` | 强制 Cloudflare，沿用全部既有流程 |
| 4 | `true` | `"auto"` / 缺省 | `true` | `"cloudflare"` | `"auto-legacy-cloudflare"` | **老 CF 用户升级零中断** |
| 5 | `true` | `"auto"` / 缺省 | `false` | `"tailscale"` | `"auto-default-tailscale"` | **全新安装默认 Tailscale** |

其中 `hasLegacyCf` 判定严格限定为以下三项之一（绝不探测用户全局 `~/.cloudflared/config.yml`）：
1. `rawInput.hostname` 去除空白后非空，且不以 `.ts.net` 结尾；或
2. `rawInput.tunnelId` 去除空白后非空；或
3. 受本插件管理的 `cloudflaredConfig` 文件存在且包含 `MANAGED_CONFIG_MARKER`（`managed by dsh-gemlatch`）。

> **切换与回滚语义**：老用户在设置页把 `tunnelProvider` 从 `auto` 显式改为 `tailscale` 并保存重启后，系统先按旧配置停止 `cloudflared`，再启动 Tailscale Funnel；若需回滚，只须将 `tunnelProvider` 改回 `cloudflare`（或 `auto`），原有 `hostname`/`tunnelName`/`cloudflared.yml` 完好无损。

### 2.3 `tailscale.exe` 探测顺序（应对 DSH 进程 PATH 滞后）

在 `lib/config.mjs` 新增 `detectTailscalePath(preferred)`：
1. 若用户显式填写 `tailscaleExe`，直接返回（不回退）。
2. 检查标准 Windows 安装路径（防止安装 Tailscale 后未重启 DSH 导致 `PATH` 滞后）：
   - `${ProgramFiles}\Tailscale\tailscale.exe`
   - `${ProgramFiles(x86)}\Tailscale\tailscale.exe`
   - `${LOCALAPPDATA}\Tailscale\tailscale.exe`
   - `${ProgramFiles}\Tailscale IPN\tailscale.exe`
3. 最后检查 `PATH` 中可执行的 `tailscale.exe`（通过遍历 `process.env.PATH` 静态查找，不依赖外部 `where.exe`）。
4. 均不存在时返回 `""`。

---

## 3. 生命周期状态机、归属权与安全清理

### 3.1 `lib/tailscale.mjs` 模块契约（新建，纯 Node + 官方 CLI）

```js
// 核心导出签名（全部支持 deps 注入以便离线单测）
export function parseTailscaleStatus(stdout)         // 解析 `tailscale status --json`
export function parseTailscaleFunnelStatus(stdout)   // 解析 `tailscale funnel status --json`
export function classifyTailscaleError(text)         // 分类：elevation_required / approval_required / daemon_down / needs_login / unknown
export function extractApprovalUrl(text)             // 仅提取 https://login.tailscale.com/... 批准链接
export async function inspectTailscale(config, deps) // 纯只读探测（永不修改 Funnel，不弹窗）
export async function startTailscaleFunnel(config, deps)
export async function stopTailscaleFunnel(config, deps)
```

### 3.2 Setup 阶段状态机（`lib/bootstrap.mjs` `inspectSetup` L814–856）

当 `config.effectiveTunnelProvider === "tailscale"` 时，**跳过** `cloudflared.exe` 下载与 `cert.pem` 检查，状态机演进如下：

| `stage` | 触发条件 | 插件是否自动处理 | 给用户的可执行中文提示 |
| --- | --- | --- | --- |
| `assets` | 缺 `gemlatch.exe` / `allowlist.toml` / `secret.key`（**不含 `cloudflared.exe`**） | 是（`ensureLocalAssets`） | 运行 `gemlatch_setup action=auto` 下载并校验核心资产。 |
| `set_workspace` | `!workspaceExplicit \|\| !workspaceExists` | 否 | 在设置页「核心接入」填写已存在的授权工作区目录并保存。 |
| `tailscale_missing` | 未找到 `tailscale.exe` | 否（绝不自动安装/提权） | 本机未检测到 Tailscale，请先安装官方客户端（如在管理员终端执行 `winget install Tailscale.Tailscale` 或访问 tailscale.com 下载）后刷新。 |
| `tailscale_daemon_down` | CLI 报错无法连接 `tailscaled` / 服务未运行 | 否 | Tailscale 系统服务未运行，请启动 Tailscale 客户端或系统服务后重试。 |
| `tailscale_login` | `BackendState !== "Running"`（`NeedsLogin`/`Stopped` 等） | 否（绝不绕过 SSO） | 请打开 Tailscale 客户端完成 SSO 登录加入 tailnet。 |
| `tailscale_funnel_approval` | 在线但尚未在 tailnet 启用 Funnel（或 CLI 返回需网页批准链接） | 否（只展示官方链接） | 首次使用 Funnel 需由 tailnet 管理员在浏览器批准（附 `approvalUrl` 若有），同意后刷新即可。 |
| `tailscale_elevation_required` | Windows 写入 Funnel 报 `Access is denied` / `requires administrator` | 否（绝不自动 UAC） | 当前 DSH 进程无管理员权限配置 Funnel；请以管理员启动 DSH，或在管理员终端手动执行 `tailscale funnel --bg --https=<port> http://127.0.0.1:<proxyPort>` 后刷新（将按外部映射识别）。 |
| `tailscale_conflict` | 目标 `https:<tailscalePort>` 已被非本插件的其他本机目标占用 | 否（fail-closed，绝不覆盖） | Tailscale 端口 `<port>` 已被其他服务占用，请在设置页把 `tailscalePort` 改为 `8443` 或 `10000`，或先释放原映射。 |
| `ready` | 在线 + 有效 `Self.DNSName` + 无冲突 | 是（`supervisor.start()` 启用 Funnel） | 基础设施就绪，可使用 `gemlatch_setup action=guide` 获取最新 MCP URL 并配置到 Gemini。 |

> `ensureLocalAssetsUnlocked`（`lib/bootstrap.mjs` L416–426）与 `missingLocalAssets`（L470–477）改为判断 `config.effectiveTunnelProvider === "cloudflare"` 才检查/下载 `cloudflared.exe`。

### 3.3 归属权（Ownership）、防误杀与崩溃后自愈

Tailscale 是系统常驻服务，CLI 执行完 `--bg` 即退出，**绝不可存入 `this.tunnel` 子进程句柄，绝不可对其 `taskkill` 或纳入 `reapStale`（`lib/supervisor.mjs` L276–355）**。

1. **归属标记文件**：`<runtimeDir>/tailscale-funnel.json`（权限 `0o600`，不含任何密钥）：
   ```json
   {
     "owner": "dsh-gemlatch",
     "dnsName": "my-pc.tail1234.ts.net",
     "httpsPort": 443,
     "targetUrl": "http://127.0.0.1:3006",
     "createdByPlugin": true,
     "createdAt": "2026-12-24T17:00:00.000Z"
   }
   ```
2. **启动判定矩阵（`startTailscaleFunnel`）**：
   - 先只读执行 `tailscale funnel status --json`（如旧版不支持该子命令，回落解析 `tailscale serve status --json`）。
   - 解析目标 key `${dnsName}:${httpsPort}` 的代理目标与 `AllowFunnel` 标志：
     - **情况 A（已有同目标 `http://127.0.0.1:<proxyPort>` 且 `AllowFunnel=true`）**：
       - 若 `tailscale-funnel.json` 存在且 `httpsPort`、`targetUrl` 均匹配 → 识别为上次崩溃遗留的自建映射，接管为 `tunnel:owned`（返回 `"already-owned"`）。
       - 若无匹配标记文件 → 识别为用户手工配置的外部映射，标记为 `tunnel:external`（返回 `"external"`），**绝不覆盖，且后续 `stop()` 时不撤销**。
     - **情况 B（目标端口已映射到其他后端，如 `127.0.0.1:8080`）**：
       - **Fail-closed**，返回 `"conflict"` 并写入 `lastError`，触发 `start()` 回滚已启动的 gateway/proxy，绝不覆盖用户其他服务。
     - **情况 C（目标端口空闲）**：
       - 执行 `tailscale funnel --bg --https=<httpsPort> http://127.0.0.1:<proxyPort>`（实际参数在实现时先以本机 `tailscale funnel --help` 校验；超时 20 秒）。
       - 若 CLI 退出非 0 且命中 `approval_required` / `elevation_required`，原样记录 `lastError` 与 `approvalUrl`，不重试，返回对应失败状态。
       - 成功后二次只读 `tailscale funnel status --json` 核验 `AllowFunnel=true` 且目标匹配，原子写入 `tailscale-funnel.json`，状态置为 `tunnel:owned`（返回 `"started"`）。
3. **停止与清理（`stopTailscaleFunnel`，在 `_stopExclusive` L1046–1077 中调用）**：
   - 仅当 `tailscale-funnel.json` 存在且 `createdByPlugin === true` 时才执行撤销。
   - **绝不调用 `tailscale serve reset`**（会误删用户同机其他端口的 Serve/Funnel 配置）。只对精确端口执行 `tailscale funnel --https=<httpsPort> off`（或本机 `--help` 对应的精确撤销命令），成功后删除 `tailscale-funnel.json`。
   - 若为 `tunnel:external`，`stop()` 只清除内存标记，不触碰 Tailscale 配置。
   - 若撤销命令因服务已停或权限变化失败，写日志告警并继续完成 gateway/proxy 关闭（最佳努力，不卡死插件卸载）。
4. **Watchdog（`lib/supervisor.mjs` L808–910）**：
   - Cloudflare 分支保持原样（`cloudflared` 进程检查 + QUIC→HTTP/2 回落 + `tunnelReconnects` 独立退避）。
   - Tailscale 分支按 `watchdogIntervalMs` 只读检查 `inspectTailscale`；若 `tunnel:owned` 状态下检测到 `funnelActive === false` 且无冲突/非权限错误，走同一套 `TUNNEL_RECONNECT_BACKOFF_MS` 退避重新执行 `startTailscaleFunnel`（同样不消耗 `localCrashRestarts` 本地崩溃配额）。

---

## 4. MCP 端点、代理安全加固与密钥边界

### 4.1 统一公网 Origin 与脱敏规则

新增纯函数 `resolvePublicOrigin(config, runtimeHints = {})`（放 `lib/config.mjs`）：
- `effectiveTunnelProvider === "cloudflare"`：`config.hostname ? "https://" + config.hostname : ""`
- `effectiveTunnelProvider === "tailscale"`：取 `config.tailscaleHostname || runtimeHints.tailscaleDnsName || ""`，非空时返回 `port === 443 ? "https://" + host : "https://" + host + ":" + port`
- `effectiveTunnelProvider === "none"`：`"http://127.0.0.1:" + config.proxyPort`

所有对外拼接点（`supervisor.endpoint()`、`inspectSetup`、`doctor` #7、`gemlatch_setup action=guide`、`gemlatch_stack action=url`）统一调用该函数，杜绝多处各自拼装导致漂移。完整 `/mcp/<43位key>` URL 仍**只允许**在 `gemlatch_setup action=guide` 与 `gemlatch_stack action=url` 返回，绝不进入 `/state`、`/health`、`supervisor.status()`、日志文件或 `tailscale-funnel.json`。

### 4.2 `lib/proxy.mjs` 安全加固（必做）

1. **封堵经 Funnel 访问本机统计接口**：
   - Tailscale Funnel 将公网流量转发到 `http://127.0.0.1:<proxyPort>`，TCP `remoteAddress` 为 `127.0.0.1`。
   - 必须加固 `isLocalDirectRequest(req)`（`lib/proxy.mjs`）：只要请求头包含 `x-forwarded-for`、`x-forwarded-host`、`x-forwarded-proto`、`forwarded`、`cf-connecting-ip`、`tailscale-user-login` 中任意一项，一律判定为**非本机直连**，拒绝访问 `/_proxy/stats`（返回 404/403）。
2. **公网 Host 白名单校验（防 Host 注入）**：
   - `startProxy` 新增可选参数 `allowedHosts`（Cloudflare 为 `[hostname]`，Tailscale 为 `[dnsName, dnsName + ":" + tailscalePort]`）。
   - 对非本机直连请求，校验 `x-forwarded-host` / `host`（去端口后小写）匹配允许列表（Tailscale 至少满足 `.ts.net` 后缀且匹配本机 `dnsName`），不匹配直接返回 `403`。
3. **只开放受控 MCP 路径与密钥一致性**：
   - `/health` 等控制路径继续返回 `403`，非 `/mcp/<43位key>` 一律 `404`。
   - 切换 Provider 不修改本地 `secret.key`，但公网域名会从 `gemlatch.cptlu.cn` 变为 `<machine>.<tailnet>.ts.net`。保存切换 Provider 成功后，响应附带 `endpointChanged: true` 提示：「隧道 Provider 已变更，公网 MCP 地址已变化；请在对话中运行 `gemlatch_setup action=guide` 获取新地址并在 Gemini Developer Mode 更新（本机密钥未变）」。密钥一致性检测（`11_key_consistency`）照常运行。
4. **公网暴露风险提示**：在设置页与文档中明确提示：Funnel 端点对公网可见，访问控制依赖 43 位随机密钥路径，切勿将完整 URL 截图、粘贴到公开仓库或共享给他人。

---

## 5. 设置页、健康聚合与 Doctor 改造

### 5.1 `lib/settings-service.mjs` 与 `client.js`

- `PLUGIN_VERSION` 升至 `"1.0.16"`；`SETTINGS_FIELDS` 增至 **38 项**（6 组结构不变）。
- `SETTINGS_FIELDS` 新增可选 `visibleWhen: { effectiveProvider: ["tailscale" | "cloudflare"] }`。
- `validateConfigPatch(currentConfig, patch)`：
  - 先基于合并后的配置计算 `effectiveTunnelProvider`。
  - 仅在 `effectiveTunnelProvider === "cloudflare"` 时强制校验 `tunnelName` 非空与输出 `tunnel_hostname_missing` 告警。
  - 仅在 `effectiveTunnelProvider === "tailscale"` 时校验 `tailscalePort ∈ {443, 8443, 10000}` 与 `tailscaleHostname`（若非空须满足 `isValidHostname` 且 `.endsWith(".ts.net")`）。
- `client.js`：
  - 在渲染每个组内字段时，根据当前 `mergedDraft` 实时计算的 `effectiveTunnelProvider` 过滤 `visibleWhen`；隐藏字段的已有草稿不删除。
  - 当 `tunnelProvider === "auto"` 时，在控件下方动态显示一行当前解析结果（如「当前自动选择：Tailscale（新装默认）」或「当前自动沿用：Cloudflare（检测到已有配置）」）。
  - **绝不在设置页添加一键安装 Tailscale、一键运行 shell 或绕过审批的按钮**；未安装/未登录/需批准时仅显示只读状态与清晰中文步骤。

### 5.2 `lib/health-aggregator.mjs`（保持 8 张卡结构）

- `buildSetupHealth`（L176–185）：扩展 `hints` 覆盖全部新增 `tailscale_*` stage，并把 `provider`、`providerSource`、`approvalUrl`（仅允许 `https://login.tailscale.com/...`）写入 `metrics`。
- `buildTunnelHealth`（L228–246）：
  - `metrics` 统一包含：`enabled`、`provider`（`tailscale`/`cloudflare`/`none`）、`providerSource`、`ownership`（`owned`/`external`/`down`）、`publicHost`（仅主机名+可选端口，零路径/零密钥）、`publicProbe`、`deepCheck`。
  - Tailscale 专属指标：`tailscalePort`、`funnelActive`、`backendState`、`reconnects`。
  - Cloudflare 专属指标：`requestedProtocol`、`effectiveProtocol`、`reconnectBackoffMs`、`nextRetryAt`、`warning`。
  - 状态映射：`enableTunnel=false` → `idle`；Tailscale `owned` 且 `funnelActive=true` → `ok`（公网探活失败则 `degraded`）；`external` → `degraded`；冲突/未安装/未登录/需批准/权限不足 → `fail`；未完成深度探测且仅本地推断时标注「尚未公网探活」，绝不伪装正常。

### 5.3 `lib/doctor.mjs`（保持 11 项 ID 兼容）

| Check ID | Cloudflare 行为（保持不变） | Tailscale 行为（新增分支，严格只读） |
| --- | --- | --- |
| `1_files` | 查 `gemlatchExe`、`allowlist`、`keyFile`、`cloudflaredExe`、`cloudflaredConfig` | 查 `gemlatchExe`、`allowlist`、`keyFile` + `tailscaleExe`（**不检查 `cloudflaredExe`**） |
| `6_tunnel_process` | 查 `cloudflared` 进程数 | 只读查 `tailscale status --json`（`BackendState === "Running"`）+ `tailscale funnel status --json`（`AllowFunnel=true` 且指向 `127.0.0.1:<proxyPort>`） |
| `7_public_probe` | `HEAD https://<hostname>/mcp/<key>`=200 & `GET /health`=403 | 同逻辑，目标改为 `resolvePublicOrigin` 产出的 `https://<dnsName>[:port]` |
| `10_config_consistency` | 查端口互斥、`mention`、`uiMode`、`workspace`、`hostname` | 查端口互斥、`mention`、`uiMode`、`workspace`、`tailscalePort` 合法性、可选 `tailscaleHostname` 为 `*.ts.net`（不要求填 `hostname`） |

其余 7 项（`2_gateway_health`、`3_proxy_stats`、`4_proxy_security`、`5_proxy_annotations`、`8_cdp_gemini`、`9_no_rogue_approver`、`11_key_consistency`）完全共用。

---

## 6. 实施拆分与精确文件范围

零新增 npm 依赖，版本号统一为 `1.0.16`：

| 任务 | 职责 | 精确文件 |
| --- | --- | --- |
| **T1** | Tailscale CLI 探测、JSON 状态解析、错误分类、只读 `inspectTailscale`、带 ownership 的 `start/stopTailscaleFunnel` | 新建 `lib/tailscale.mjs` |
| **T2** | 4 个新字段、`detectTailscalePath`、`resolveTunnelProvider`、`resolvePublicOrigin`、`settings-service.mjs`（38 字段 + `visibleWhen` + 双分支校验） | `lib/config.mjs`、`lib/settings-service.mjs`、`index.js` |
| **T3** | `ensureLocalAssets`/`missingLocalAssets` 按 provider 跳过 `cloudflared.exe`、`inspectSetup` 双分支、`proxy.mjs` 加固 `isLocalDirectRequest` 与可选 Host 校验 | `lib/bootstrap.mjs`、`lib/proxy.mjs` |
| **T4** | `supervisor.mjs` 双 provider 启停/回滚/归属/看门狗、`doctor.mjs` 1/6/7/10 分支、`health-aggregator.mjs` `setup_stage` 与 `tunnel` 卡适配 | `lib/supervisor.mjs`、`lib/doctor.mjs`、`lib/health-aggregator.mjs` |
| **T5** | `client.js` 实现 `visibleWhen` 显隐与隐藏草稿保留、隧道卡文案更新；更新文档与版本 | `client.js`、`README.md`、`docs/DETAIL.md`、`package.json`、`package-lock.json` |
| **T6** | 新增 `test/unit.tailscale.test.mjs`，更新 `test/unit.settings.test.mjs` 字段计数断言（34→38），保留全部旧用例并执行真机验收 | `test/unit.tailscale.test.mjs`、`test/unit.settings.test.mjs`、`package.json` (`scripts.test`) |

---

## 7. 可执行验收测试矩阵与最终通过门槛

### 7.1 A 组：离线自动化单元测试（`npm test`，全自动，无网络/无安装依赖）

运行方式：在 `D:\Work\test\gemlatch-dev` 执行 `npm test`（新增 `test/unit.tailscale.test.mjs` 纳入 `scripts.test`，原有 4 个文件 121 条用例全部保留，仅 `unit.settings.test.mjs` L41–66 的字段数断言同步更新为 38）。

| 用例 ID | 覆盖目标 | 关键断言 |
| --- | --- | --- |
| `TS-U01` | 新装默认 Tailscale | 空配置 + 无受管 `cloudflared.yml` → `effectiveTunnelProvider === "tailscale"`, `providerSource === "auto-default-tailscale"` |
| `TS-U02` | 老 Cloudflare 迁移不中断 | 缺 `tunnelProvider` 但含 `hostname:"gemlatch.cptlu.cn"` 或受管 `cloudflared.yml` → `effectiveTunnelProvider === "cloudflare"`, `providerSource === "auto-legacy-cloudflare"` |
| `TS-U03` | 显式选择优先于旧痕迹 | 存在旧 `cloudflared.yml` 但 `tunnelProvider:"tailscale"` → `effectiveTunnelProvider === "tailscale"`；反向同理 |
| `TS-U04` | 不选 CF 不下载 `cloudflared.exe` | Tailscale 模式下 `missingLocalAssets()` 不含 `cloudflared.exe`，`ensureLocalAssets()` 不触发 `cloudflared` 下载 |
| `TS-U05` | Tailscale 状态机全分支解析 | 假 CLI 输出覆盖 `missing`、`daemon_down`、`login`、`funnel_approval`（含提取批准 URL）、`elevation_required`、`ready` |
| `TS-U06` | Ownership 接管 vs 外部映射 vs 端口冲突 | 同目标+有标记→`owned`；同目标+无标记→`external`（`stop` 不撤销）；不同目标占用→`conflict` 拒绝覆盖且触发 `start()` 回滚 |
| `TS-U07` | 停止清理精确性 | `stopTailscaleFunnel` 仅对自建端口发 `off` 并删 `tailscale-funnel.json`，绝不执行 `serve reset` |
| `TS-U08` | 代理安全加固 | 带 `x-forwarded-for`/`x-forwarded-host`/`tailscale-user-login` 访问 `/_proxy/stats` 返回非 200；错误 Host 访问 `/mcp/<key>` 返回 403；正确 `*.ts.net` Host + 正确 key 返回 200 |
| `TS-U09` | 38 字段校验与 `visibleWhen` | Tailscale 模式下留空 `hostname` 不报错/不告警；非法 `tailscalePort`（如 `8080`）与非 `.ts.net` `tailscaleHostname` 报精确 `fieldErrors` |
| `TS-U10` | 健康聚合与脱敏 | `buildTunnelHealth` 与 `buildSetupHealth` 覆盖 5 态；注入假 `secret.key` 后整个 `/state` 与 `/health` 输出零明文泄露 |
| `TS-U11` | Doctor 双分支 | `runDoctor` 在 Tailscale 模式下 `1_files`/`6_tunnel_process`/`7_public_probe`/`10_config_consistency` 全通过且不查 `cloudflared` |
| `TS-U12` | Client 装载与隐显草稿保留 | `unit.settings-client.test.mjs` 验证切换 provider 时隐藏字段草稿不丢失、零语法错误 |

### 7.2 B 组：Windows 11 本机真机验收（需用户完成外部交互步骤）

| 用例 ID | 场景 | 需用户介入 | 验收标准 |
| --- | --- | --- | --- |
| `TS-E01` | 未装 Tailscale 时的引导态 | 无 | 切 `tunnelProvider:"tailscale"`，设置页与 `doctor` 准确显示 `tailscale_missing` + 中文安装指引，不自动安装、不下载 `cloudflared.exe` |
| `TS-E02` | 安装、SSO 登录与首次 Funnel 批准 | **是**（用户安装 Tailscale、SSO 登录、首次浏览器点同意 Funnel） | 每一步刷新健康页如实反映 `tailscale_login` → `tailscale_funnel_approval` → `ready`，无假绿 |
| `TS-E03` | 真实 Tailscale Funnel 上线与公网探活 | 无 | `gemlatch_stack action=start` 返回 `tunnel:owned`；`doctor includePublic=true` 项 6/7 `PASS`；公网 `HEAD /mcp/<key>`=200、`/health`=403、`/_proxy/stats` 拒绝 |
| `TS-E04` | 经 Tailscale 端点的真实 Gemini 派单 | **是**（用户在 Dev Mode 更新 MCP App URL） | `gemlatch_delegate` 无报错完成工具调用并返回 `completed`，`11_key_consistency` 为 `PASS` |
| `TS-E05` | 停止栈与精确撤销 | 无 | `gemlatch_stack action=stop` 后 `tailscale funnel status --json` 确认本端口已撤销、`tailscale-funnel.json` 已删，健康页显示未运行且不自启 |
| `TS-E06` | 老 Cloudflare 用户无缝回归 | 无 | 切回 `tunnelProvider:"cloudflare"`（及恢复 `auto`+原 `gemlatch.cptlu.cn`），`cloudflared` 正常拉起、公网探活通过、设置页显示 `cloudflare` |
| `TS-E07` | 设置页 UI、窄屏、明暗主题与脱敏 | 无 | 切换 provider 时字段正确显隐且草稿不丢；全页 DOM 与 Network 响应零完整密钥/URL |
| `TS-E08` | 打包安装与哈希一致 | 无 | `npm pack` 安装到 `profile web`，关键源码与安装文件 SHA-256 一致 |

### 7.3 最终验收门槛（Must-Pass Gate）

全部满足以下条件，架构评审者才可给出「1.0.16 验收通过」：
1. `npm test` 全部通过（保留原有 121 条 + 新增 `TS-U01`~`TS-U12` 全绿，零跳过、零新增依赖）。
2. `TS-E01` ~ `TS-E08` 真机验收证据完整（带真实 `task_id`、doctor 输出与脱敏状态截图/JSON），其中未选 Cloudflare 零下载 `cloudflared`、老 Cloudflare 迁移零中断、真实 Tailscale Funnel 公网探活与委托成功、停栈精确撤销均为硬门槛。
3. 全链路（`/state`、`/health`、logs、`tailscale-funnel.json`、验收记录）零明文 `secret.key`、Cookie 或完整 MCP URL 泄露。

---

## 8. 残余风险、未决问题与明确非目标

### 8.1 残余风险（如实披露）

- **Tailscale Funnel 处于官方 beta**：存在不公开带宽限制，大体积文件传输或高频轮询可能受限；首次启用 DNS/TLS 传播最长可达 10 分钟，期间 `7_public_probe` 可能暂时失败。
- **Windows 权限与账号过期**：非管理员 DSH 进程无法直接修改 Funnel 映射，只能走外部手工预配（`external`）；Tailscale SSO 登录过期后隧道会中断，需用户重新登录客户端。
- **公网随机 URL 暴露面**：Funnel 将 MCP 代理暴露至公网，虽有 43 位随机密钥与 Host 校验，但无第二层 Google OAuth，泄露完整 URL 即等同泄露该工作区受控工具访问权。
- **免自购域名 ≠ 零账号**：仍需 Tailscale 账号与 tailnet 管理员权限（个人免费计划即本人）。

### 8.2 实施前待确认的未决问题（Open Questions）

1. **本机 `tailscale` 版本 CLI 参数核实**：待用户本机安装 Tailscale 后，需先以只读 `tailscale funnel --help` 核实 `--bg --https=<port> http://127.0.0.1:<proxyPort>` 与 `off` 精确语法（不同 1.5x/1.7x/1.8x 版本标志位顺序可能略有差异）。
2. **DSH 非管理员运行时的降级体验**：当前测试机为管理员权限；若后续目标用户以普通权限运行 DSH，是接受「提示在管理员终端执行单行命令并按 `external` 接入」，还是需要文档补充开机计划任务范例？建议 `1.0.16` 先采用清晰单行命令提示。
3. **是否需要新增 `gemlatch_setup` 快捷动作**：当前 `gemlatch_setup` 已有 `status` / `auto` / `guide`，已能覆盖 Tailscale 状态检查与 URL 引导；除非真机中发现需要单独触发「仅打开 Funnel 批准链接」，否则建议不膨胀 tool enum，保持现有工具面精简。

### 8.3 明确非目标

- 不自动下载/静默安装 Tailscale 客户端，不弹 UAC 提权，不绕过 SSO 或首次 Funnel 网页审批。
- 不支持仅 tailnet 内部可见的 Tailscale Serve 模式。
- 不引入浏览器扩展、Python 运行时或任何新的 npm 第三方依赖。
- 不删除或弱化现有 Cloudflare Tunnel 功能，不改动 `cordis.patch.yml` 或重启 DSH 宿主。
