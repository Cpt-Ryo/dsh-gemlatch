# dsh-gemlatch 1.1.3 设计方案：无头浏览器标签页有界治理（Tab Hygiene）

- **版本目标**：`1.1.2` → `1.1.3`
- **适用仓库**：`D:\Work\test\gemlatch\gemlatch-dev`（`Cpt-Ryo/dsh-gemlatch`）
- **约束红线**：零新增依赖；不改动现有设置默认值、工具入参、安全边界与全部 173 条既有单测；仅操作本插件专用浏览器的 `127.0.0.1:<cdpPort>`，永不触碰用户日常浏览器；不读取/输出密钥、完整 endpoint、聊天 URL 或标题到状态文件与日志。

---

## 1. 问题与根因

### 1.1 实机现象
长程任务中多次调用 `gemlatch_delegate` 后，专用无头 Edge（`--user-data-dir <browserProfileDir>`，CDP `9222`）持续累积 `https://gemini.google.com/app/<id>` 页面，内存不断膨胀直至浏览器进程 OOM 退出（`9222` 停止监听；用户日常 Edge 不受影响）。重启后仅剩 1 个页面，证实积压来自运行期新增而非会话持久化恢复。

### 1.2 代码核实根因
1. **缺少单标签关闭原语**：`lib/cdp.mjs` 仅有 `openCdpTarget`（`/json/new`）、`ensureGeminiTab` 与 `closeBrowserGracefully`（`Browser.close`），无单标签关闭 API。
2. **所有打开路径只增不减**：
   - `mode="new"`（默认）：`lib/dispatcher.mjs` 直接传 `--new-chat` 给上游 `gemlatch.exe` v0.8.0，后者每次新开聊天标签且无“用完关闭”选项。
   - `mode="continue"` / `conversation=<url>`：`lib/conversations.mjs` 的 `ensureConversationTab()` 未命中已开标签时调用 `openCdpTarget()` 新开，从不回收旧标签。
   - `async: true`：`index.js` 的 `runDelegateJobSpec()` 在独立 Node 子进程里执行 `dispatchDelegate()`，结束后同样不回收标签。
3. **无头模式无人手动关标签**：`supervisor.mjs` 只在 CDP 不可达时拉起浏览器，`_ensureGeminiTab()` 只负责补开不负责清理。

---

## 2. 推荐方案与核心取舍

### 2.1 回收粒度对比与选择

| 方案 | 机制 | 优点 | 失效场景 / 缺陷 |
| --- | --- | --- | --- |
| A. 用完即关本次新开标签 | `mode=new` 结束后关闭本次新增 tab | 理论标签数恒为 1–2 | ① 紧接着 `mode=continue` 每次都要冷重载 Gemini SPA（+3~8s）；② 无法清理历史遗留与 `exit 3/4/5/7` 残留标签。 |
| B. 仅同 canonical 会话去重 | 同一 `/app/<id>` 只留 1 个 | 消除重复副本 | 无法解决多次 `mode=new` 产生几十个**不同** `<id>` 的主因。 |
| **C. 同会话去重 + 有界上限 + 派单后清扫（推荐）** | ① 同 canonical URL 去重；② 剩余会话标签超过 `maxKeep`（`headless`/`background` 默认 `2`，`visible` 默认 `4`）时，关闭超出上限的闲置受检标签；③ 每次清扫最多关 `maxClosePerSweep = 5` 个 | ① 内存硬封顶（百次 `mode=new` 始终 ≤ 2–3 个标签）；② `savedSession` 保持热态，连续 `--continue` 零冷重载；③ 自动消化旧版本/异常退出遗留标签；④ 零配置膨胀、零持久标签表。 | 若用户按**标题**指定很早之前的会话（`conversation="<title>"`），该标签被清扫后无法按标题匹配，需改传完整 `/app/<id>` URL（与浏览器重启后的既有行为一致）。 |

### 2.2 六个关键问题的设计决策

1. **标签归属与识别（零持久标签表）**：
   - **浏览器级隔离**：只连接 `127.0.0.1:<config.cdpPort>`。
   - **域名与路径收口**：只把 `type === "page"` 且匹配 `normalizeGeminiConversationUrl(t.url)`（即 `https://gemini.google.com/app/<id>` 或 `/u/<n>/app/<id>`）或重复的裸 `https://gemini.google.com/app` 纳入候选。`devmode`、`settings`、`accounts.google.com`、非 Gemini 页面、扩展/iframe/service_worker 永不触碰。
   - **运行期归属**：复用 `dispatcher.mjs` 既有的 `baselineTabs` 快照与派单后 `/json/list` 差集即可判定本次新开标签；**不需要**维护持久的“标签归属表”（无膨胀与垃圾回收问题）。仅在 `visible` 模式下额外把 `document.hasFocus()` 视为“用户正在查看”予以保护。
2. **关闭时机**：
   - **主时机（Post-dispatch）**：`dispatchDelegate()` 结束且 `await approver.stop()` 之后执行一次有界清扫（不增加派单前延迟、已拿到最新的 `delegate-session.json`、与审批扫描零竞争）。
   - **紧急前置时机（Pre-dispatch high-water）**：复用派单前构建 `baselineTabs` 时已拉取的 `targets`（**零额外 HTTP 请求**），仅当 Gemini 会话标签数 `>= 10` 时先清扫最多 `5` 个闲置旧标签，再启动 `startApprover()` 与 `gemlatch.exe`，防止从旧版升级时首单即 OOM。
3. **与 `delegate-session.json` / 续聊 / legacy gate 的配合**：
   - 清扫严格发生在所有重试（包括 `exit 13` legacy gate fallback 与 `exit 4` 自动恢复）**之后**。
   - 清扫前实时重读 `readSavedDelegateSession({ cwd, workspace })`，把最新 `savedSession.chat_url` 加入强保护集合，**永不修改 `delegate-session.json`**。
   - 即便更早的会话标签被回收，后续显式传 `conversation="https://gemini.google.com/app/<old_id>"` 时，`ensureConversationTab()` 会经 `openCdpTarget()` 自动重新打开并由上游 `--tab-url` 自动刷新 `target_id`。
4. **不新增用户设置项**：所有阈值作为模块导出常量（`DEFAULT_MAX_GEMINI_TABS_HEADLESS = 2`、`DEFAULT_MAX_GEMINI_TABS_HEADED = 4`、`EMERGENCY_PRE_SWEEP_THRESHOLD = 10`、`MAX_CLOSE_PER_SWEEP = 5`、`TAB_PROBE_TIMEOUT_MS = 1500`），保持 `SETTINGS_FIELDS` 与 `DEFAULT_CONFIG_VALUES` 完全不变。

---

## 3. 关闭前的安全检查（最小可判定集合）

所有检查严格 **fail-closed**：任一项不满足或探针异常/超时，立即跳过该标签，绝不强关。

### 3.1 零 CDP 成本的纯规则预过滤（`planTabSweep`）
1. **永远保留至少 1 个 Gemini 页面**（防止 Windows 无头/有头浏览器关掉最后标签后整进程退出，或下次派单冷启动重建）。
2. **保护当前与已保存会话**：
   - `savedSession.chat_url`（canonical URL）对应的标签（保留 1 个，若存在多个同 URL 副本则仅清理多余副本）。
   - 本次派单目标标签 `currentTargetId` / `currentCanonicalUrl`（尤其在 `exitCode` 属于 `{3, 4, 5, 7, 15}` 等可续聊/需人工介入/超时状态时强制保护，同时把 `newTabIds` 在非 `0` 退出码下全部加入保护）。
3. **路径白名单**：仅处理 `type === "page"` 的 `/app/<id>` 会话标签与多余的裸 `/app` 欢迎页；其余任何 URL 一律跳过。
4. **排序与配额**：
   - 第一优先级：同一 canonical URL 的重复标签（优先保留匹配 `currentTargetId` 或列表中靠前的 1 个，其余列为重复候选）；多余的裸 `/app` 标签（已有会话标签时只保留 0–1 个，无会话标签时保留 1 个）。
   - 第二优先级：未受保护的 `/app/<id>` 标签超出 `maxKeep` 时，从数组尾部（通常为更早打开/更久未活跃的标签）取超出部分；单次清扫总候选数上限 `maxClosePerSweep = 5`。

### 3.2 单标签只读 DOM 安全探针（`inspectTabSafety`）
仅对 `planTabSweep` 选出的少数候选标签（≤ 5 个）逐个建立短连接 `connectCdp(target.webSocketDebuggerUrl, { timeoutMs: 1500 })`，执行一次只读 `Runtime.evaluate`（`buildTabSafetyExpression()`，超时 `1500ms`，不点击、不聚焦、不修改 DOM）：

| 检查项 | 判定依据（只读 DOM） | 命中处理 |
| --- | --- | --- |
| `generating` | 存在可见的停止生成按钮（`button[aria-label*="Stop"]` / `aria-label*="停止"` / `mat-icon` 文本为 `stop` 且未禁用） | 跳过（`reason: "generating"`） |
| `hasDraft` | 输入框（`.ql-editor`、`[contenteditable="true"][role="textbox"]`、`textarea`）去空白后文本长度 `> 0` | 跳过（`reason: "draft"`） |
| `hasPendingCard` | 存在可见且未禁用的 Allow/Always allow（含中文“允许/始终允许”）与 Don't allow/Deny（含“不允许/拒绝”）按钮对 | 跳过（`reason: "pending_card"`） |
| `isGuardPage` | `location.href` 不在 `gemini.google.com/app` 下，或出现 `accounts.google.com` / CAPTCHA iframe | 跳过（`reason: "guard_page"`） |
| `isFocused`（仅 `browserMode === "visible"`） | `document.visibilityState === "visible" && document.hasFocus()` | 跳过（`reason: "user_focused"`） |
| 探针失败/超时/无 `webSocketDebuggerUrl` | 连接失败、异常或返回非对象 | 跳过（`reason: "probe_failed"`） |

仅当 `safe === true` 时才调用 `closeCdpTarget(port, target.id)`。

---

## 4. 按文件的改动清单

### 4.1 `lib/cdp.mjs`（新增单标签关闭原语）
- **新增纯函数**：
  ```js
  export function buildCloseTargetPath(targetId)
  // 校验非空字符串，返回 "/json/close/" + encodeURIComponent(id)
  ```
- **新增 I/O 函数**：
  ```js
  export async function closeCdpTarget(port, targetId, timeoutMs = 2000)
  // 1. 先请求 GET /json/close/<id>（2xx 即返回 true；404 表示已不存在返回 false）。
  // 2. 若返回 405 或 HTTP 通道失败，回退浏览器 WS 会话执行 Target.closeTarget({ targetId })，
  //    成功返回 Boolean(res && res.success !== false)，任何异常降级返回 false，永不抛错。
  ```

### 4.2 `lib/tab-hygiene.mjs`（新建核心模块，纯逻辑与 I/O 解耦）
集中承载策略、探针、并发守卫与状态文件，避免把 `dispatcher.mjs` 与 `conversations.mjs` 写重：
- **导出常量**：
  - `DEFAULT_MAX_GEMINI_TABS_HEADLESS = 2`
  - `DEFAULT_MAX_GEMINI_TABS_HEADED = 4`
  - `EMERGENCY_PRE_SWEEP_THRESHOLD = 10`
  - `MAX_CLOSE_PER_SWEEP = 5`
  - `TAB_PROBE_TIMEOUT_MS = 1500`
  - `PROTECT_CURRENT_EXIT_CODES = new Set([3, 4, 5, 7, 15])`
- **纯函数（可直接单测）**：
  - `classifyGeminiTab(target)` → `{ kind: "conversation" | "landing" | "other", canonicalUrl: string | null }`
  - `maxTabsForBrowserMode(browserMode)` → `browserMode === "visible" ? 4 : 2`
  - `planTabSweep(targets, options = {})`
    - 入参：`{ maxKeep, maxClose = 5, protectedUrls = [], protectedIds = [] }`
    - 返回：`{ openGeminiTabs, candidates: Array<{ target, reason: "duplicate" | "excess" | "extra_landing" }>, keptCount }`
    - 保证：永远保留 ≥ 1 个 Gemini 页面；同一 `protectedUrl` 若有多个副本，保留 1 个并把多余副本放进 `candidates`。
  - `buildTabSafetyExpression()` → 返回无副作用、带开放 Shadow DOM 遍历（上限 200 节点，复用 `card-approver.mjs` 风格）的只读 JS 表达式字符串。
  - `evaluateTabSafetyResult(raw, { browserMode })` → `{ safe: boolean, reason: string }`（对畸形/空值严格 fail-closed）。
- **并发守卫与状态 I/O**：
  - `hasOtherActiveAsyncJobs(runtimeDir, { currentPid = process.pid, isAlive } = {})`：扫描 `<runtimeDir>/delegate-jobs/*.pid`，若存在无对应 `.result.json` 且 `pid !== currentPid && isAlive(pid)` 的活跃任务则返回 `true`。
  - `readTabHygieneState(runtimeDir)` / `writeTabHygieneState(runtimeDir, state)`：读写 `<runtimeDir>/tab-hygiene.json`（原子临时文件 + rename，`0o600`），只存非敏感计数与时间戳。
  - `inspectTabSafety(target, { browserMode, connect = connectCdp, evalFn = evaluate, timeoutMs = 1500 } = {})`
- **编排入口**：
  ```js
  export async function sweepGeminiTabs(config, opts = {})
  // opts: {
  //   trigger: "post_delegate" | "pre_delegate_emergency",
  //   targets?,            // 可复用外部已拉取的 /json/list，省一次 HTTP
  //   savedUrl?,
  //   protectedIds?,
  //   protectedUrls?,
  //   maxClose?,
  //   // 以下全为单测注入点：
  //   listTargets, closeTarget, probeTab, checkGatewayBusy, checkAsyncBusy, log, now
  // }
  // 返回：{ ran, skippedReason, beforeCount, closed, skipped, skippedReasons, afterCount, checkedAt }
  ```

### 4.3 `lib/dispatcher.mjs`（接入两个轻量调用点）
1. **紧急前置清扫**（`dispatchDelegate` 内，`baselineTabs` 快照处，约 L374–385）：
   - 已有 `const targets = await cdp.listCdpTargets(config.cdpPort);`。
   - 统计其中 Gemini 页面数；仅当 `>= EMERGENCY_PRE_SWEEP_THRESHOLD` 时调用 `await sweepGeminiTabs(config, { trigger: "pre_delegate_emergency", targets, savedUrl, protectedIds: conversationTargetId ? [conversationTargetId] : [], log })`，若关掉了标签则重新拉一次 `listCdpTargets` 构建干净的 `baselineTabs`。
   - 常规场景（`< 10` 个标签）零额外开销。
2. **主清扫（Post-dispatch）**（`dispatchDelegate` 内，`finally { await approver.stop(); }` 之后、构造 `out` 之前，约 L524–532）：
   - 重读 `readSavedDelegateSession({ cwd: process.cwd(), workspace: config.workspace })` 获取最新 `savedUrl`。
   - 计算保护集合：`protectedUrls` 包含 `savedUrl`（以及 `PROTECT_CURRENT_EXIT_CODES.has(res.exitCode)` 时的 `conversationInfo.canonicalUrl`）；`protectedIds` 包含 `PROTECT_CURRENT_EXIT_CODES.has(res.exitCode)` 时的 `conversationTargetId` 与本次新开标签（通过 `afterTargets` 减去 `baselineTabs`）。
   - `try { await sweepGeminiTabs(config, { trigger: "post_delegate", savedUrl, protectedIds, protectedUrls, log: ... }); } catch {}`（清扫异常永不影响 `dispatchDelegate` 返回值）。

### 4.4 `lib/supervisor.mjs`（暴露只读摘要）
- `status()` 中增加只读字段：
  ```js
  tabHygiene: readTabHygieneState(this.config.runtimeDir),
  ```
  （文件不存在时返回 `null`；不包含任何 URL、标题或密钥）。

### 4.5 `lib/health-aggregator.mjs`（健康页 `browser_cdp` 卡片增强）
- `probesFor()` 中在 `cdp` 探测成功时（或并行）调用 `listCdpTargets(cfg.cdpPort, fastTimeoutMs)`（新增可注入 `listTargets` 选项，默认 `listCdpTargets`）。
- `buildBrowserHealth(probe, config, now, tabsInfo = null)`：
  - `metrics` 新增：`openTabs`（全部 page 数）、`openGeminiTabs`（Gemini page 数）、`lastSweepAt`、`lastSweepClosed`、`lastSweepReason`。
  - 摘要展示：`CDP 可连接 · 配置模式 ${config.browserMode} · 端口 ${config.cdpPort}` +（若 `openGeminiTabs != null` 则追加 ` · ${openGeminiTabs} 个 Gemini 标签`）。
  - 异常提示：当 `openGeminiTabs >= 15` 时状态降为 `degraded`，提示“专用浏览器累积了 N 个 Gemini 标签，可能占用较高内存；派单结束后会自动清扫闲置标签，若持续增长请检查是否有长程任务卡住”。

---

## 5. 失败与并发处理

| 场景 | 处理策略 |
| --- | --- |
| **并发 `async: true` 子进程** | `sweepGeminiTabs` 开始前先检查 `hasOtherActiveAsyncJobs(config.runtimeDir)`（排除自身 `process.pid`）；只要存在其他活跃 worker，立即返回 `{ ran: false, skippedReason: "active_async_job" }`，避免误关另一任务的标签。 |
| **网关正在执行任务** | 调 `GET http://127.0.0.1:<gatewayPort>/health`（500ms 超时）；若 `active_task_id` 非空，立即跳过（`skippedReason: "active_gateway_task"`）。网关不可达时视为非忙但仍受 DOM 探针保护。 |
| **与 `card-approver` 竞争** | Post-dispatch 清扫位于 `await approver.stop()` 之后；Pre-dispatch 紧急清扫位于 `startApprover()` 之前，两者时间窗口严格互斥。 |
| **单个标签渲染进程卡死 / WS 超时** | `inspectTabSafety` 有 `1500ms` 硬超时，超时即 fail-closed 跳过并继续检查下一个候选（不影响整个派单返回，也不会无限阻塞）。 |
| **竞态重复关闭同一 `targetId`** | `closeCdpTarget` 对 404/关闭失败返回 `false`，不计入 `closed`，不抛异常。 |
| **所有清扫路径容错** | `dispatcher.mjs` 外层 `try/catch` 吞掉清扫意外错误；清扫失败绝不把成功的 `gemlatch_delegate` 变成失败。 |

---

## 6. 可观测性

1. **状态文件 `<runtimeDir>/tab-hygiene.json`**（覆写式，固定 ~200B，零增长）：
   ```json
   {
     "lastSweepAt": "2026-12-30T03:00:00.000Z",
     "lastSweepTrigger": "post_delegate",
     "openGeminiTabs": 2,
     "lastSweepClosed": 3,
     "lastSweepSkipped": 1,
     "lastSweepReason": "ok"
   }
   ```
2. **`gemlatch_stack action=status`**：直接携带 `tabHygiene` 对象（未清扫过为 `null`），零额外网络请求。
3. **设置页健康卡片 `browser_cdp`**：`metrics` 暴露 `openTabs`、`openGeminiTabs`、`lastSweepClosed`、`lastSweepAt`、`lastSweepReason`；正常时在摘要显示当前 Gemini 标签数，达到 `>= 15` 时自动降级告警。
4. **日志 `gemlatch-suite.log`**：仅在 `closed > 0 || skipped > 0` 时写一条脱敏事件 `tab-hygiene-sweep`（含 `trigger`、`beforeCount`、`closed`、`skipped`、`skippedReasons`、`afterCount`），不写 URL 或标题。

---

## 7. 测试清单

新增独立测试文件 `test/unit.tab-hygiene.test.mjs`（并加入 `package.json` 的 `npm test` 脚本），全部基于纯函数与依赖注入，不依赖真实浏览器：

1. **CDP 关闭原语（`test/unit.cdp.test.mjs` 增补）**：
   - `buildCloseTargetPath` 编码校验与空 ID 抛 `TypeError`。
   - `closeCdpTarget`：mock HTTP `200` 返回 `true`、`404` 返回 `false`、端口不可达降级 `false`。
2. **纯规划逻辑 `planTabSweep`（`test/unit.tab-hygiene.test.mjs`）**：
   - 非 Gemini 标签（`devmode`、`accounts.google.com`、其他域名、`service_worker`）永不入选。
   - 永远保留至少 1 个 Gemini 标签（即使 `maxKeep = 0`）。
   - 同 canonical URL（含 `/u/0/app/<id>` 与 `/app/<id>` 归一化等价）去重，保留 `protectedIds` 指向的那一个。
   - 超出 `maxKeep` 时按上限裁剪，且单次候选不超过 `maxClosePerSweep`。
   - `protectedUrls`（`savedSession.chat_url`）与 `protectedIds` 不会被选入超限关闭。
3. **DOM 探针判定 `evaluateTabSafetyResult`**：
   - `generating: true`、`hasDraft: true`、`hasPendingCard: true`、`isGuardPage: true` 各自返回 `safe: false` 与对应 reason。
   - `isFocused: true` 在 `visible` 模式拦截，在 `headless` 模式放行。
   - `null` / `undefined` / 非对象输入严格 fail-closed（`probe_failed`）。
4. **并发守卫与编排 `sweepGeminiTabs`**：
   - 存在其他活跃 `delegate-jobs/*.pid`（无 `.result.json`）时跳过（`active_async_job`）；仅存在自身 PID 或已完成任务时正常执行。
   - 网关 `/health` 返回非空 `active_task_id` 时跳过（`active_gateway_task`）。
   - 探针抛错/返回不安全时跳过该标签但继续关闭其余安全标签，准确统计 `closed` / `skipped` / `skippedReasons` 并写入 `tab-hygiene.json`。
5. **健康页集成（`test/unit.settings.test.mjs` 增补）**：
   - `buildBrowserHealth` 正确透出 `openGeminiTabs` / `lastSweepClosed`；`openGeminiTabs >= 15` 时降级为 `degraded`。

---

## 8. 版本与文档影响

- **版本号**：`package.json` 与 `lib/settings-service.mjs`（`PLUGIN_VERSION`）从 `1.1.2` 升至 `1.1.3`。
- **测试脚本**：`package.json` 的 `scripts.test` 追加 `test/unit.tab-hygiene.test.mjs`（既有 173 条测试零改动全通过）。
- **文档更新**：
  - `docs/DETAIL.md`：补充 `1.1.3` 无头浏览器标签页自动治理机制、`tab-hygiene.json` 说明与 `browser_cdp` 健康指标说明。
  - `README.md`：无需大改，仅在排障/特性简述中补一句“长程任务自动回收闲置 Gemini 标签，防止专用浏览器内存累积”。
- **设置项与兼容性**：零新增/变更配置字段，旧配置无缝升级；无需人工清理或定期重启浏览器。

---

## 9. 实现备注（真机校准，2026-12-31）

- 设计稿 §4 的探针超时 1500ms 在真机不足：后台 Gemini 标签被 Chromium 冻结，首次 `Runtime.evaluate` 唤醒需数秒，导致 3 次派单全部 `probe_failed` 而未关闭任何标签。实现改为 `TAB_PROBE_TIMEOUT_MS = 4000`，并在 `inspectTabSafety` 中对 `probe_failed` 重试一次（每次有独立超时，超时后迟到的连接会被关闭）；已得到具体不安全结论（generating/hasDraft/hasPendingCard/loading/focused/guard_page）则不重试。
- `/json/close/<id>` 是异步的：关闭请求返回 200 后标签列表可能短暂仍含旧项。`sweepGeminiTabs` 在计算 `afterCount` 时最多等待 1500ms 直到已关闭的 id 从列表消失（每 120ms 复查一次），使摘要与健康指标反映真实结果。
- 其余按设计实现：`lib/cdp.mjs` 新增 `buildCloseTargetPath` / `closeCdpTarget`（HTTP 失败回退浏览器 WS `Target.closeTarget`，永不抛错）；`lib/tab-hygiene.mjs` 承载纯函数与 I/O；`lib/dispatcher.mjs` 在派单前（≥10 个 Gemini 标签）与 `finally` 后接入清扫；`lib/supervisor.mjs` 状态带 `tabHygiene`；`lib/health-aggregator.mjs` 增加 `openTabs/openGeminiTabs/lastSweep*`，≥15 个 Gemini 标签时 `degraded`。
- 真机结果：4 次连续派单标签数 2→2→2→2（每次清扫后 2），部署态 1 次派单 3→2；全部 `skipped=0`。未新增任何配置字段或依赖。

