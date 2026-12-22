# dsh-gemlatch v1.0.10 架构与改动设计方案

> 基于 `dsh-gemlatch` v1.0.9（零构建、无前端框架、仅依赖 `@deepseek-ai/schemastery` + `undici`），面向真实部署环境（Windows 11 + Edge + CDP 9222 独立 Profile + Clash Verge mihomo TUN fake-ip 模式）设计。不引入任何新第三方依赖，不重构无关模块。

---

## 1. 结论摘要

| 主题 | 推荐方案 | 核心收益 | 关键约束 / 风险对冲 |
| --- | --- | --- | --- |
| **1. 无头浏览器** | 新增 `browserMode`：`background`（**默认**，有头最小化 + 禁遮挡节流 + CDP 原地召回）/ `headless`（`--headless=new` 可选）/ `visible` | 兼顾零反自动化降权、不抢焦点、需人工介入时原地召回不丢会话 | `headless` 下遇到 `exitCode=4` 自动 `Browser.close` 后以有头模式重启同 Profile |
| **2. 自动授权卡** | 新增 `autoApproveCards`（默认 `false`）；仅在 `delegate` 执行期通过 `undici` WebSocket 连 CDP，四重守卫识别后点击并落审计日志 | 可选全自动免人工点击，同时严格限定作用域与可审计性 | 永不自动点 `shell_exec`、登录/CAPTCHA；保留 `9_no_rogue_approver` 拦截外部脚本 |
| **3. 预热全覆盖** | 新增 `gemlatch_setup action=warmup`，单次 delegate 任务分三阶段触发全部 10 个工具，用 `safe_patch`→`rollback_last` 自清理 + `git_readonly` 只读预设 | 一次预热覆盖全部 10 工具，工作区零残留、零破坏 | 通过 `proxy.mjs` 实时记录 `tools/call` 名称校验 10/10 覆盖率 |
| **4. 传输自动回落** | 新增 `tunnelProtocol`（`auto` / `http2` / `quic`，默认 `auto`）；`startTunnel` 启动后监听日志 8–12s，检测 QUIC 失败自动写 `protocol: http2` 并重启 | 解决 Clash TUN fake-ip 拦 UDP 7844 导致的公网 530，且删行可自愈 | `cloudflaredConfigMatches()` 在 `auto` 下不强制校验 `protocol` 行，避免无限重配 |
| **5. Key 一致性与 Adopt** | `proxy.mjs` 脱敏落盘 + 内存/0600 缓冲最近远端 43 位 404 key；`doctor` 新增第 11 项；`gemlatch_setup` 新增 `adopt_key` | 换机后 1 条命令无痛接管旧 App key，无需进浏览器改 URL | 完整旧 key 不写 `proxy.log`、不回传 LLM 上下文；`adopt_key` 需前缀确认并备份旧 key |
| **6. 下载可观测 + 镜像** | 新增 `downloadMirrorBase`；`downloadFile` 改 `undici` 流式进度 + `Range` 续传 + 空闲超时重试 + 原子落盘；`setup status` 透出进度/ETA | 慢网安装可观测、可加速、断流可续传 | 镜像仅做 URL 替换，强制校验硬编码 `PINNED.*Sha256`，失败自动回退 GitHub 官方源 |

---

## 2. 六项逐一设计方案

### 2.1 无头浏览器与不抢焦点运行

#### 三条路线对比（Windows 11 + Edge + Google 登录态与反自动化）

| 维度 | 路线 A：`--headless=new` | 路线 B：离屏窗口（`--window-position=-32000,-32000`） | 路线 C：真正最小化（`--start-minimized` + CDP `setWindowBounds`） |
| --- | --- | --- | --- |
| **Google 登录态 & 反自动化** | **中风险**：默认 UA 含 `HeadlessEdg`，GPU/WebGL/媒体设备指纹有差异；已登录 Cookie 通常可跑，但首次登录或凭证刷新易触发 CAPTCHA / “浏览器不安全” | **无风险**：完整有头 Edge，UA 与渲染管线完全真实 | **无风险**：完整有头 Edge，指纹完全真实 |
| **弹窗与抢焦点** | **最优**：零窗口、零任务栏图标、绝不抢焦点 | **较差**：`-32000,-32000` 是 Win32 最小化魔数，Win11 DWM + Edge `Preferences` 常将其拉回主屏并抢焦点，且仍有任务栏图标 | **较好**：配合启动后立即 CDP `minimized` 可保持在任务栏最小化；但冷启动瞬间仍可能有 100–300ms 闪烁 |
| **Chromium 节流影响** | 无遮挡节流，但默认视口小（需显式 `--window-size=1280,900`） | 无遮挡节流 | **有遮挡节流**：最小化后触发 `CalculateNativeWinOcclusion`，需加防节流启动参数 |
| **人工接管授权卡 / 登录** | **硬伤**：独立 Profile 有 `SingletonLock`，无法直接显示窗口；必须杀进程重启有头 Edge，导致当前 `delegate --continue` 上下文丢失 | **优**：可通过 CDP `Browser.setWindowBounds` 原地拉回屏幕，不杀进程 | **优**：用户点任务栏图标或插件调 CDP `normal` + `Page.bringToFront` 即可原地接管 |

#### 推荐路线与具体启动参数

新增配置 `browserMode`：`background`（默认） / `headless` / `visible`。

1. **`background` 模式（默认推荐）**：采用 **路线 C + 禁遮挡节流**（有头 Edge，最稳妥保 Google 登录态且支持原地召回）：
   ```text
   --remote-debugging-port=<cdpPort>
   --user-data-dir=<browserProfileDir>
   --window-size=1280,900
   --start-minimized
   --no-first-run
   --no-default-browser-check
   --disable-backgrounding-occluded-windows
   --disable-renderer-backgrounding
   --disable-features=CalculateNativeWinOcclusion
   https://gemini.google.com/app
   ```
   CDP 端口就绪后，立即经由新建的轻量模块 `lib/cdp.mjs`（基于 Node + `undici` `WebSocket`，零新依赖）调用 `Browser.getWindowForTarget` + `Browser.setWindowBounds({ windowState: "minimized" })`，兜底纠正 Edge 忽略 `--start-minimized` 的情况。

2. **`headless` 模式（纯无头，零任务栏图标，用户主动开启）**：
   ```text
   --headless=new
   --remote-debugging-port=<cdpPort>
   --user-data-dir=<browserProfileDir>
   --window-size=1280,900
   --no-first-run
   --no-default-browser-check
   --disable-blink-features=AutomationControlled
   https://gemini.google.com/app
   ```
   *注意*：`gemlatch_setup action=open_browser` 始终以 **visible** 模式拉起（用于首次 Google 登录和 Dev Mode 注册）。

#### CDP 探针（`waitGeminiReady`）改动

现有 `supervisor.mjs:waitGeminiReady` 仅反复执行 `gemlatch.exe task probe-cdp`。在 `background` / `headless` 下需增强 3 点：
1. **探测运行态与标签页**：先请求 `http://127.0.0.1:<cdpPort>/json/version` 与 `/json/list`：
   - 记录当前浏览器是否为 headless（`Browser` 字段含 `Headless`）。
   - 若浏览器已开但无 `gemini.google.com` 标签页，通过 `/json/new?https://gemini.google.com/app` 自动补开，避免 `waitGeminiReady` 空等超时。
2. **保留 `gemlatch.exe task probe-cdp` 作为主探针**：因已加 `--window-size=1280,900` 与禁遮挡参数，DOM 布局与 `input_ready` 判定与有头模式一致，无需改 `gemlatch.exe`。
3. **区分失败原因**：`waitGeminiReady` 返回结构化原因（保持向后兼容可由内部方法 `waitGeminiReadyDetail()` 提供）：`ready` / `not_logged_in` / `cdp_down` / `timeout`，便于在 `headless` 登录失效时快速提示切换有头登录。

#### 无头/后台模式下应对“需要人看的授权卡 / 登录 / CAPTCHA”

当 `dispatchDelegate` 收到 `exitCode === 4`（且未启用 `autoApproveCards`，或遇到登录/验证码）：
- 若当前为 **`background`**：调用 `supervisor.bringBrowserToFront()`（CDP `Browser.setWindowBounds({ windowState: "normal", left: 120, top: 80, width: 1280, height: 900 })` + `Page.bringToFront`），**原地弹出当前会话窗口**，提示用户点击后 `mode="continue", force=true` 继续。
- 若当前为 **`headless`**：无法原地转有头；在返回的 `policy.hint` 中明确说明当前为无头模式，并支持 `gemlatch_setup action=open_browser`（检测现有 CDP 为 Headless 时，先发 CDP `Browser.close` 优雅释放 `SingletonLock`，再以有头模式拉起同 Profile）。

#### 风险与取舍
- **取舍**：放弃纯 `--window-position=-32000,-32000`，因 Win11 DWM 与 Edge 窗口记忆使其极不稳定；放弃把 `--headless=new` 设为默认，避免老用户在 Google 登录过期时陷入“看不到窗口又不知道卡在哪”的黑盒。
- **风险**：Edge 极少数版本在 `--start-minimized` 启动瞬间仍可能闪现任务栏高亮；对彻底零打扰有强需求的用户可显式切到 `browserMode: "headless"`。

---

### 2.2 自动处理授权卡（`autoApproveCards`，默认关闭）

#### 核心架构与 `exitCode=4` 竞态处理

`gemlatch.exe delegate` 在检测到网页出现 Allow/Deny 卡片后会以 `exitCode=4` 退出。因此不能在外部常驻后台脚本（那样既违背审计边界，又容易与 `delegate` 竞态），而是把授权卡处理器做成 **仅绑定单次 `dispatchDelegate` 生命周期的协程**（`lib/card-approver.mjs`）：

1. **前置守卫**：`config.autoApproveCards === true` 时才激活；通过 `AbortController` 绑定在 `dispatchDelegate` 的 `try ... finally` 中，`delegate` 结束立即断开 CDP WebSocket，**绝不常驻**。
2. **双阶段协作**：
   - **飞行中监听**：在 `runDelegateOnce` 启动同时开启 CDP 轮询（间隔 800ms），在 `gemlatch.exe` 判定超时或退 4 之前直接点掉卡片，单次完成任务。
   - **Exit 4 有界恢复**：若 `gemlatch.exe` 抢先退出了 `exitCode=4`，检查审批器是否在最近 3 秒刚点过卡片，或当前页面仍有匹配本 App 的授权卡：若有，点击后自动用 `--continue --force` 恢复一次（单次 `dispatchDelegate` 最多自动恢复 3 次）；若检测到登录页/CAPTCHA/无匹配卡片，**立即放弃**并原样返回 `exitCode=4`。

#### DOM / ARIA 识别与四重防误点策略

通过 CDP `Runtime.evaluate` 在当前活跃的 `gemini.google.com` 标签页内执行只读扫描脚本（支持穿透 open `shadowRoot`），**必须同时满足全部 4 条守卫**才允许点击：

1. **页面守卫**：`location.origin === "https://gemini.google.com"` 且路径非登录/同意页；页面不含 `iframe[src*="recaptcha"]` 或登录按钮遮罩。
2. **容器与身份守卫**：定位可见的卡片/对话框容器（优先匹配 `[role="dialog"], [role="alertdialog"], mat-card, [class*="tool-confirm"], [class*="confirmation"]`，兜底查找包含成对拒绝/允许按钮的最小可见祖先 `div`/`section`，高度 < 600px）：
   - 容器文本**必须**包含当前配置的 `config.mention`（不区分大小写词边界匹配）。
   - 从容器文本或代码块中提取工具名（匹配当前网关 `tools/list` 已知工具名集合）。
   - **硬安全红线**：若识别出的工具名为 `shell_exec`（即使未来用户手动开了 `allow_shell_exec`），**永不自动点击**，直接终止审批器并交由人工确认。
3. **按钮精确区分守卫**：在**同一个容器内**枚举可见且非 disabled 的 `button, [role="button"]`，规范化文本（`aria-label || textContent`，去首尾空白、折叠空格、转小写）：
   - **必须存在拒绝按钮**（`don't allow` / `do not allow` / `deny` / `cancel` / `不允许` / `拒绝`）——用作“确认这确实是授权卡而非普通按钮”的锚点，**绝不点击**。
   - **正向黑名单过滤**：任何包含 `don't` / `not` / `deny` / `block` / `delete` / `remove` / `sign in` / `cookie` 的按钮一律排除。
   - **首选目标（`autoApproveMode: "always"`，默认）**：精确匹配 `^always allow(\b.*)?$` / `^始终允许$`；若卡片无 Always 选项则降级匹配 `^allow once$` / `^allow$` / `^仅允许一次$`。
   - **保守目标（`autoApproveMode: "once"`）**：仅匹配 `^allow once$` / `^allow$` / `^仅允许一次$`。
4. **点击后校验与预算熔断**：
   - 使用元素 `getBoundingClientRect()` 校验可见尺寸（`w > 0 && h > 0`），通过 CDP `Input.dispatchMouseEvent`（mousePressed + mouseReleased）模拟真实用户点击（比纯 `el.click()` 更贴近 Angular Material 事件链）。
   - 点击后冷却 1500ms；校验原按钮已脱离 DOM 或变为 disabled。
   - **熔断条件**：单次 `delegate` 最多自动点击 `12` 次；同一 `(toolName, cardTextHash)` 连续 2 次点击后卡片仍未消失，立即放弃并记录 `abortedReason: "card_did_not_dismiss"`。

#### 审计日志与 `report` 透出

- **持久化审计日志**：每次点击追加 JSONL 到 `<logDir>/approval-audit.jsonl`：
  ```json
  {"t":"2026-12-22T11:00:05.123Z","mention":"Gemlatch","toolName":"safe_patch","buttonClicked":"Always allow","mode":"always","cardHash":"a1b2c3d4","dismissed":true}
  ```
- **返回给 DSH 的 `report`**：`dispatchDelegate` 返回对象新增（仅当非空时附带，满足 PTC 严格 JSON 校验）：
  ```json
  "autoApprovals": [
    { "t": "...", "mention": "Gemlatch", "toolName": "safe_patch", "buttonClicked": "Always allow" }
  ]
  ```
  并在 `doctor.mjs` 的 `9_no_rogue_approver` 中：继续严查外部 `approve-agent` 进程（发现仍报 `WARN`），同时透明回报插件内置开关状态（`autoApproveCards=false (default)` 或 `autoApproveCards=true (opt-in, audited)`）；同步更新 `README.md` 安全边界说明（默认不点，显式开启时仅在单次 delegate 内、按 App 隔离、全量审计）。

#### 风险与取舍
- **风险**：Gemini 网页 DOM 类名或按钮文案可能随前端发版微调。通过“同容器双按钮（Deny 锚点 + Allow 目标）+ `aria-label`/`textContent` 精确正则 + 点击后消失校验”降低对 CSS class 的脆弱依赖。

---

### 2.3 预热全覆盖（`gemlatch_setup action=warmup`）

#### 工具分组与零破坏触发方案

GemLatch v0.6.5（默认 `allow_shell_exec = false`）共暴露 **10 个工具**，按副作用分为三组，在**单次 `delegate` 会话**内按顺序触发（避免 10 次冷启动和触发 `exitCode=15` 限流）：

| 阶段 | 工具列表 | 触发参数 / 行为 | 副作用与清理机制 |
| --- | --- | --- | --- |
| **Phase 1：只读 6 工具**（验证 `readOnlyHint: true` 零弹窗） | `get_pending_task`<br>`workspace_snapshot`<br>`code_outline`<br>`code_search`<br>`batch_read`<br>`git_diff` | `get_pending_task` 由 delegate 协议自动首调；<br>`workspace_snapshot(depth=1, max_entries=10)`；<br>`code_outline(max_files=1)`；<br>`code_search(pattern="__gemlatch_warmup_noop__", max_hits=1)`；<br>`batch_read` 读取 Phase 2 创建的临时文件第 1 行（或预热前插件写入的 `.gemlatch-warmup.tmp`）；<br>`git_diff(paths=[".gemlatch-warmup.tmp"])` | 纯只读，零修改 |
| **Phase 2：写入 + 回滚自清理对** | `safe_patch`<br>`rollback_last` | 1. `safe_patch`：`create=true` 新建工作区根目录临时文件 `.gemlatch-warmup-<ts>.tmp`（写入 `"warmup\n"`）；<br>2. `batch_read` 顺手读该文件第 1 行；<br>3. `rollback_last`：立即传入上一步返回的 `snapshot_id`（或省略以回滚最近快照），由网关自动删除刚创建的临时文件 | **净变更 = 0**：不触碰任何用户已有文件；且 `warmup` 结束在 `finally` 中兜底 `fs.rmSync` 清理残留 `.gemlatch-warmup-*.tmp` |
| **Phase 3：受控命令 + 结单** | `scoped_exec`<br>`report_task_done` | 1. `warmup` 启动前解析 `config.allowlistPath`，筛选 `read_only = true` 的预设（优先 `git_readonly`，其次 `cargo_check`）；让 Gemini 调用 `scoped_exec(preset="git_readonly")`；若用户自定义 allowlist 无任何 `read_only = true` 预设，则跳过并在报告中标明原因，**绝不调用可写预设**；<br>2. 调用 `report_task_done(status="completed", summary="warmup complete")` 正常结单 | 纯只读预设 + 正常结单，零副作用 |

#### 覆盖率验证（借助 `proxy.mjs`）

在 `lib/proxy.mjs` 处理 `POST /mcp/<key>` 时，顺手解析 JSON-RPC `method === "tools/call"` 的 `params.name`（仅记录工具名与时间戳到有界内存环形缓冲，不记录参数内容），在 `/_proxy/stats` 中新增 `recentToolCalls`（或只返回 `toolCallCounts: { [name]: count }`）：
- `warmup` 执行前读取 `toolCallCounts` 快照 `before`，执行后读取 `after`，做差即可 100% 客观确认本次预热实际触发了哪些工具。
- 返回结构：`{ ok, covered: [...], missing: [...], skipped: [...], autoApprovals: [...], exitCode, nextAction }`。
- 若 `autoApproveCards === false` 且在途中触发 `exitCode=4`：提示用户在浏览器点击 `Always allow` 后，再次调用 `gemlatch_setup action=warmup`（支持参数 `continue: true`，内部以 `mode="continue", force=true` 续跑直至 10/10 覆盖）。

#### 风险与取舍
- **风险**：Gemini 模型偶尔可能漏调 1–2 个只读工具。借助 `proxy` 的 `toolCallCounts` 差值检测，缺失工具会明确列在 `missing` 中，用户/助手可按需补跑，而非盲目报成功。

---

### 2.4 传输自动回落（QUIC → HTTP/2）

#### 为什么不能只做启动前 UDP 探测？
在 Clash Verge (mihomo) TUN fake-ip 模式下，`region1.v2.argotunnel.com` 被解析为 `198.18.0.51/52`，本地发送 UDP 包到 TUN 网卡总会立刻返回成功，无法靠 `dgram` 发包判断远端节点是否放行 UDP 7844；真正可靠且与代理环境解耦的信号是 **`cloudflared` 自身的握手日志**。

#### 状态机位置与两级检测机制

将传输回落放在 **`lib/supervisor.mjs:startTunnel()`**（而非 `bootstrap.mjs:provisionCloudflare()`），因为网络环境可能随时切换（如今天开了 Clash TUN，明天没开）：

1. **配置与状态缓存**：
   - 新增配置 `tunnelProtocol`：`auto`（默认） / `http2` / `quic`。
   - 缓存文件 `<runtimeDir>/tunnel-transport.json`：`{ protocol: "http2", reason: "quic-handshake-failed", detectedAt, configPath }`（TTL 24 小时，或在用户切为 `quic` 时清除）。
2. **启动前自愈（解决“用户手删 `protocol: http2`”）**：
   - 决定目标协议 `desired`：若 `config.tunnelProtocol !== "auto"` 则取配置值；否则若缓存有效且为 `"http2"`，取 `"http2"`；否则为 `""`（让 cloudflared 按默认先试）。
   - 若 `desired` 非空且 `cloudflared.yml` 包含 `MANAGED_CONFIG_MARKER` 但缺少对应 `protocol: <desired>` 行，调用幂等函数 `ensureCloudflaredProtocol(config.cloudflaredConfig, desired)` 写回文件。
3. **启动后日志判定与自动回落（`auto` 模式下核心流程）**：
   - 启动 `cloudflared` 前记录 `logs/gemlatch-suite.log` 当前字节偏移 `logOffset`。
   - 拉起 `cloudflared` 后，不再只 `sleep(1200)`，而是轮询增量日志（每 500ms，最长 10s）：
     - 看到 `Registered tunnel connection` → 判定连通，直接返回 `"started"`。
     - 看到 QUIC 失败特征（`Failed to dial a quic connection` / `failed to accept QUIC stream` / `timeout: no recent network activity` / `quic: `）且超过 4s 无任何 `Registered tunnel connection`，**且当前未强制 `http2`**：
       1. 立即 `this._killPid(this.tunnel.pid)` 终止卡死的 QUIC 进程；
       2. 若文件受管，调用 `ensureCloudflaredProtocol(config.cloudflaredConfig, "http2")` 写入 `protocol: http2`（若文件不受管则通过命令行追加 `--protocol http2`）；
       3. 写入 `<runtimeDir>/tunnel-transport.json`；
       4. 重新拉起 `cloudflared`，等待最多 10s 确认 `Registered tunnel connection`，记录日志 `tunnel-protocol-fallback`（`quic -> http2`）。
4. **避免触发 `cloudflaredConfigMatches()` 无限重写**：
   - `buildCloudflaredConfig(config, tunnelId, opts = {})`：仅当 `opts.protocol`（或显式 `config.tunnelProtocol !== "auto"`）为 `http2`/`quic` 时，在 `no-autoupdate: true` 之后输出一行 `protocol: <proto>`。
   - `cloudflaredConfigMatches(config)`：
     - 当 `config.tunnelProtocol === "auto"` 时，**忽略** `protocol:` 行的有无与取值（只校验 marker / hostname / service / tunnelName / tunnelId）。因此 `supervisor` 动态写入 `protocol: http2` 或用户手动删掉该行，都**不会**导致 `inspectSetup` 误判 `cloudflare_provision` 而触发无限重写！
     - 当 `config.tunnelProtocol === "http2"` 或 `"quic"` 时，校验 `^\s*protocol:\s*(\S+)\s*$` 必须等于 `config.tunnelProtocol`，保证配置表单切换协议后能触发一次收敛。

#### 风险与取舍
- **取舍**：`startTunnel()` 冷启动观察窗口从 1.2s 增加到最长 10s（连通瞬间即提前返回，正常网络约 1.5–2.5s），换来彻底消灭假“started”实则 530 的幽灵故障。

---

### 2.5 Key 一致性检测与 `adopt_key`

#### 隐私边界修复（先修 v1.0.9 隐性泄露）

当前 `lib/proxy.mjs:232` 的 `redactPath(pathname)` 只替换 `expectedKey`；当 Gemini 发来旧 key 导致 404 时，**v1.0.9 会把完整的 43 位旧 key 明文写入 `logs/proxy.log`**。1.0.10 必须修正：

1. **`proxy.log` 严格脱敏**：凡匹配 `/^\/mcp\/([^/]+)\/?$/` 且未通过校验的 404，日志**绝不写明文 key**，改为记录：
   ```json
   {"t":"...","dir":"deny","status":404,"method":"POST","path":"/mcp/[MISMATCH_KEY]","keyPrefix":"AbCdEf","keyLen":43,"keySha256":"9f86d081884c","remote":true}
   ```
2. **候选 Key 的安全暂存**：
   - `proxy.mjs` 在内存中维护有界候选表（最多 5 条，TTL 30 分钟），仅记录满足以下条件的 404 key：`key` 符合 43 位 `base64url`（`/^[A-Za-z0-9_-]{43}$/`，天然过滤掉 `doctor` 的 17 位 `invalid_key_probe`）且 `remote === true`（带 `cf-ray`/`cf-connecting-ip` 或非 loopback）。
   - 同时以 `0o600` 权限原子镜像写入 `<runtimeDir>/mismatch-candidates.json`（与 `secret.key` 同级权限，绝不进 `logs/`），供 `doctor` 和 `adopt_key` 在 proxy 重启或外部代理场景下仍可读取；`adopt_key` 成功后立即清空该文件。
   - **LLM 隔离原则**：`doctor` 与 `gemlatch_setup` 的返回 JSON **只输出 `keyPrefix`（前 6 位）、`keySha256`（前 12 位）、`count`、`lastSeen`**，**绝不把完整 43 位候选 key 暴露给模型上下文或对话记录**。

#### `doctor` 新增第 11 项检查：`11_key_consistency`

读取 `proxy` 内存候选（通过本机直连 `/_proxy/stats` 返回脱敏后的 `recentMismatchKeys` 数组）及 `<logDir>/proxy.log` 尾部最近 200 行内的 `[MISMATCH_KEY]` 记录：
- 无远端 43 位不匹配 404 → `PASS`（`"No recent mismatched MCP key 404s"`）。
- 检测到近期（如 30 分钟内）远端 43 位 key 404 → `FAIL`（或 `WARN`，建议 `FAIL` 以便显眼暴露根因）：
  - `detail`: `"检测到来自公网的 MCP 404 请求，Gemini Dev Mode App 可能仍在使用旧 key（前缀 AbCdEf…，长度 43，最近 12 次，最后出现于 …），与本机 secret.key 不一致。"`
  - `hint`: 明确给出两条修法：
    1. **快速接管（推荐，免开浏览器）**：确认该前缀是你旧机器的 App 后，运行 `gemlatch_setup action=adopt_key`（传入 `keyPrefix="AbCdEf"`），把本机 `secret.key` 切换为该 key 并自动重启栈；
    2. **反向轮换（更安全）**：若想废弃旧 key（或怀疑该请求非本人），请勿 adopt；保留当前新 key（或执行 `rotate_key` / 删 `secret.key` 后重跑 `auto`），手动到 `https://gemini.google.com/devmode` 把 MCP App URL 更新为 `gemlatch_setup action=guide` 返回的新 endpoint。

#### `gemlatch_setup action=adopt_key` 流程与审计

1. **输入参数**：可选 `keyPrefix`（6 位前缀，用于多候选消歧与防盲目接管，**要求必填或首次不带时返回候选列表预览而非直接覆盖**，防止公网扫描器随手打一个 43 位 404 就被盲采）。
2. **校验**：从 `<runtimeDir>/mismatch-candidates.json`（或 `supervisor.proxy` 内存）按 `keyPrefix` 精确查找未过期的远端 43 位候选；找不到则返回明确错误。
3. **备份与原子切换**：
   - 将旧 `secret.key` 备份到 `<runtimeDir>/secret.key.bak.<timestamp>`（`mode: 0o600`）。
   - 原子写入新 `secret.key`（临时文件 + `renameSync`，`mode: 0o600`）。
   - 清空候选表与 `mismatch-candidates.json`。
4. **审计与重启**：
   - 在 `logs/gemlatch-suite.log` 写入审计记录 `{ message: "key-adopted", oldKeySha256, newKeyPrefix, newKeySha256, backupPath }`（无明文 key）。
   - 调用 `supervisor.stop()` + `supervisor.start("adopt-key")`（让网关与代理重新加载 `secret.key`）。
   - 返回结果附带反向 `rotate_key` 操作提示（“若需撤销，可从备份恢复或删除 `secret.key` 后重跑 `gemlatch_setup action=auto` 并在 Dev Mode 更新 URL”）。

---

### 2.6 下载可观测 + 镜像（`downloadMirrorBase`）

#### 镜像 URL 替换与安全不变量

新增配置 `downloadMirrorBase`（`string`，默认 `""`）：
- **替换规则（`resolveDownloadUrl(originalUrl, mirrorBase)`）**：
  - `mirrorBase` 为空 → 直接返回 `originalUrl`。
  - 校验 `mirrorBase` 为合法 `http(s)://` URL（非合法则忽略并告警）。
  - 若 `mirrorBase` 包含 `{url}` 占位符 → 直接替换 `{url}` 为 `originalUrl`。
  - 否则将 `originalUrl` 开头的 `https://github.com` 替换为去除末尾 `/` 的 `mirrorBase`（同时兼容两类主流镜像：路径镜像如 `https://registry.npmmirror.com/-/binary/github` → `.../cloudflare/cloudflared/releases/download/...`，以及反代前缀如 `https://ghproxy.net/https://github.com` → `https://ghproxy.net/https://github.com/...`）。
- **SHA-256 铁律**：
  - 无论走镜像还是官方源，**必须**严格比对代码中硬编码的 `PINNED.gemlatchZipSha256` 与 `PINNED.cloudflaredSha256`。
  - 使用镜像下载 `gemlatch.exe` 时，`SHA256SUMS.txt` 降级为可选辅助校验（避免部分二进制镜像未同步 `SHA256SUMS.txt` 导致误失败），以硬编码 `PINNED.gemlatchZipSha256` 为唯一权威锚点。
  - 若镜像返回非 2xx、超时或 SHA-256 不匹配，**自动删除损坏的 `.part` 并回退到 `originalUrl`（GitHub 官方源）重试**。

#### 流式进度、原子落盘与续传/重试实现（`lib/bootstrap.mjs`）

1. **进度状态表**：模块级 `downloadStates = new Map()`（按 `"gemlatch.exe"` / `"cloudflared.exe"` 索引），导出 `getDownloadStatus()`。每项包含：
   `{ asset, state, viaMirror, bytesDownloaded, totalBytes, percent, bytesPerSec, etaSec, attempt, maxAttempts, resumedFromBytes, startedAt, updatedAt, error }`。
   - `bytesPerSec` 采用 EWMA 平滑（每 500ms 采样一次窗口字节增量，`alpha = 0.3`），`etaSec = totalBytes && bytesPerSec > 0 ? Math.ceil((totalBytes - bytesDownloaded) / bytesPerSec) : null`。
   - `index.js:firstRunReport()`（即 `gemlatch_setup action=status`）在返回值中新增 `downloads: getDownloadStatus()`。
2. **断点续传 + 空闲超时 + 重试**：
   - 临时文件固定落盘在 `<gemlatchDir>/.downloads/<asset>.part`（由既有 `localAssetRuns` 并发锁保证单写入者）。
   - 最多尝试 3 次（退避 2s / 5s）：
     - 若 `.part` 已存在且大小 `existing > 0`，请求头附加 `Range: bytes=${existing}-`。
     - `206 Partial Content` → 以 `{ flags: "a" }` 追加写入，`totalBytes = existing + contentLength`。
     - `200 OK` → 服务端不支持续传，以 `{ flags: "w" }` 从 0 重写。
     - `416 Range Not Satisfiable` → 删除 `.part` 后从 0 重试。
   - 遍历 `res.body`（`for await (const chunk of res.body)`）写入 `fs.WriteStream`（正确处理 `write()` 返回 `false` 的 `drain` 背压），同时维护 **30 秒空闲看门狗**（30s 无新 chunk 即 `abort()` 触发下一次续传重试，避免单次请求死等 300s 总超时）。
3. **流式校验与原子落盘**：
   - 下载完成后将 `state` 置为 `"verifying"`，改用 `fs.createReadStream(partPath)` 流式计算 SHA-256（取代当前 `fs.readFileSync` 整文件读入内存）。
   - 校验失败 → 立即 `rmSync(partPath)` 并抛错（触发官方源回退或报错）。
   - 校验通过 → `fs.renameSync(partPath, dest)`（同盘原子落盘；跨盘 `EXDEV` 时 fallback 到同目录临时文件 `copyFileSync` + `renameSync`）。`gemlatch.exe` 解压阶段置 `state = "extracting"`，完成后 `renameSync` 到目标路径。

---

## 3. 配置项新增清单

全部字段为 `.volatile()`，保持与 v1.0.9 一致的热更新与 `client.js` 表单保存机制：

| 字段名 | 类型 | 默认值 | 说明 | 面板分组 |
| --- | --- | --- | --- | --- |
| `browserMode` | `enum("background", "headless", "visible")` | `"background"` | 浏览器拉起模式：`background`（默认，有头最小化+防节流+可原地召回）/ `headless`（`--headless=new`）/ `visible`（前台窗口） | 主设置 |
| `autoApproveCards` | `boolean` | `false` | 可选开关：开启后仅在 `gemlatch_delegate` 执行期间，自动点击当前 App 的 Allow/Always allow 卡片并写审计日志（永不点 `shell_exec`） | 高级设置 |
| `autoApproveMode` | `enum("always", "once")` | `"always"` | 当 `autoApproveCards=true` 时的点击偏好：优先 `Always allow`（降级 `Allow once`）或仅点 `Allow once` | 高级设置 |
| `tunnelProtocol` | `enum("auto", "http2", "quic")` | `"auto"` | `cloudflared` 传输协议：`auto` 在检测到 QUIC 失败时自动回落写入 `protocol: http2` | 高级设置 |
| `downloadMirrorBase` | `string` | `""` | 二进制下载镜像前缀（如 `https://ghproxy.net/https://github.com` 或自定义二进制镜像基址）；留空直连 GitHub，始终校验固定 SHA-256 | 高级设置 |

---

## 4. 分文件改动清单

| 文件 | 涉及函数 / 新增符号 | 改动要点 |
| --- | --- | --- |
| **`lib/cdp.mjs`（新增，~120 行）** | `getCdpVersion`, `listCdpTargets`, `ensureGeminiTab`, `connectCdpSession`, `setWindowState`, `bringTargetToFront`, `closeBrowserGracefully` | 零依赖轻量 CDP 客户端：基于 `node:http` + `undici` `WebSocket` 封装 `/json/version`、`/json/list`、`Browser.setWindowBounds`、`Page.bringToFront`、`Browser.close` 与 `Runtime.evaluate` |
| **`lib/card-approver.mjs`（新增，~180 行）** | `startCardApprover`, `scanAndApproveOnce`, `appendApprovalAudit` | 绑定 `AbortSignal` 的单次 delegate 授权卡处理器：四重守卫扫描、CDP 模拟点击、点击后消失校验、次数/重复熔断、`shell_exec` 硬排除、写 `logs/approval-audit.jsonl` |
| **`lib/config.mjs`** | `normalizeConfig` | 解析并归一化 5 个新增字段（`browserMode`、`autoApproveCards`、`autoApproveMode`、`tunnelProtocol`、`downloadMirrorBase`），非法枚举回退默认值 |
| **`lib/bootstrap.mjs`** | `resolveDownloadUrl`, `getDownloadStatus`, `downloadFile`, `downloadGemlatchExe`, `buildCloudflaredConfig`, `ensureCloudflaredProtocol`, `cloudflaredConfigMatches`, `readAllowlistReadOnlyPresets`, `buildWarmupPrompt` | 1) 流式下载+进度/ETA+`Range` 续传+30s 空闲超时+镜像替换+官方源回退+流式 SHA-256；<br>2) `buildCloudflaredConfig` 支持写入 `protocol:`；新增 `ensureCloudflaredProtocol` 幂等补写；`cloudflaredConfigMatches` 在 `auto` 下忽略 `protocol:`；<br>3) 解析 `allowlist.toml` 只读预设并生成 10 工具全覆盖预热 prompt |
| **`lib/supervisor.mjs`** | `startTunnel`, `ensureBrowserCdp`, `bringBrowserToFront`, `relaunchBrowserVisible`, `waitGeminiReady`, `adoptSecretKey`, `status` | 1) `startTunnel` 实现日志偏移监听 10s + QUIC 失败自动写 `protocol: http2` 重启 + `tunnel-transport.json` 缓存自愈；<br>2) `ensureBrowserCdp(opts)` 支持 `background`/`headless`/`visible` 与 `forceVisible`（Headless 下先 `Browser.close` 再有头启动）；`waitGeminiReady` 补开缺失标签页；<br>3) `adoptSecretKey` 原子备份+替换 `secret.key`+审计+重启 |
| **`lib/proxy.mjs`** | `startProxy`, `recordMismatchCandidate`, `clearMismatchCandidates` | 1) 404 日志脱敏为 `/mcp/[MISMATCH_KEY]` + `keyPrefix`/`keySha256`/`keyLen`/`remote`；<br>2) 内存+`0o600` 缓冲远端 43 位候选 key，在 `/_proxy/stats` 仅暴露脱敏元数据；<br>3) 解析 `POST` JSON-RPC `tools/call` 累计 `toolCallCounts` 供 `warmup` 验证覆盖率 |
| **`lib/dispatcher.mjs`** | `dispatchDelegate`, `EXIT_CODE_POLICY` | 1) `autoApproveCards=true` 时在 `try/finally` 内挂载 `startCardApprover`，并在 `exitCode=4` 时支持有界恢复（最多 3 次）与登录/CAPTCHA 即刻放弃；<br>2) `exitCode=4` 且 `browserMode="background"` 时自动 `bringBrowserToFront()`；<br>3) 返回值附带 `autoApprovals` 审计摘要 |
| **`lib/doctor.mjs`** | `runDoctor` | 1) 第 9 项 `9_no_rogue_approver` 继续拦截外部 `approve-agent`，同时汇报 `autoApproveCards` 开关态；<br>2) 新增第 11 项 `11_key_consistency`，检测近期远端 43 位 404 key 并给出 `adopt_key` 与 `rotate_key` 两条修法 |
| **`index.js`** | `Config`, `FIELDS`, `firstRunReport`, `doOpenBrowser`, `doWarmup`, `doAdoptKey`, `buildTools` | 1) 注册 5 个新字段到 `Config` 与 `FIELDS`；<br>2) `gemlatch_setup` 新增 `action="warmup"`（含 `continue` 选项）与 `action="adopt_key"`（含 `keyPrefix` 参数）；<br>3) `firstRunReport` 透出 `downloads` 进度与 ETA；`doOpenBrowser` 强制 `forceVisible: true` |
| **`client.js`** | `MAIN_FIELDS`, `ADVANCED_FIELDS` | 在设置面板补齐 5 个新字段（零构建 `React.createElement`），为 `autoApproveCards` 标注清晰的默认关闭与审计提示 |
| **`README.md`** | 设置项表、工具表、安全边界、常见问题 | 更新 11 项 doctor 说明、`warmup`/`adopt_key` 用法、默认 `background` 浏览器与可选 `autoApproveCards` 安全边界说明 |

---

## 5. 测试与验收方式

沿用现有 `node --test test/unit.test.mjs`（零新测试框架依赖）+ 真机端到端验收：

### 单元测试（`test/unit.test.mjs` 新增用例）
1. **配置归一化**：验证 5 个新字段的默认值、合法枚举、非法值回退及 `downloadMirrorBase` URL 清洗。
2. **传输协议与防重写**：
   - `cloudflaredConfigMatches` 在 `tunnelProtocol="auto"` 下，无论文件有无 `protocol: http2` 均返回 `true`；在 `tunnelProtocol="http2"` 下删掉该行返回 `false`。
   - `ensureCloudflaredProtocol` 幂等插入/替换 `protocol: http2`，且拒绝修改无 `MANAGED_CONFIG_MARKER` 的文件。
   - 模拟日志写入 `Failed to dial a quic connection`，验证状态机触发回落并写入 `tunnel-transport.json`。
3. **Key 脱敏与 Adopt**：
   - 向本地测试 `startProxy` 发 43 位错误 key（带 `cf-ray` 头）与 17 位 `invalid_key_probe`，断言 `proxy.log` **不含明文 43 位 key**，仅含 `[MISMATCH_KEY]` 与 6 位前缀；断言 `/_proxy/stats` 只收集 43 位远端候选且不含明文。
   - 验证 `doctor` 第 11 项准确报出前缀与两条修法；验证 `adoptSecretKey` 备份旧 key、原子写入新 key、清空候选并写审计日志。
4. **下载可观测与镜像**：
   - 本地 `http.createServer` 模拟支持 `Range` 的 206 分段服务、中途断流、镜像 500 回退官方源、错误 SHA-256 拒收并删 `.part`；验证 `getDownloadStatus()` 期间输出 `percent`/`bytesPerSec`/`etaSec`，完成后原子落盘。
5. **授权卡识别器（纯函数单测）**：
   - 构造包含 `Don't allow` / `Always allow` / `Allow once` 的模拟候选列表，验证正确区分按钮、拒绝匹配不带 `mention` 的卡片、硬拒绝 `shell_exec`、以及重复未消失熔断。
6. **Warmup 覆盖率计算**：
   - 验证 `proxy.mjs` 对 `tools/call` 请求的 `toolCallCounts` 统计，以及 `allowlist.toml` 只读预设提取（含无只读预设时跳过 `scoped_exec`）。

### 真机现场验收（Windows 11 + Edge + Clash Verge TUN）
1. **协议自愈**：删除 `cloudflared.yml` 中的 `protocol: http2` → 重启栈 → 12s 内自动检测 QUIC 失败、补写 `protocol: http2`、公网 `doctor includePublic=true` 返回 `PASS`（非 530）；再次调 `gemlatch_setup status` 确认 `stage === "ready"`（未触发重新 provision）。
2. **后台浏览器**：`browserMode="background"` 下调 `gemlatch_delegate` 跑通一次任务，确认不弹出前台窗、不抢焦点；手动切到 `browserMode="headless"` 验证同样跑通，且 `open_browser` 能无损切回有头窗口。
3. **Key Adopt**：临时修改 `secret.key` → 在 Gemini 触发一次工具调用 → 跑 `gemlatch_doctor` 确认第 11 项报出旧 key 前缀且 `proxy.log` 无明文 → 调 `gemlatch_setup action=adopt_key` 带该前缀 → 栈自动重启且下一次 `delegate` 恢复 200。
4. **Warmup + 可选自动授权**：分别在 `autoApproveCards=false`（人工点最少次数）与 `autoApproveCards=true` 下执行 `gemlatch_setup action=warmup`，确认 10/10 工具覆盖、工作区无 `.gemlatch-warmup-*.tmp` 残留、`logs/approval-audit.jsonl` 与返回 `report.autoApprovals` 记录完整。
5. **下载进度与镜像**：清空 `.downloads` 与目标 exe，配置镜像触发 `ensureLocalAssets`，并发轮询 `gemlatch_setup status` 确认实时返回 `percent` 与 `etaSec`，最终 SHA-256 校验通过。

---

## 6. 明确不做什么（Non-Goals）

- **不引入 Playwright / Puppeteer / 外部打包器 / 新 npm 依赖**：CDP 控制仅用内置 `node:http` + 已有 `undici` 的 `WebSocket` 实现，保持零构建与最小体积。
- **不自动绕过 Google 登录、2FA、人机验证（CAPTCHA）或 Cloudflare 网页授权**：这些属于账号安全边界，一律交由用户操作。
- **不自动批准 `shell_exec`**：即便 `autoApproveCards=true` 且用户手动开启了 `allow_shell_exec`，`shell_exec` 卡片仍强制人工确认。
- **不通过浏览器自动化去修改 Gemini Developer Mode 里的 App URL**：Dev Mode 页面结构复杂且涉及账号敏感配置，换机场景优先用 `adopt_key` 解决，反向轮换交由用户按 `guide` 手动更新。
- **不修改 `gemlatch.exe` 或 `cloudflared.exe` 二进制源码**：所有能力均在插件层（代理、监管器、CDP 协作、配置管理）闭环实现。
- **不放宽 SHA-256 校验或信任未固定哈希的第三方镜像**：镜像只负责加速传输，信任根永远是代码里写死的 `PINNED.*Sha256`。
- **不常驻独立后台授权进程**：彻底杜绝类似 `approve-agent.mjs` 的失控后台点击行为。
