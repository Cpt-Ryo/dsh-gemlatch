# dsh-gemlatch 优化与竞品融合执行清单（给 DeepSeek 的分步施工指南）

> **生成日期**：2026-12-23  
> **目标仓库**：`gemlatch-dev/`（`Cpt-Ryo/dsh-gemlatch`，当前 `package.json` 版本 `1.0.10`）  
> **目标读者**：DeepSeek（执行者）。请严格按本清单的 **T1 → T9** 顺序逐项施工，不要跳步、不要自作主张重构无关文件。

---

## 0. 执行纪律（动工前必读）

1. **一次只做一个 Task**：按 T1 → T2 → T3 → T4 → T5（第一阶段 P0 必做），再按需做 T6 → T9（第二阶段 P1 增强）。
2. **每做完一个 Task 立刻跑测试**：
   ```bash
   cd gemlatch-dev
   npm test
   ```
   对应脚本为 `node --test test/unit.test.mjs test/unit.cdp.test.mjs`。**只有全部通过才能进入下一个 Task**；绝不允许通过删除或注释旧测试来凑通过。
3. **只改列出的文件**：不要顺手格式化未改动的文件，不要引入新的第三方 npm 依赖（除非任务明确要求）。
4. **不要编造哈希或版本号**：文中给出的官方 URL 与 SHA-256 均已核验，原样抄写即可。

---

## 第一阶段（P0 必做）：修复 5 个实锤 Bug + 升级上游至 v0.8.0

### T1：修复 `lib/bootstrap.mjs` 下载断点续传失效 Bug

- **目标文件**：`gemlatch-dev/lib/bootstrap.mjs`（约第 225–265 行）
- **当前问题**：`downloadAttempt()` 支持用 `.part` 文件做 HTTP Range 断点续传，但在 `downloadFile()` 的 `catch` 里重试前无条件执行了 `fs.rmSync(part, { force: true })`，且 `finally` 在未完成时也把 `.part` 删了。结果网络稍微抖动重试就会从 0 字节重新下载，断点续传完全失效。
- **修改规则**：
  1. 在 `catch (err)` 块中：**只有**遇到校验和不匹配（`checksum mismatch`）或 HTTP 416 / 404 / 403 等不可续传错误，或者切换下载镜像源（`candidate` 变更）时，才删除 `part` 文件；普通网络超时、连接中断重试时**保留** `part` 文件以便下一次 `downloadAttempt` 继续续传。
  2. 在外层 `for (const candidate of candidates)` 切换下一个镜像源之前，如果前一个源失败且已进入下一个源，可以保留或清理（建议：仅当 `checksum mismatch` 时删 `part`；所有 `candidates` 全部失败退出 `finally` 时才可选择保留或按需清理——**注意**：如果想支持“下次重新运行 setup 继续续传”，`finally` 里也不应无条件删除 `part`，仅在 `checksum mismatch` 时删除即可）。
- **参考改法**（替换 `lib/bootstrap.mjs` 第 244–265 行附近逻辑）：
  ```js
        } catch (err) {
          lastErr = err;
          state.error = err && err.message ? err.message : String(err);
          const isChecksumErr = /checksum mismatch/i.test(state.error);
          if (isChecksumErr) {
            try {
              fs.rmSync(part, { force: true });
            } catch {}
          }
          if (attempt < DOWNLOAD_ATTEMPTS) await sleep(DOWNLOAD_BACKOFF_MS[attempt - 1] || 5000);
        }
  ```
  并将 `finally` 中无条件删除 `part` 的逻辑改为仅在校验失败时删除（不要在网络超时失败时删掉已下载的 `.part`）。
- **补充测试**（`test/unit.test.mjs`）：
  - 新增测试用例：模拟第一次下载写入部分 `.part` 后抛出网络超时错误、第二次重试时验证 `.part` 文件仍然存在；模拟 `checksum mismatch` 时验证 `.part` 文件被正确删除。
- **验收标准**：`npm test` 全部通过。

---

### T2：修复 `startCardApprover()` 漏传 `forbiddenTools` 和 `baselineIds`

- **目标文件**：
  1. `gemlatch-dev/lib/card-approver.mjs`（第 786–848 行）
  2. `gemlatch-dev/lib/dispatcher.mjs`（第 121–140 行、第 187 行）
- **当前问题**：
  1. `dispatcher.mjs` 第 131 行传了 `forbiddenTools: FORBIDDEN_AUTO_TOOLS` 给 `startCardApprover()`，但 `card-approver.mjs` 的 `startCardApprover()` 根本没读取 `opts.forbiddenTools`，也没传给 `scanAndApproveOnce()`，导致自定义的禁止自动点击工具列表在实时轮询中无效。
  2. `dispatcher.mjs` 第 178–185 行费劲获取了启动前的旧标签页列表 `baselineTabs`，但第 187 行调用 `startApprover(config)` 时没有把 `baselineTabs` 传进去，`startCardApprover()` 也没有接收和透传 `baselineIds`。结果实时轮询会扫到启动前早就存在的旧标签页，只有 exit 4 后的兜底重试才用了 `baselineTabs`。
- **精确改法**：
  1. 在 `gemlatch-dev/lib/card-approver.mjs` 的 `startCardApprover(options = {})` 中（第 792 行附近）：
     ```js
     const knownTools = Array.isArray(opts.knownTools) ? opts.knownTools.slice() : [];
     const forbiddenTools = Array.isArray(opts.forbiddenTools) ? opts.forbiddenTools.slice() : undefined;
     const baselineIds = Array.isArray(opts.baselineIds) ? opts.baselineIds.slice() : undefined;
     ```
     并在第 841–848 行调用 `scanAndApproveOnce` 时补上这两个字段：
     ```js
       result = await scanAndApproveOnce({
         cdpPort: opts.cdpPort,
         mention,
         mode,
         knownTools,
         ...(forbiddenTools ? { forbiddenTools } : {}),
         ...(baselineIds ? { baselineIds } : {}),
         logDir,
         clickBudget: Math.max(1, maxClicks - clicks.length),
       });
     ```
  2. 在 `gemlatch-dev/lib/dispatcher.mjs` 中：
     - 将第 121 行 `async function startApprover(config)` 改为 `async function startApprover(config, baselineTabs = [])`。
     - 在第 126–135 行传参对象中增加 `baselineIds: Array.isArray(baselineTabs) ? baselineTabs : []`。
     - 将第 187 行 `const handle = await startApprover(config);` 改为 `const handle = await startApprover(config, baselineTabs);`。
- **补充测试**（`test/unit.cdp.test.mjs` 或 `test/unit.test.mjs`）：
  - 验证调用 `startCardApprover({ ..., forbiddenTools: ["custom_danger_tool"], baselineIds: ["tab-old-1"] })` 时，这两个参数确实被透传到了单次扫描逻辑，旧标签页 `tab-old-1` 会被忽略，`custom_danger_tool` 会被拒绝自动点击。
- **验收标准**：`npm test` 全部通过。

---

### T3：修复 `lib/dispatcher.mjs` 登录页拦截错误码字符串不匹配

- **目标文件**：`gemlatch-dev/lib/dispatcher.mjs`（第 236 行、第 245 行）
- **当前问题**：`lib/card-approver.mjs` 的 `checkPageGuard()`（第 369–376 行）在检测到登录页或受限路径时返回的是 `"login_page"`、`"blocked_path"`、`"captcha"`，**从不返回** `"login_required"`。但 `dispatcher.mjs` 第 236 行和第 245 行写的是：
  ```js
  if (reason === "login_required" || reason === "captcha") break;
  ```
  导致遇到登录页（`"login_page"`）或敏感路径（`"blocked_path"`）时不会立刻 `break`，还会继续盲目 resume。
- **精确改法**：
  在 `lib/dispatcher.mjs` 中定义一个统一的辅助函数或集合（例如放在 `blocksOnPermissionPolicy` 附近）：
  ```js
  const HUMAN_STOP_REASONS = new Set([
    "login_page",
    "login_required",
    "blocked_path",
    "captcha",
  ]);
  ```
  然后把第 236 行和第 245 行都改为：
  ```js
  if (HUMAN_STOP_REASONS.has(reason)) break;
  ```
- **补充测试**（`test/unit.test.mjs`）：
  - 断言 `login_page`、`blocked_path`、`captcha`、`login_required` 均会触发立刻中止自动恢复。
- **验收标准**：`npm test` 全部通过。

---

### T4：收紧 `lib/proxy.mjs` 的 `tools/list` 请求识别逻辑

- **目标文件**：`gemlatch-dev/lib/proxy.mjs`（第 409 行）
- **当前问题**：第 409 行写的是：
  ```js
  const isToolsList = body.includes('"tools/list"') || body.includes("tools/list");
  ```
  只要任意 POST 请求正文里碰巧出现 `tools/list` 字符串（比如 Gemini 正在读写 `proxy.mjs` 自身或某篇文档里提到 `tools/list`），就会被误判为 MCP `tools/list` 请求，进而触发不必要的响应体缓冲和 schema 改写。
- **精确改法**：
  在 `lib/proxy.mjs` 新增并导出纯函数 `isToolsListRequest(body)`：
  ```js
  export function isToolsListRequest(body) {
    if (typeof body !== "string" || !body.includes("tools/list")) return false;
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        return parsed.some((item) => item && typeof item === "object" && item.method === "tools/list");
      }
      return Boolean(parsed && typeof parsed === "object" && parsed.method === "tools/list");
    } catch {
      return false;
    }
  }
  ```
  将第 409 行替换为：
  ```js
  const isToolsList = isToolsListRequest(body);
  ```
- **补充测试**（`test/unit.test.mjs`）：
  - `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` → `true`
  - 批量数组 `[{"method":"ping"},{"method":"tools/list"}]` → `true`
  - `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"safe_patch","arguments":{"new_str":"tools/list"}}}` → `false`
  - 非法 JSON `"not json tools/list"` → `false`（不抛异常）
- **验收标准**：`npm test` 全部通过。

---

### T5：升级上游 `gemlatch.exe` 从 `v0.6.5` 至 `v0.8.0` 并对齐版本文档

- **目标文件**：
  1. `gemlatch-dev/lib/bootstrap.mjs`（第 13–28 行 `PINNED` 常量）
  2. `gemlatch-dev/README.md`（检查并更新 `v1.0.9` / `v0.6.5` 过时版本号链接）
  3. `gemlatch-dev/templates/allowlist.toml`（核对是否需要适配 v0.8.0 新增字段，若无需变更则保留并更新顶部注释版本）
- **已核验的 `DicSeek/gemlatch v0.8.0` 官方发布信息**：
  - `gemlatchVersion`: `"v0.8.0"`
  - `gemlatchZipUrl`: `"https://github.com/DicSeek/gemlatch/releases/download/v0.8.0/gemlatch-v0.8.0-windows-x86_64.zip"`
  - `gemlatchSumsUrl`: `"https://github.com/DicSeek/gemlatch/releases/download/v0.8.0/SHA256SUMS.txt"`
  - `gemlatchZipSha256`: `"259fcdb60c43ab1f6289e1e2c82eeec709ed0b489d336fd7357a335ef680c6e8"`
- **注意事项（务必逐项检查）**：
  1. 修改 `PINNED` 里的上述 4 个字段，并同步更新注释（第 13 行）。
  2. 搜索全仓库（`test/`、`lib/`、`README.md`）是否还有硬编码的 `"v0.6.5"` 或旧哈希字符串，同步更新测试断言。
  3. 检查 `lib/dispatcher.mjs` 中的 `DEFAULT_DELEGATE_TOOLS`（如有硬编码工具列表）：`gemlatch v0.8.0` 新增了 `code_context`（核心只读工具）以及可选的 `batch_*` / `workspace_switch` 工具。请将 `code_context` 加入已知安全只读工具清单，避免自动审批器不认识它。
  4. 检查 `README.md` 中的安装包下载链接版本号，与 `package.json` 保持一致（建议准备发版 `1.0.11` 时统一把 `package.json`、`README.md` 对齐）。
- **验收标准**：`npm test` 全部通过；用真机跑一次 `gemlatch_doctor` 确认新版本网关健康检查全部通过。

---

## 第二阶段（P1 强烈推荐）：融合头部竞品的 4 项稳定性增强

> 完成第一阶段并验证无回归后，再按顺序推进 T6 → T9。

### T6：防 `EPIPE` 日志写爆硬盘 + 5 MB 日志轮转

- **借鉴来源**：`Walkoud/gemini-browser-mcp`（真机踩坑：宿主机断开 stdio 后 `console.error` 抛 `EPIPE`，被 `uncaughtException` 递归捕获写爆 118 GB 日志）
- **目标文件**：`gemlatch-dev/cli.mjs`、`gemlatch-dev/lib/proxy.mjs`、`gemlatch-dev/lib/card-approver.mjs`
- **具体做法**：
  1. 在 `cli.mjs` 顶层加上进程退出保护：
     - 监听 `process.stdout.on("error", ...)` 和 `process.stderr.on("error", ...)`，若 `err.code === "EPIPE"` 直接 `process.exit(0)`。
     - 若存在 `uncaughtException` 处理，必须加布尔重入锁 `let crashing = false`，防止报错处理函数里再报错陷入死循环。
  2. 封装一个公用的 `appendLogWithRotate(filePath, line, maxBytes = 5 * 1024 * 1024)`：
     - 写入前用 `fs.statSync(filePath).size` 检查大小（文件不存在忽略）；
     - 若超过 `5 MB`，先将旧文件重命名为 `${filePath}.1`（覆盖上一个 `.1`），再写新文件。
     - 替换 `card-approver.mjs`（`approval-audit.jsonl`）和 `proxy.mjs` 中的无限追加写入。
- **补充测试**：写一个单测将 `maxBytes` 设为 `128` 字节，连续写入多行，验证 `.1` 备份文件生成且主文件大小受控。

---

### T7：Watchdog 错误归因解耦（断网不消耗崩溃重启配额）

- **借鉴来源**：`zexadev/gemini-web2api-go`（将出口/网络/429 错误与服务/账号自身故障分开计次）
- **目标文件**：`gemlatch-dev/lib/supervisor.mjs`
- **当前问题**：目前 watchdog 只要检测到异常退出就累计同一种重启次数（上限 5 次），如果用户电脑断网或 Cloudflare 边缘节点抖动几分钟，隧道反复重连可能会把重启配额耗尽，导致网络恢复后整个栈反而停了。
- **具体做法**：
  1. 区分**本地进程崩溃计数**（`gateway`/`proxy` 异常退出，保持上限 5 次防死循环）与**隧道网络重连退避**（`cloudflared` 断连采用指数退避 `5s → 10s → 20s → 30s → 60s` 封顶，不消耗本地网关崩溃配额）。
  2. 在 `supervisor` 状态输出里把 `tunnelReconnects` 和 `localCrashRestarts` 分开展示，方便 `gemlatch_doctor` 一眼看出是断网还是程序崩了。
- **补充测试**：在 `test/unit.test.mjs` 中测试退避时间计算函数，确保最大不超过 60 秒且不会误触发本地网关熔断。

---

### T8：人类聊天标签页保护 + 审批器单在途防冻结 + 思考超时截断识别

- **借鉴来源**：`FarisHijazi/gemini-web-api`（人类 Tab 隔离）、`yeahhe365/Gemini-Nexus`（单在途防渲染冻结）、`hxl117/gemini-web-cdp`（思考超时正则守卫）
- **目标文件**：`gemlatch-dev/lib/card-approver.mjs`、`gemlatch-dev/lib/dispatcher.mjs`
- **具体做法（拆成 3 个小改动）**：
  1. **单在途防冻结门控**（`lib/card-approver.mjs` 的 `startCardApprover`）：
     - 在 `tick()` 外层加 `let inFlight = false;` 门控（并在 `finally` 中重置 `inFlight = false`），同时给单次 `scanAndApproveOnce` 加硬超时（如 `5000ms`）。确保即便 Chrome 渲染进程短暂卡死，定时器也不会堆积并发 CDP 请求。
  2. **人类聊天标签页隔离**（`lib/dispatcher.mjs` 获取 `baselineTabs` 时）：
     - 除了记录启动前已有 Tab 的 `id` 作为 `baselineIds` 外，在 `card-approver.mjs` 扫描候选 Tab 时，优先只扫描不在 `baselineIds` 中的新标签页；如果 `baselineIds` 为空，跳过 URL 已经包含历史对话且最后活跃早于本次 delegate 启动时间的标签页，降低误点人类正在聊天的窗口的风险。
  3. **思考超时截断提示识别**（`lib/card-approver.mjs` 或 `lib/dispatcher.mjs`）：
     - 检测页面 snackbar / 提示区是否出现 Gemini 官方截断文案：
       ```js
       const THINKING_CUTOFF_RE = /思考时间已达上限|思考时间过长|已停止思考|思考超时|响应已中断|回复已停止|已达到最大长度|Thinking time limit|stopped thinking|thinking took too long|response was stopped|reached the maximum|You stopped this response/i;
       ```
     - 若检测到此类提示，在返回结果中附带明确原因 `thinking_cutoff`，提醒上层拆分任务，避免继续傻等或盲目重试。

---

### T9（可选增强）：Windows 屏外无节流窗口 + 异步长任务提交

- **借鉴来源**：`Krittof/gemini-web-bridge-cli`（Win32 `WS_EX_TOOLWINDOW` 屏外防休眠）、`hxl117/gemini-web-cdp`（异步 `job_status` 轮询）
- **目标文件**：`gemlatch-dev/lib/supervisor.mjs`、`gemlatch-dev/index.js`
- **具体做法（必须做成默认关闭的配置开关，确保零回归风险）**：
  1. **屏外防休眠窗口**（新增配置项 `offscreenBrowserWindow: false`）：
     - 当 `ensureBrowserCdp()` 自动拉起专用 Edge/Chrome 时，如果用户开启了该选项，启动参数带上 `--window-position=-32000,-32000`（放到屏幕外但**不要**用 `--start-minimized`），可选通过 PowerShell 调用 Win32 `SetWindowLongPtr` 添加 `WS_EX_TOOLWINDOW` 隐藏任务栏图标。这样 Chromium 认为窗口在前台正常渲染，不会被后台节流睡死。
  2. **异步长任务模式**（`index.js` 的 `gemlatch_delegate`）：
     - 增加可选参数 `async: true`，立即启动后台子进程并返回 `{ jobId, status: "running" }`，同时暴露查询状态的工具动作（如 `gemlatch_delegate` 传 `jobId` 查询或新增 `gemlatch_job_status`），避免 8–15 分钟的深度推理触发 DSH 单次工具超时。

---

## 最终验收总表（DeepSeek 完工前逐项核对）

| 编号 | 修改项 | 验收方式 | 状态 |
| :---: | :--- | :--- | :---: |
| T1 | `bootstrap.mjs` 保留网络错误 `.part` | `npm test` 新增续传用例通过 | [x] |
| T2 | `card-approver` / `dispatcher` 透传 `forbiddenTools` + `baselineIds` | `npm test` 新增透传用例通过 | [x] |
| T3 | `dispatcher.mjs` 统一拦截 `login_page` / `blocked_path` / `captcha` | `npm test` 新增拦截用例通过 | [x] |
| T4 | `proxy.mjs` 精确 JSON 解析 `tools/list` | `npm test` 新增正反用例通过 | [x] |
| T5 | 升级 `gemlatch` 到 `v0.8.0` + 校验 SHA-256 + 对齐 README | `npm test` 全绿 + `gemlatch_doctor` 全绿 | [x] |
| T6 | `EPIPE` 安全退出 + 5 MB 日志轮转 | `npm test` 新增轮转用例通过 | [x] |
| T7 | Watchdog 断网退避与崩溃计次解耦 | `npm test` 新增退避用例通过 | [x] |
| T8 | 审批器单在途门控 + 人类 Tab 保护 + 思考截断识别 | `npm test` 全绿 | [x] |
| T9 | （可选）屏外防休眠窗口 + 异步长任务 | 默认关闭不破坏现有行为，开启实测可用 | [x] |
