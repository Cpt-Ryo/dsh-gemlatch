# dsh-gemlatch 1.0.15 设计方案：DSH 可视化设置与机制健康页

- **目标版本**：`dsh-gemlatch` `1.0.15`（基于当前 `1.0.14` 源码基线）
- **状态**：书面设计方案（未修改实现代码）
- **核心目标**：在 DSH 的 Settings 界面提供一个专用的 **GemLatch 设置与机制健康页**，把当前分散在工具返回与运行时日志里的黑箱机制透明化，集中管理全部配置项、展示各核心链路只读健康状态，同时严格守住密钥安全、零新增依赖、零回归旧测试与草稿不丢失的工程底线。

---

## 1. 源码事实核对（与设计简报差异说明）

在进入设计前，以 `D:\Work\test\gemlatch-dev` 实盘源码为准，核对出 4 处必须以源码为准的事实：

1. **配置字段实际为 34 个，而非 25 个**：
   - `client.js` 当前只渲染了 25 个字段（11 个 `MAIN_FIELDS` + 14 个 `ADVANCED_FIELDS`）。
   - `index.js` 的 `Config` 与 `FIELDS` 实际定义了 **34 个 `.volatile()` 字段**，多出的 9 个为：`gemlatchExe`、`cloudflaredExe`、`allowlistPath`、`keyFile`、`cloudflaredConfig`、`logDir`、`runtimeDir`、`ssePingMs`、`sseCloseMs`。
   - **设计决定**：全部 34 个字段纳入统一元数据表与校验体系；常规/进阶的 24 个字段分 5 组呈现，剩余 10 个（`gemlatchDir` + 9 个路径/SSE 覆写项）放入默认折叠的「专家路径与 SSE 调优」组，既消除黑箱又避免首屏信息过载。
2. **`browserMode` 代码默认值为 `"headless"`**：
   - `index.js`（L61）与 `lib/config.mjs`（L237）均以 `"headless"` 为默认；`client.js`（L16）文案一致。页面默认值与「恢复默认」语义必须严格对齐 `"headless"`。
3. **`index.js` 当前 `inject = ["tools"]`，不可把 `webServer` 写成强依赖**：
   - 现有单元测试或无 Web 服务的精简环境可能未挂载 `webServer` / `configEditor`。
   - **设计决定**：宿主插件保持 `tools` 为必选依赖，`webServer` 采用 Cordis 可选注入（`ctx.inject(["webServer"], ...)` 或 `optional: ["webServer"]`）；当 `webServer` 不存在时插件正常激活，仅跳过 HTTP 路由注册。
4. **`supervisor.stop()` 不关闭专用浏览器进程**：
   - `lib/supervisor.mjs`（L1046–1077）的 `stop()` 只停止 `tunnel`、`gateway`、`proxy`，不会强杀已启动的 Edge/Chrome。
   - **设计决定**：每个配置项标注精确的生效范围（`effectScope`）。修改 `browserMode` / `offscreenBrowserWindow` / `browserExe` / `browserProfileDir` / `cdpPort` 后，界面必须如实提示「配置已保存；浏览器启动参数需手动关闭专用浏览器或重新拉起后生效」，不得谎称已生效。

---

## 2. 总体架构与模块边界

### 2.1 分层原则

- **单一真相源**：配置默认值、字段元数据、校验规则、保存逻辑在 Host 侧收口，Client 与 `gemlatch_setup action=configure` 共享同一套保存与校验业务逻辑。
- **零新增依赖、零构建**：Host 仅用 Node.js 内置模块与现有 `@deepseek-ai/schemastery`；Client 保持单文件 `client.js`（仅 `require("react")`），直接由 `window.__ModuleLoader__` 加载。
- **不引入第二套 App / iframe**：完全寄生于 DSH 公开的 `settings.section` 槽位与 `--dsw-alias-*` 主题变量。

### 2.2 文件与职责划分

| 文件 | 类型 | 职责边界 |
| --- | --- | --- |
| `lib/settings-service.mjs` | 新增（纯逻辑 + 注入适配） | 34 字段规范元数据（分组、类型、范围、默认值、生效范围）；单字段与跨字段校验；`buildConfigProjection(rawConfig, normalized)`；共享 `saveConfigPatch({ patch, expectedRevision, restart, ... })`；配置快照版本号（revision）计算。 |
| `lib/health-aggregator.mjs` | 新增（只读聚合器） | 三层只读探测（Fast / Deep / Public）；统一状态枚举（`ok`/`degraded`/`fail`/`idle`/`unknown`）与 `stale` 标记；单在途去重（single-flight）与短 TTL 缓存；单项超时隔离；白名单脱敏输出与可执行中文建议。 |
| `lib/web-routes.mjs` | 新增（Host HTTP 适配） | 在 `ctx.webServer` 注册 `/api/plugins/dsh-gemlatch/*` 路由；同源/CSRF、Content-Type、16 KiB Body 上限、Method 校验、`Cache-Control: no-store`；返回统一 disposer 供 `ctx.effect` 回收。 |
| `index.js` | 最小改动 | 引入上述三个模块；`doConfigure` 改为复用 `saveConfigPatch`；维护 `applyState`（空闲/应用中/成功/失败）；通过 `ctx.inject(["webServer"], ...)` + `ctx.effect` 挂载/释放路由；保留现有 5 个工具与 2 秒 volatile watcher。 |
| `client.js` | 重构升级 | 单文件零构建 React 组件。同时注册 `settings.section`（专用完整页）与 `plugins.row.config`（兼容旧插件管理行，复用同一套字段渲染与校验，不维护两套逻辑）。 |
| `locale/zh.json`、`locale/en.json` | 小幅补充 | 仅补充 Settings 左侧导航标签文案（如 `settings.section.title`），保持既有 `meta` 字段不变。 |

### 2.3 DSH Client 扩展点注册策略

1. **主入口：`settings.section`（+ 可选 `settings.section.icon`）**
   - 注册到 DSH Settings 公开槽位：
     - `name: "settings.section"`，`id: "gemlatch"`，`order: 65`（排在 General 等核心项之后，不抢占首项），`label: () => "GemLatch"`。
     - 同步注册 `settings.section.icon`（`id: "gemlatch"`），使用内联轻量 SVG（源自 `icon.svg` 轮廓，走 `currentColor` 以自适应明暗主题）。
   - 组件接收 `{ close }`，内部自行通过同源 Host HTTP 拉取 `/api/plugins/dsh-gemlatch/state` 与 `/health`，不依赖 `plugins.row.config` 的 `props.form`。
2. **兼容入口：`plugins.row.config`（`key: "dsh-gemlatch#dsh-gemlatch"`）**
   - 保留 `props.view === "summary"` 的精简一行说明。
   - 展开态仍支持 `props.form`（`subscribe` / `getSnapshot` / `mutate`），但直接复用 `client.js` 内同一套 `FIELD_GROUPS`、`validateDraft`、`FieldControl` 组件，并在顶部提供一句引导提示（「完整运行健康总览与高级分组请前往「设置 → GemLatch」」），彻底消除两套表单逻辑漂移。

---

## 3. 信息架构与视觉规范

### 3.1 页面骨架（同页不杂乱）

采用**「顶部状态条 + 机制健康总览 + 分组配置编辑器 + 底部吸底操作栏」**四段式单页结构，主容器最大宽度 `920px`，居中排布：

1. **页头摘要栏（Header Bar）**
   - 左侧：GemLatch 标题、插件版本（如 `v1.0.15`）、总体状态徽章（`运行正常` / `部分降级` / `存在异常` / `未启动` / `等待初始化`）以及当前安装阶段（`setup.stage`）。
   - 右侧：上次刷新时间（`HH:MM:SS`，缓存过期时附加 `缓存/已过期` 徽章）与两个只读按钮：
     - **「刷新状态」**（触发 Deep 探测，含本地 10 项 + CDP）
     - **「公网探活」**（触发 Public 探测，额外验证 `https://<hostname>/mcp/<key>` 连通性，含 5 秒冷却）
   - 若正在进行资产下载（`downloads.length > 0`），页头下方自动展开**下载进度条带**（资产名、百分比、速率、ETA、是否断点续传），无下载时不占空间。
2. **机制健康总览区（Health Overview）**
   - 默认收起冗余原始日志，用 **2 列（窄屏 1 列）紧凑健康卡片**展示 8 个核心机制维度，每张卡片包含：**机制名 + 状态圆点与标签 + 1 行核心指标 +（异常/降级时）1 行可执行中文提示**。
   - 卡片支持点击展开「详情与诊断依据」（例如工具数、端口映射、重连退避时间、异常前缀等），默认折叠以保持清爽。
   - 右上角提供简洁**状态图例**（正常 / 降级 / 异常 / 未运行 / 未知），所有状态同时用颜色 + 文字 + 图标表达（不依赖单一色觉）。
3. **配置管理区（Settings Editor）**
   - 顶部提供**分组快速切换 / 锚点胶囊**（核心接入、启动与浏览器、审批与安全、隧道与端口、看门狗、专家路径与 SSE）及「仅看已修改项」筛选开关（有脏草稿时显示计数徽标）。
   - 每个配置组采用 DSH Settings 卡片容器（`--dsw-alias-settings-card-fill` + `--dsw-alias-settings-card-stroke`），组头带组名、简短说明与**「本组恢复默认」**次要按钮。
   - 每个字段行包含：标签、字段 key（等宽弱化显示）、生效范围标签（如「保存后重启栈」「需重启浏览器」）、输入控件、当前生效解析值提示（当用户输入留空且存在自动探测值时显示，如 `自动探测：D:\Software\GemLatch`）、行内校验错误与**单字段「恢复默认」**按钮（仅在当前值 ≠ 默认值时出现）。
4. **吸底草稿操作栏（Sticky Dirty Action Bar）**
   - 仅在存在未保存草稿（`dirtyCount > 0`）、保存中、应用重启中或存在保存结果反馈时浮现，避免常驻遮挡内容。
   - 左侧：显示「已修改 N 项」+ 预计影响提示（例如「含隧道/端口变更，保存后将自动重启托管栈」或「含浏览器启动参数，保存后需重开专用浏览器」；若检测到网关有 `active_task_id`，给出橙色提醒「当前有正在进行的派单，建议取消勾选自动重启或稍后保存」）。
   - 右侧：可选勾选框「保存后自动应用并重启托管栈」（默认跟随字段影响：含栈级变更时默认勾选，仅下次派单生效字段时默认不勾选）、**「撤销修改」**按钮、**「保存设置」**主按钮。

### 3.2 主题 Token 与无障碍规范

- **严格使用 `--dsw-alias-*`**，禁止写死浅色/深色十六进制背景与文字色：
  - 页面与卡片：`--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-alias-settings-card-fill`、`--dsw-alias-settings-card-stroke`、`--dsw-alias-card-tile-fill`
  - 边框与分割线：`--dsw-alias-border-l1`、`--dsw-alias-border-l2`、`--dsw-alias-separator-primary`
  - 文本层级：`--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-label-tertiary`、`--dsw-alias-label-on-color`
  - 状态语义：
    - `ok`：`--dsw-alias-state-success-primary` / `--dsw-alias-state-success-tertiary`
    - `degraded`：`--dsw-alias-state-warn-primary` / `--dsw-alias-state-warn-tertiary`
    - `fail`：`--dsw-alias-state-error-primary` / `--dsw-alias-state-error-secondary`
    - `idle` / `unknown`：`--dsw-alias-state-idle-primary` + `--dsw-alias-bg-layer-2`
  - 按钮与交互：`--dsw-alias-button-primary-fill`、`--dsw-alias-button-primary-hover`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-link`
- **控件与无障碍**：
  - 布尔项使用 `button[role="switch"][aria-checked]`（支持 `Space`/`Enter` 切换），而非简陋原生 checkbox。
  - 所有输入带 `<label htmlFor>` 与 `aria-describedby`（关联提示/错误文案），非法输入设 `aria-invalid="true"`。
  - 状态反馈区使用 `aria-live="polite"`，报错提示使用 `role="alert"`。
  - 焦点样式采用 `outline: 2px solid var(--dsw-alias-link); outline-offset: 2px`。
- **响应式断点**（基于容器宽度 / CSS `@media`）：
  - `>= 860px`：健康总览 2 列网格，配置项左右对齐（标签与说明在左，控件在右或上下紧凑排列）。
  - `< 720px`（窄屏/侧栏收窄）：健康总览切为 1 列，页头操作按钮自动换行不溢出，吸底操作栏改为纵向双行排布，长路径/主机名使用 `overflow-wrap: anywhere`，全程零横向滚动条。

---

## 4. 全部 34 个配置项设计（分组、默认值、校验与生效语义）

全部 34 个字段在 `index.js` 中均为 `.volatile()`。按实际运行影响划分为 4 种 `effectScope`：
- `next_delegate`：保存后立即被下次 `gemlatch_delegate` 读取，无需重启栈或浏览器。
- `stack_restart`：保存后需重启托管栈（gateway/proxy/tunnel）生效；勾选自动重启时由插件自动完成。
- `provision_and_stack_restart`：保存后可能触发 `cloudflared.yml` 重建与托管栈重启。
- `browser_restart`：保存后需关闭并重新拉起专用浏览器进程生效（`supervisor.stop()` 不会关闭浏览器）。

### 4.1 组 1：核心接入（5 项，默认展开）

| 字段 key | 中文标签 | 控件 | Schema 默认值 | 校验规则 | effectScope |
| --- | --- | --- | --- | --- | --- |
| `hostname` | 公网域名 | text | `""` | 留空允许（若 `enableTunnel=true` 给警告）；非空时先经 `normalizeHostname` 去除协议/路径/尾部点，再满足 `isValidHostname`（合法 FQDN，含 `.`，<=253 字符） | `provision_and_stack_restart` |
| `workspace` | 授权工作区目录 | text | `""` | 非空目录路径；Host 侧额外检查目录是否存在（不存在给警告或阻止启动，不静默回落 cwd） | `stack_restart` |
| `mention` | Gemini App 名称 | text | `"Gemlatch"` | 非空字符串，trim 后 1–64 字符，禁止换行 | `next_delegate` |
| `uiMode` | Gemini 界面模式 | select (`task`/`chat`) | `"task"` | 枚举 `task` / `chat`（兼容历史非空字符串） | `next_delegate` |
| `webModel` | 目标模型名称 | text（带 datalist：`Neon`/`Pro`） | `"Neon"` | 非空字符串，trim 后 1–64 字符 | `next_delegate` |

### 4.2 组 2：启动与专用浏览器（6 项，默认展开）

| 字段 key | 中文标签 | 控件 | Schema 默认值 | 校验规则 | effectScope |
| --- | --- | --- | --- | --- | --- |
| `autoStart` | DSH 启动时自动拉起栈 | switch | `true` | boolean | `next_delegate`（下次启动生效） |
| `enableBrowserAutoLaunch` | 自动拉起专用浏览器 | switch | `true` | boolean | `next_delegate` |
| `browserMode` | 浏览器运行模式 | select (`headless`/`background`/`visible`) | `"headless"` | 严格枚举 `BROWSER_MODES` | `browser_restart` |
| `offscreenBrowserWindow` | 屏外无节流窗口 | switch | `false` | boolean；`browserMode === "headless"` 时在界面显示弱化提示「headless 模式下自动忽略」 | `browser_restart` |
| `browserExe` | 浏览器可执行文件 | text | `""` | 留空自动探测 Chrome/Edge；非空时 Host 校验文件存在性（缺失给警告） | `browser_restart` |
| `browserProfileDir` | 浏览器独立配置目录 | text | `""` | 留空默认 `%LOCALAPPDATA%\gemlatch-chrome-profile`；非空禁止空字符/换行 | `browser_restart` |

### 4.3 组 3：授权审批与安全姿态（2 项，默认展开）

| 字段 key | 中文标签 | 控件 | Schema 默认值 | 校验规则 | effectScope |
| --- | --- | --- | --- | --- | --- |
| `autoApproveCards` | 自动点击 Allow 授权卡 | switch（带风险提示条） | `false` | boolean；开启时展示风险说明：仅在派单期间、同 App、白名单工具生效，`shell_exec` 永不自动点，写入审计日志 | `next_delegate` |
| `autoApproveMode` | 自动点击按钮策略 | select (`always`/`once`) | `"always"` | 严格枚举 `AUTO_APPROVE_MODES`；`autoApproveCards=false` 时仍可预览但标为「未启用时无效」 | `next_delegate` |

### 4.4 组 4：隧道、端口与下载镜像（8 项，默认展开/可折叠）

| 字段 key | 中文标签 | 控件 | Schema 默认值 | 校验规则 | effectScope |
| --- | --- | --- | --- | --- | --- |
| `enableTunnel` | 启用 Cloudflare 命名隧道 | switch | `true` | boolean；关闭后仅本机 `127.0.0.1` 代理 | `provision_and_stack_restart` |
| `tunnelName` | Cloudflare 隧道名称 | text | `"gemlatch"` | 非空字符串（启用隧道时必填），禁止空白字符 | `provision_and_stack_restart` |
| `tunnelId` | 隧道 UUID（可选） | text | `""` | 留空自动从托管 `cloudflared.yml` 读取；非空须满足 `isTunnelUuid`（8-4-4-4-12 hex） | `provision_and_stack_restart` |
| `tunnelProtocol` | 隧道传输协议 | select (`auto`/`http2`/`quic`) | `"auto"` | 严格枚举 `TUNNEL_PROTOCOLS` | `stack_restart` |
| `proxyPort` | 本地代理端口 | number | `3006` | 整数 `1–65535` | `provision_and_stack_restart` |
| `gatewayPort` | 本地网关端口 | number | `3007` | 整数 `1–65535` | `stack_restart` |
| `cdpPort` | 浏览器 CDP 调试端口 | number | `9222` | 整数 `1–65535` | `browser_restart` |
| `downloadMirrorBase` | 二进制下载镜像前缀 | text | `""` | 留空走官方源；非空须通过 `normalizeMirrorBase`（绝对 `http(s)://` URL 或含 `{url}` 模板，否则明确报错，不静默清空） | `next_delegate` |

### 4.5 组 5：看门狗与稳定性（3 项，默认展开/可折叠）

| 字段 key | 中文标签 | 控件 | Schema 默认值 | 校验规则 | effectScope |
| --- | --- | --- | --- | --- | --- |
| `watchdogEnabled` | 启用看门狗自动重启 | switch | `true` | boolean | `stack_restart` |
| `watchdogIntervalMs` | 看门狗巡检间隔 (ms) | number | `15000` | 整数 `3000–300000` | `stack_restart` |
| `watchdogMaxRestarts` | 本地崩溃最大重启次数 | number | `5` | 整数 `0–50`（仅计本地网关/代理异常，隧道重连独立退避） | `stack_restart` |

### 4.6 组 6：专家路径与 SSE 调优（10 项，默认折叠）

| 字段 key | 中文标签 | 控件 | Schema 默认值 | 校验规则 | effectScope |
| --- | --- | --- | --- | --- | --- |
| `gemlatchDir` | GemLatch 数据目录 | text | `""` | 留空按预设顺序自动探测，默认 `~/GemLatch` | `stack_restart` |
| `gemlatchExe` | `gemlatch.exe` 路径覆写 | text | `""` | 留空默认 `<gemlatchDir>/gemlatch.exe` | `stack_restart` |
| `cloudflaredExe` | `cloudflared.exe` 路径覆写 | text | `""` | 留空默认 `<gemlatchDir>/cloudflared.exe` | `stack_restart` |
| `allowlistPath` | `allowlist.toml` 路径覆写 | text | `""` | 留空默认 `<gemlatchDir>/allowlist.toml` | `stack_restart` |
| `keyFile` | `secret.key` 路径覆写 | text | `""` | 留空默认 `<gemlatchDir>/secret.key`（仅展示/编辑路径，绝不读出密钥原文） | `stack_restart` |
| `cloudflaredConfig` | `cloudflared.yml` 路径覆写 | text | `""` | 留空默认 `<gemlatchDir>/cloudflared.yml` | `provision_and_stack_restart` |
| `logDir` | 日志目录覆写 | text | `""` | 留空默认 `<gemlatchDir>/logs` | `stack_restart` |
| `runtimeDir` | 运行时状态目录覆写 | text | `""` | 留空默认 `<gemlatchDir>/.runtime` | `stack_restart` |
| `ssePingMs` | SSE 心跳间隔 (ms) | number | `15000` | 整数 `1000–120000` | `stack_restart` |
| `sseCloseMs` | SSE 空闲关闭超时 (ms) | number | `30000` | 整数 `2000–300000` | `stack_restart` |

### 4.7 跨字段校验规则

1. **端口互斥**：`proxyPort`、`gatewayPort`、`cdpPort` 三者必须两两不同（任两项相等则阻止保存并同时在冲突字段下标红）。
2. **SSE 时序合理**：`sseCloseMs` 必须大于 `ssePingMs`（否则阻止保存）。
3. **非阻塞告警（允许保存，显示黄色提示）**：
   - `enableTunnel === true` 且 `hostname === ""`：提示「已启用隧道但未填写公网域名，保存后隧道将停留在等待配置阶段」。
   - `workspace === ""` 或 Host 检测到目录不存在：提示「工作区路径不存在，网关无法启动」。

---

## 5. 交互状态机（保存、撤销、恢复默认、轮询与草稿保护）

### 5.1 草稿与恢复默认精确语义

- **草稿表示**：`draft` 为 `Record<fieldKey, rawValue>`，仅存用户修改过且与当前服务器基线值 `serverConfig[key]` 不同的字段。若用户把某字段改回与 `serverConfig[key]` 相等，则自动从 `draft` 删除该 key（`dirtyCount` 准确归零）。
- **单字段「恢复默认」**：仅在 `draft` 中将该字段设为 Schema 默认值（若服务器当前值已是默认值则移除该 key），**不立即落盘**，等待用户点击「保存设置」。
- **整组「本组恢复默认」**：仅遍历当前组字段，把非默认字段写入 `draft` 为其默认值；**绝不触碰其他组的草稿**。对「核心接入」组执行整组恢复默认前需二次确认（因为会清空 `hostname`/`workspace`）。
- **「撤销修改」**：清空 `draft` 与行内校验错误，恢复为当前 `serverConfig`。
- **部分字段校验失败**：点击「保存设置」时对 `draft` 中所有字段执行本地校验；若部分字段非法，仅在对应字段下方显示错误并将焦点滚至第一个错误项，**完整保留其余已编辑草稿**，绝不清空表单。

### 5.2 保存与生效反馈状态机

保存请求 `POST /api/plugins/dsh-gemlatch/config` 返回真实执行结果，UI 区分 6 种反馈态：

1. **保存中（`saving`）**：禁用保存/撤销按钮，显示「正在保存并应用配置…」。
2. **已保存且生效（`saved_applied`）**：清空已提交的 `draft` 键，更新 `revision` 与 `serverConfig`，触发一次 Fast 健康刷新：
   - 若仅改动 `next_delegate` 字段：提示「已保存，将在下一次派单生效。」
   - 若执行了 `restart: true` 且 `restarted === true`：提示「已保存，托管栈已按新配置重启就绪。」
3. **已保存但需人工重开浏览器（`saved_needs_browser_restart`）**：凡变更包含 `browser_restart` 范围字段，即使托管栈已重启，仍以温和的警告横幅说明「配置已保存；浏览器启动参数变更需关闭当前专用浏览器窗口后才会按新参数拉起。」
4. **已保存但托管栈未能拉起（`saved_stack_failed`）**：配置已落盘（不回滚用户合法输入，清空已落盘草稿），以错误横幅展示真实 `stage`、`lastError` 与下一步中文提示（例如工作区目录不存在或端口被占用），并立即刷新健康卡片。
5. **保存被拒绝（`rejected_validation` / `conflict_revision`）**：
   - 校验拒绝（HTTP 400）：返回 `{ fieldErrors: { [key]: message } }`，映射回对应字段，保留全部草稿。
   - 版本冲突（HTTP 409，例如聊天里的助手刚调过 `gemlatch_setup action=configure`）：保留用户草稿，在操作栏上方显示冲突横幅，提供两个按钮：**「查看差异并采用最新服务器配置」** 或 **「仍以我的修改覆盖保存」**。
6. **后端暂时不可达（`offline_unreachable`）**：不丢弃草稿，提示「暂时无法连接 DSH 后端，未保存的修改已保留在当前页面，请稍后重试保存。」

### 5.3 轮询与草稿保护规则

- **首屏加载**：请求 `GET /state`，显示轻量骨架占位；失败则展示重试按钮与明确错误原因。
- **定时只读轮询**：页面可见（`!document.hidden`）时每 **10 秒**请求一次 `GET /health?mode=fast`（仅更新 `health`、`downloads`、`applyState`、`serverRevision`）；当浏览器标签页不可见（`visibilitychange`）时暂停轮询，切回可见时立即补刷一次。
- **严禁闪空白与丢草稿**：
  - 轮询失败或超时时，**保留上一次成功渲染的健康数据**，仅在页头展示非阻塞横幅「暂时无法连接 DSH 后端，当前显示为 HH:MM:SS 的缓存状态」并给健康区打 `stale` 标签。
  - 轮询绝不重置 `draft`。若轮询发现 `serverRevision !== baseRevision`：
    - 当 `dirtyCount === 0` 时，静默拉取 `GET /state` 同步最新配置；
    - 当 `dirtyCount > 0` 时，**不覆盖 `draft`**，仅弹出温和横幅提示「后台配置已更新，点击刷新以同步（您当前的 N 项未保存修改不会丢失）」。
- **并发请求取消**：每次手动刷新或组件卸载时通过 `AbortController` 取消过期的在途请求，避免旧响应覆盖新响应。

---

## 6. 运行时健康聚合状态机与只读探测

### 6.1 统一状态枚举（绝不伪装正常）

| 状态值 | 中文标签 | 语义定义 |
| --- | --- | --- |
| `ok` | 正常 | 明确探测通过且满足当前配置预期 |
| `degraded` | 降级 | 核心功能可部分工作但存在风险/性能退化/告警（如外部非托管进程、重复隧道进程、存在未审批工具风险、协议回落、残留外部 `approve-agent`、缓存过期） |
| `fail` | 异常 | 必需机制未运行、探活失败、端口冲突、密钥不匹配或配置阻断 |
| `idle` | 未运行 / 已停用 | 配置显式关闭（如 `enableTunnel=false`、`autoApproveCards=false`、`watchdogEnabled=false`）或 `autoStart=false` 且当前未启动 |
| `unknown` | 未知 | 尚未执行该层级探测（例如未触发公网探活）、探测超时或依赖的前置服务未运行导致无法判断 |

### 6.2 三层只读探测策略（严格零副作用）

所有探测均**严格只读**：绝不自动拉起浏览器、绝不自动重启栈、绝不点击网页按钮、绝不修改 `secret.key` 或 `delegate-session.json`。

| 层级 | 触发方式 | 预算与超时 | 探测内容 |
| --- | --- | --- | --- |
| **Tier 0（Fast）** | 首屏、10 秒轮询、保存后刷新 | 总预算 <= 1.2s，单项超时 800ms | 内存 `supervisor.status()`、`getDownloadStatus()`、`inspectSetup(config)`（纯本地 fs）、本地 `127.0.0.1:<gatewayPort>/health`、本地 `127.0.0.1:<proxyPort>/_proxy/stats`、本地 CDP `/json/version`、`approval-audit.jsonl` 尾部摘要统计（不读全文）；附带最近一次 Tier 1/2 缓存结果（带 `checkedAt` 与 `stale`）。 |
| **Tier 1（Deep）** | 点击「刷新状态」；首屏后异步补刷一次（TTL 60s） | 总预算 <= 18s，单项独立超时 | 复用 `runDoctor(config, { includePublic: false, includeCdp: true })`（含 `tools/list` 注解校验、cloudflared 进程数、`gemlatch task probe-cdp` 登录与输入框就绪、rogue `approve-agent` 检查、配置一致性、密钥一致性）。 |
| **Tier 2（Public）** | 仅点击「公网探活」（5s 冷却） | 总预算 <= 20s，公网探活 10s | `runDoctor(config, { includePublic: true, includeCdp: true })`，额外验证公网 `HEAD /mcp/<key>=200` 与 `GET /health=403`。 |

- **单在途去重（Single-flight）**：同级别并发请求共享同一个 Promise，防止用户连点或多标签页把本地 `probe-cdp` / `powershell` 打满。
- **故障隔离**：每个探针 `Promise.allSettled` 独立捕获异常与超时，单个探针超时仅将该卡片置为 `unknown`（附原因「探测超时」），绝不拖垮其他卡片。

### 6.3 8 张健康卡片映射与脱敏规则

| 卡片 ID | 数据来源 | 状态判定要点 | 可执行中文提示示例（零密钥泄露） |
| --- | --- | --- | --- |
| `setup_stage` | `inspectSetup()` + `getDownloadStatus()` | `ready` → `ok`；下载中 → `degraded`；缺资产/缺目录/缺登录/缺域名 → `fail` | 如「尚未完成 Cloudflare 授权，请在对话中执行 `gemlatch_setup action=cloudflare_login`」 |
| `gateway` | `supervisor.status().gateway` + `/health` | `owned` 且 `/health` `status=ok, delegate=true` → `ok`；`external` → `degraded`；`down`（`autoStart=false` 且未启 → `idle`，否则 `fail`） | 如「本地网关未监听 3007 端口，请在对话中执行 `gemlatch_stack action=start` 或检查工作区目录是否存在」 |
| `proxy` | `supervisor.status().proxy` + `/_proxy/stats` + doctor #4/#5 | `owned` 且 `preserveAnnotations=true` 且安全边界通过 → `ok`；外部代理 → `degraded`；未监听或剥离注解 → `fail` | 展示请求数、工具调用总数、活跃 SSE 数、最近调用工具名（绝不展示完整路径/密钥） |
| `tunnel` | `supervisor.status().tunnel` + doctor #6/#7 | `enableTunnel=false` → `idle`；`owned` 且 1 进程（若已做公网探活则需 200/403）→ `ok`；多进程/重连退避中/`tunnelWarning` → `degraded`；无进程或公网失败 → `fail` | 展示配置协议 vs 生效协议（如 `auto → http2`）、重连次数与下次重试时间；公网未测时注明「未执行公网探活」 |
| `browser_cdp` | `cdp.getCdpVersion()` + `supervisor.status()` | CDP 可达 → `ok`；不可达且 `enableBrowserAutoLaunch=false` → `idle`；不可达且已启用 → `fail` | 展示 `browserMode`、`offscreenBrowserWindow`、浏览器版本串与 CDP 端口；提示「需要人工登录或确认时，可在对话中执行 `gemlatch_setup action=open_browser`」 |
| `gemini_web` | doctor #8（`probe-cdp`）+ `geminiReadyReason` | `logged_in && input_ready` → `ok`；CDP 通但未就绪/未登录/未执行 Deep 探测 → `degraded` 或 `unknown`；CDP 断 → `fail` | 展示页面实际 `ui_mode`、`web_model`，若与配置不一致标 `degraded` 并提示对齐设置或页面选择 |
| `key_consistency` | `/_proxy/stats` `recentMismatchKeys` + doctor #11 | 代理运行且近 30 分钟无不匹配 → `ok`；存在不匹配候选 → `fail`；代理未运行 → `unknown` | 仅展示**脱敏前 6 位前缀 + 长度 + SHA-256 前 12 位 + 最近出现时间**；提示「请在对话中执行 `gemlatch_setup action=adopt_key` 并传入该 6 位前缀，或用 `gemlatch_setup action=guide` 重新复制 URL」 |
| `approval_watchdog` | `autoApproveCards` + doctor #9 + `approval-audit.jsonl` + `supervisor.status()` | 展示两项运行态：自动审批姿态（关闭显示「默认关闭（安全）」，开启显示模式与近 24h 自动点击次数/是否熔断；发现外部 `approve-agent` 标 `degraded`）+ 看门狗状态（`watchdogActive`、`localCrashRestarts/max`、`tunnelReconnects`、`lastError`） | 发现外部 `approve-agent` 时提示停止外部脚本；崩溃次数打满时提示查看日志路径并重启栈 |

---

## 7. Host / Client HTTP API 契约与安全边界

### 7.1 路由清单（基于 `@deepseek-ai/dsh-host-webserver`）

统一前缀 `/api/plugins/dsh-gemlatch`，全部使用默认 `auth: "required"`（绝不设为 `anonymous`），全部响应携带 `Cache-Control: no-store, max-age=0` 与 `X-Content-Type-Options: nosniff`：

| 路由 | 注册方式 | 作用与核心约束 |
| --- | --- | --- |
| `GET /api/plugins/dsh-gemlatch/state` | `webServer.register({ kind: "exact", path, resource })` | 返回完整页面初始化快照：`{ ok, version, revision, writable, schemaMeta, config, effective, defaults, applyState, health, downloads }`。仅做 Tier 0 Fast 探测，保证首屏秒开。 |
| `GET /api/plugins/dsh-gemlatch/health` | `webServer.register({ kind: "exact", path, resource })` | 查询参数 `mode=fast\|deep\|public`（非法值按 `fast` 处理）。返回 `{ ok, mode, serverRevision, applyState, health, downloads, generatedAt }`。 |
| `POST /api/plugins/dsh-gemlatch/config` | `webServer.register({ kind: "exact", path, handler })` | 仅接受 `POST`（其余返回 `405`）；校验 `Content-Type: application/json`；Body 上限 **16 KiB**（超限 `413`）；校验同源 `Origin` / `Sec-Fetch-Site`（防跨站请求伪造）；调用共享 `saveConfigPatch`。 |

### 7.2 核心 Payload 结构（白名单字段）

**1. `GET /state` 响应示例结构**：
```jsonc
{
  "ok": true,
  "version": "1.0.15",
  "revision": "sha256-16hex",
  "writable": true,
  "config": { /* 34 个配置字段当前原始值（经白名单 FIELDS 过滤） */ },
  "effective": {
    "gemlatchDir": "D:\\Software\\GemLatch",
    "browserExe": "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "browserProfileDir": "...",
    "logDir": "...",
    "runtimeDir": "...",
    "endpointMasked": "https://gemini.example.com/mcp/abcd...(43B)"
  },
  "defaults": { /* 34 个字段的 Schema 默认值 */ },
  "applyState": {
    "status": "idle", // idle | applying | applied | failed
    "updatedAt": "2026-12-23T16:40:00.000Z",
    "lastError": ""
  },
  "downloads": [ /* getDownloadStatus() 脱敏数组 */ ],
  "health": {
    "overall": "ok", // ok | degraded | fail | idle | unknown
    "mode": "fast",
    "checkedAt": "2026-12-23T16:40:00.000Z",
    "deepCheckedAt": "2026-12-23T16:39:40.000Z",
    "publicCheckedAt": null,
    "stale": false,
    "activeTaskId": null,
    "items": [
      {
        "id": "tunnel",
        "title": "公网隧道",
        "status": "ok",
        "summary": "托管运行中 · http2",
        "hint": "",
        "checkedAt": "2026-12-23T16:40:00.000Z",
        "stale": false,
        "metrics": { "ownership": "owned", "protocolEffective": "http2", "reconnects": 0 }
      }
    ]
  }
}
```

**2. `POST /config` 请求与响应**：
- 请求体：`{ "patch": { ... }, "revision": "sha256-16hex", "forceOverwrite": false, "restart": true }`
- 成功（HTTP 200）：
  `{ "ok": true, "revision": "new-16hex", "saved": { ... }, "restarted": true, "needsBrowserRestart": false, "warnings": [], "stage": "ready", "applyState": { ... }, "health": { ... } }`
- 校验失败（HTTP 400）：
  `{ "ok": false, "code": "validation_error", "message": "存在 2 项配置错误", "fieldErrors": { "proxyPort": "不能与 gatewayPort 相同" } }`
- 版本冲突（HTTP 409）：
  `{ "ok": false, "code": "revision_conflict", "message": "配置已被外部修改", "currentRevision": "latest-16hex" }`
- 编辑器不可用（HTTP 503）：
  `{ "ok": false, "code": "config_editor_unavailable", "message": "当前 DSH 环境不支持在线保存配置" }`

### 7.3 安全与隐私硬边界

1. **绝不暴露敏感信息**：
   - `secret.key` 全文、完整 MCP URL（`/mcp/<43位密钥>`）、`cloudflared` 凭据 JSON 内容、Cookie、密码/验证码、`.mcp-trash/delegate-session.json` 原文，均不得出现在任何 HTTP 响应、页面 DOM 或客户端日志中。
   - `lib/health-aggregator.mjs` 出口设置双层防护：**白名单字段组装** + **防御性字符串脱敏**（复用 `redactMcpToken` 并将当前 `secret.key` 全文强制替换为 `<redacted-key>`）。
   - `effective.endpointMasked` 只保留 `maskEndpoint()` 格式（前 4 位 + 字节长度）；需要完整 URL 时，界面明确引导用户在对话中调用 `gemlatch_setup action=guide` 或 `gemlatch_stack action=url`。
2. **为什么不复用 Cloudflare 隧道 / MCP 代理端口（3006）？**
   - 3006 代理是对外暴露给 Gemini Web 的 MCP 通道，依赖 URL 口令鉴权且受公网暴露面约束；而设置与健康页属于**本机 DSH 管理面**，必须走 DSH 内置 `webServer`（带 DSH 登录态与同源保护），绝不把管理接口暴露到公网隧道。
3. **为什么不用 Agent Tool 执行代替直接 HTTP 聚合？**
   - Agent Tool 需要经过 LLM 对话轮次与上下文开销，无法支撑 10 秒静音轮询与毫秒级首屏渲染，也不应由设置页自动触发具有副作用的工具动作。
4. **生命周期与防泄漏**：
   - 所有 `webServer.register(...)` 返回的 disposer 必须注册在 `ctx.effect` 清理函数中；插件重载或禁用时自动注销路由，杜绝重复注册。
   - `saveConfigPatch` 内部沿用 `settingsFormSaving` 互斥锁，避免与 `index.js` 的 2 秒 volatile watcher 竞争重复重启。

---

## 8. 实施拆分与精确文件范围

按依赖顺序拆为 5 个可独立单测的最小任务（总计零新增 npm 依赖）：

| 阶段 | 任务内容 | 精确文件范围 | 交付验证 |
| --- | --- | --- | --- |
| **S1** | 实现配置元数据、34 字段校验、跨字段校验、revision 计算与共享 `saveConfigPatch` | 新增 `lib/settings-service.mjs`；更新 `index.js`（`doConfigure` 复用之） | 单元测试覆盖 34 字段默认值、非法值拦截、端口冲突、SSE 校验、revision 冲突、`restart:false/true` 与 `needsBrowserRestart` 判定 |
| **S2** | 实现三层只读健康聚合器（Fast / Deep / Public）、状态枚举、超时隔离、single-flight 与脱敏出口 | 新增 `lib/health-aggregator.mjs` | 单元测试使用依赖注入假探针覆盖全部 5 种状态、超时隔离、stale 缓存、密钥全文强制脱敏 |
| **S3** | 实现 Host HTTP 路由与安全守卫（`GET /state`、`GET /health`、`POST /config`），并在 `index.js` 以可选 `webServer` + `ctx.effect` 挂载释放 | 新增 `lib/web-routes.mjs`；更新 `index.js` | 单元测试使用模拟 `webServer` 覆盖 method/405、16 KiB/413、同源校验、no-store、disposer 清理、无 `webServer` 时插件正常加载 |
| **S4** | 重构 `client.js`：注册 `settings.section` + `settings.section.icon`，保留 `plugins.row.config` 共享表单核心，完成健康卡片、34 字段分组编辑、吸底操作栏、10 秒轮询与草稿保护、明暗主题与窄屏布局 | 更新 `client.js`、`locale/zh.json`、`locale/en.json` | 语法与模块装载检查（在 Node 沙箱注入假 `window.__ModuleLoader__` + 假 React 验证注册槽位与纯校验函数） |
| **S5** | 文档同步、打包安装与真机全链路验收 | 更新 `README.md`、`docs/DETAIL.md`、`package.json`（升 `1.0.15`） | `npm test` 全部通过（保留原有 104 条用例零删减）+ 真机验收 |

---

## 9. 测试与真机验收策略

### 9.1 自动化测试（`node --test`，零新增测试框架）

在 `test/unit.test.mjs`（或新增 `test/unit.settings.test.mjs` 纳入 `npm test`）中新增覆盖：
1. **配置与保存契约**：34 字段与 `index.js` `FIELDS` 1:1 对齐（防遗漏）；非法端口/主机名/镜像 URL/UUID/SSE 逆序均返回精确 `fieldErrors`；`revision` 冲突返回 `409`；`browserMode` 等修改准确返回 `needsBrowserRestart: true`。
2. **健康聚合器**：正常态、网关断开、隧道关闭（`idle`）、外部代理（`degraded`）、单项探针超时不拖垮其他项（`unknown`）、密钥不匹配仅输出 6 位前缀、强制注入假 `secret.key` 到错误细节后输出中绝对不含明文密钥。
3. **HTTP 路由安全**：非 `POST` 返回 `405`、超 16 KiB 返回 `413`、非 JSON 返回 `415`、跨站 `Origin` 拒绝返回 `403`、响应头必含 `Cache-Control: no-store`、插件 dispose 后路由全部注销。
4. **Client 最小可执行校验**：在 `node --test` 中加载 `client.js`（注入最小 stub `window.__ModuleLoader__` 与 `React`），断言同时注册了 `settings.section`（`id: "gemlatch"`）、`settings.section.icon` 与 `plugins.row.config`，且无运行时语法/引用错误。

### 9.2 真机验收清单（Windows 11 + DSH `http://127.0.0.1:3080`）

1. **正常态检查**：打开 DSH「设置 → GemLatch」，确认首屏 1 秒内渲染，8 张健康卡片真实反映当前运行态（gateway/proxy/tunnel=owned、headless Edge CDP 9222、Gemini 就绪、`autoApproveCards` 与当前配置一致），全页检查 DOM 与 Network 响应确认零完整密钥 / MCP URL。
2. **可逆降级验证（证明只读且不伪装正常）**：
   - 通过 `gemlatch_stack action=stop` 停掉托管栈，点击「刷新状态」与等待一次自动轮询：网关/代理/隧道卡片必须变为 `fail`（或 `idle`），总状态不为 `ok`，且页面**不得自动拉起**托管栈。
   - 恢复 `gemlatch_stack action=start` 后刷新，状态回归 `ok`。
3. **保存与草稿保护验证**：
   - 修改任意字段（不保存），等待 10 秒定时轮询完成（及模拟后端短时断开），确认输入框中的未保存草稿不被清空、页面不闪白。
   - 故意填错一个端口并同时修改一个合法字段，点击保存：仅端口报错，合法字段草稿完整保留。
   - 测试单字段「恢复默认」、整组「本组恢复默认」与「撤销修改」。
   - 保存一次真实可逆修改（如 `watchdogIntervalMs`），验证返回状态、重启反馈及落盘一致，再改回原值。
4. **布局与主题验证**：分别在桌面宽屏（>=1200px）与窄屏（<=640px）、浅色与深色主题下检查卡片排布、文字对比度、无横向滚动条、键盘 Tab/Space 操作开关。
5. **旧入口与核心回归**：打开「插件 → dsh-gemlatch → 配置」验证 `plugins.row.config` 仍可正常展开与保存；确认 `gemlatch_delegate`、`autoApproveCards`、续聊与无头默认无任何回归。

---

## 10. 已知残余与明确不做项

1. **明确不放入本页的高危/会话级操作**：
   - 不在设置页提供「显示完整 MCP URL / secret.key」、「一键执行 `adopt_key`」、「一键 `warmup`」、「一键 `cloudflare_login`」或「直接重启 DSH 宿主」按钮。上述操作涉及凭据暴露、浏览器交互或可能中断正在运行的派单，继续保留在 DSH 对话工具中由用户显式触发。
   - 不在本页提供 `start`/`stop` 托管栈开关按钮（仅保留保存配置时的「保存后自动重启托管栈」选项，并在检测到 `active_task_id` 时主动预警）。
2. **专用浏览器重启仍需独立触发**：受限于 `supervisor.stop()` 不强杀浏览器进程的设计，修改 `browserMode` / `offscreenBrowserWindow` / `cdpPort` 等字段后，本版本通过明确提示引导用户关闭旧专用浏览器窗口，不擅自强杀用户可能正在查看的浏览器窗口。
3. **无内置日志流查看器**：本版本仅在健康卡片中展示脱敏后的统计计数、最近报错与本地日志文件路径，不做实时日志 tail 窗口，避免日志体积与意外信息泄露。
4. **沿用已知非阻塞项**：`autoApproveCards=true` 与 `continue`/`conversation` 组合时的 `baselineTabs` 交互、以及 `mode=new` 的上游选人波动，均与本设置页功能正交，不在 `1.0.15` 中扩大范围。
