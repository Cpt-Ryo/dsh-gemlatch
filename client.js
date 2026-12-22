window.__ModuleLoader__.load({
  id: "dsh-gemlatch",
  factory: (require) => {
    const module = { exports: {} };
    const React = require("react");
    const h = React.createElement;

    const MAIN_FIELDS = [
      { key: "hostname", label: "公网域名 (hostname)", hint: "你在 Cloudflare 托管的一枚子域名，例如 gemini.example.com。插件用它 + secret.key 生成 MCP URL。", kind: "text", placeholder: "gemini.example.com" },
      { key: "workspace", label: "工作区目录 (workspace)", hint: "Gemini 只能在这个目录及其子目录中读写。请填一个已存在、你愿意授权给它读写的文件夹，例如 D:/MyProject。", kind: "text", placeholder: "D:/MyProject" },
      { key: "mention", label: "Gemini App 名称 (mention)", hint: "在 Gemini Developer Mode 里给 MCP App 起的名字，要和 @ 提及一致。默认 Gemlatch。", kind: "text", placeholder: "Gemlatch" },
      { key: "uiMode", label: "Gemini 界面模式 (uiMode)", hint: "task = 任务模式（默认，运行更稳）；chat = 普通对话。", kind: "select", options: [{ value: "task", label: "task（推荐）" }, { value: "chat", label: "chat" }] },
      { key: "webModel", label: "模型 (webModel)", hint: "Neon（默认）或 Pro。须和 Gemini 页面实际选择的模型一致。", kind: "text", placeholder: "Neon" },
      { key: "autoStart", label: "DSH 启动时自动拉起 GemLatch", hint: "推荐开启：DSH 启动后自动拉起网关、代理、隧道和浏览器。", kind: "boolean" },
      { key: "enableBrowserAutoLaunch", label: "自动拉起用于 Gemini 的浏览器", hint: "推荐开启：会自动启动 Edge/Chrome（独立配置目录）并等待 Gemini 输入框就绪。", kind: "boolean" },
      { key: "browserMode", label: "浏览器拉起方式 (browserMode)", hint: "background = 有头但最小化，不抢焦点（默认）；headless = 完全无窗口（Google 更易风控）；visible = 正常窗口。优先级低于「需要人点授权卡」时的自动召回。", kind: "select", options: [{ value: "background", label: "background（最小化，推荐）" }, { value: "headless", label: "headless（无窗口）" }, { value: "visible", label: "visible（正常窗口）" }] },
      { key: "autoApproveCards", label: "自动点击 Allow 授权卡 (autoApproveCards)", hint: "默认关闭。开启后仅在 gemlatch_delegate 运行期间、对同一 App、只点 Allow/Always allow，shell_exec 永不自动点，并写 logs/approval-audit.jsonl。开启等于接受账号风控风险。", kind: "boolean" },
      { key: "autoApproveMode", label: "自动点击模式 (autoApproveMode)", hint: "always = 优先点 Always allow（推荐，一次点完长期生效）；once = 只点 Allow once。", kind: "select", options: [{ value: "always", label: "always（优先 Always allow）" }, { value: "once", label: "once（仅本次）" }] },
    ];

    const ADVANCED_FIELDS = [
      { key: "enableTunnel", label: "启用 Cloudflare 公网隧道 (enableTunnel)", hint: "默认开启（Gemini 网页版需要公网 HTTPS）。仅在本机调试或自建反向代理时关闭；关闭后跳过 Cloudflare 配置，endpoint 变为 http://127.0.0.1:<proxyPort>/mcp/<key>。", kind: "boolean" },
      { key: "tunnelName", label: "Cloudflare 隧道名 (tunnelName)", hint: "默认 gemlatch；首次 provision 时用这个名字创建/复用命名隧道。", kind: "text" },
      { key: "proxyPort", label: "本地代理端口 (proxyPort)", hint: "默认 3006（1–65535）。cloudflared 的 ingress 指向这个端口。", kind: "number", min: 1, max: 65535 },
      { key: "gatewayPort", label: "gemlatch 网关端口 (gatewayPort)", hint: "默认 3007（1–65535）。", kind: "number", min: 1, max: 65535 },
      { key: "cdpPort", label: "浏览器调试端口 (cdpPort)", hint: "默认 9222（1–65535）。", kind: "number", min: 1, max: 65535 },
      { key: "browserExe", label: "浏览器可执行文件 (browserExe)", hint: "留空则自动探测 Chrome / Edge。", kind: "text" },
      { key: "browserProfileDir", label: "浏览器配置目录 (browserProfileDir)", hint: "留空 = 当前用户 LocalAppData\\gemlatch-chrome-profile。", kind: "text" },
      { key: "watchdogEnabled", label: "看门狗自动重启", hint: "网关或隧道意外退出时自动拉起。", kind: "boolean" },
      { key: "watchdogIntervalMs", label: "看门狗间隔 (ms)", hint: "默认 15000（3000–300000）。", kind: "number", min: 3000, max: 300000 },
      { key: "watchdogMaxRestarts", label: "看门狗最大重启次数", hint: "默认 5（0–50）。", kind: "number", min: 0, max: 50 },
      { key: "gemlatchDir", label: "GemLatch 数据目录 (gemlatchDir)", hint: "留空则自动探测：D:\\GemLatch、C:\\GemLatch、~/GemLatch、~/.gemlatch；都不存在时用 ~/GemLatch。", kind: "text" },
      { key: "tunnelId", label: "隧道 UUID (tunnelId)", hint: "留空则从插件托管的 cloudflared 配置自动读取。一般不用填。", kind: "text" },
      { key: "tunnelProtocol", label: "隧道传输协议 (tunnelProtocol)", hint: "auto = 首次自动探测，QUIC 被拦就自动回落 http2 并记住（默认）；http2 = 强制 TCP/443，最稳；quic = 强制 UDP/7844。", kind: "select", options: [{ value: "auto", label: "auto（自动回落）" }, { value: "http2", label: "http2（稳定）" }, { value: "quic", label: "quic（UDP）" }] },
      { key: "downloadMirrorBase", label: "下载镜像前缀 (downloadMirrorBase)", hint: "可选。例如 https://gh-proxy.example.com 会把 GitHub Release 链接改写到镜像；也支持 https://mirror.example.com/{url} 模板。镜像失败会自动回退到官方源。", kind: "text", placeholder: "https://gh-proxy.example.com" },
    ];

    function styles() {
      return {
        wrap: { display: "flex", flexDirection: "column", gap: "14px", maxWidth: "760px", fontSize: "13px", lineHeight: "1.5" },
        intro: { opacity: 0.8, margin: 0 },
        field: { display: "flex", flexDirection: "column", gap: "4px" },
        label: { fontWeight: 600 },
        hint: { opacity: 0.7, margin: 0, fontSize: "12px" },
        input: { padding: "6px 8px", borderRadius: "6px", border: "1px solid rgba(127,127,127,0.45)", background: "transparent", color: "inherit", font: "inherit", maxWidth: "520px" },
        row: { display: "flex", alignItems: "center", gap: "8px" },
        button: { padding: "6px 16px", borderRadius: "6px", border: "1px solid rgba(127,127,127,0.45)", background: "transparent", color: "inherit", cursor: "pointer" },
        footer: { display: "flex", alignItems: "center", gap: "12px", marginTop: "4px" },
        ok: { color: "#2f9e44" },
        err: { color: "#e5484d" },
        details: { borderTop: "1px solid rgba(127,127,127,0.25)", paddingTop: "10px" }
      };
    }

    function parseBoundedInt(raw, min, max) {
      const text = String(raw == null ? "" : raw).trim();
      if (!/^-?\d+$/.test(text)) return null;
      const n = Number(text);
      if (!Number.isSafeInteger(n) || n < min || n > max) return null;
      return n;
    }

    function GemLatchConfigPage(props) {
      if (props.view === "summary") {
        return h("span", null, "首次使用：在配置页填 hostname / workspace / mention 并保存，然后在对话里让助手调用 gemlatch_setup action=auto；之后直接 gemlatch_delegate 即可。");
      }
      return h(GemLatchForm, { form: props.form });
    }

    function GemLatchForm(props) {
      const form = props.form;
      const subscribe = React.useCallback((cb) => form ? form.subscribe(cb) : function () {}, [form]);
      const getSnap = React.useCallback(() => form ? form.getSnapshot() : null, [form]);
      const state = React.useSyncExternalStore(subscribe, getSnap, getSnap);
      const [draft, setDraft] = React.useState({});
      const [saving, setSaving] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [advOpen, setAdvOpen] = React.useState(false);

      const revision = state ? state.revision : undefined;
      const value = (state && state.value) || {};

      React.useEffect(function () {
        setDraft({});
      }, [revision]);

      if (!form) {
        return h("p", null, "设置接口不可用：请确认 DSH 已正常加载 dsh-gemlatch 插件。");
      }
      if (!state || state.status === "loading") {
        return h("p", null, "正在读取设置…");
      }
      if (state.status === "unavailable") {
        return h("p", null, "当前 DSH 没有提供 dsh-gemlatch 的设置命名空间。");
      }

      function setField(key, val) {
        setMessage(null);
        setError(null);
        setDraft(function (old) {
          const next = Object.assign({}, old);
          next[key] = val;
          return next;
        });
      }

      function handleSave() {
        const ops = [];
        const invalid = [];
        Object.keys(draft).forEach(function (key) {
          const field = MAIN_FIELDS.concat(ADVANCED_FIELDS).filter(function (f) { return f.key === key; })[0];
          if (!field) return;
          let v = draft[key];
          if (field.kind === "number") {
            const min = typeof field.min === "number" ? field.min : 0;
            const max = typeof field.max === "number" ? field.max : Number.MAX_SAFE_INTEGER;
            const n = parseBoundedInt(v, min, max);
            if (n === null) { invalid.push(key + " (" + min + "-" + max + ")"); return; }
            v = n;
          } else if (field.kind === "boolean") {
            v = Boolean(v);
          } else {
            v = String(v == null ? "" : v).trim();
          }
          ops.push({ op: "set", path: [key], value: v });
        });
        if (invalid.length) {
          setError("请填写有效范围内的整数：" + invalid.join("、"));
          return;
        }
        if (!ops.length) {
          setMessage("没有改动。");
          return;
        }
        setSaving(true);
        setError(null);
        setMessage(null);
        Promise.resolve(form.mutate(ops, state.revision)).then(function (ok) {
          setSaving(false);
          if (ok) {
            setDraft({});
            setMessage("已保存。若链路正在运行（或开启了 autoStart），插件会在几秒内按新配置重启（hostname/端口等变化会先重新生成 cloudflared 配置）。");
          } else {
            setError("保存被拒绝。请检查字段值（端口 1-65535；hostname 必须是形如 gemini.example.com 的 DNS 名称）。");
          }
        }).catch(function (err) {
          setSaving(false);
          setError("保存失败：" + String(err && err.message ? err.message : err));
        });
      }

      function renderField(field) {
        const s = styles();
        const current = Object.prototype.hasOwnProperty.call(draft, field.key) ? draft[field.key] : value[field.key];
        if (field.kind === "boolean") {
          return h("div", { key: field.key, style: s.field },
            h("label", { style: s.row },
              h("input", { type: "checkbox", checked: Boolean(current), disabled: !state.writable, onChange: function (e) { setField(field.key, e.target.checked); } }),
              h("span", { style: s.label }, field.label)
            ),
            h("p", { style: s.hint }, field.hint)
          );
        }
        if (field.kind === "select") {
          return h("div", { key: field.key, style: s.field },
            h("label", { style: s.label }, field.label),
            h("select", { style: s.input, value: current == null ? "" : String(current), disabled: !state.writable, onChange: function (e) { setField(field.key, e.target.value); } },
              (field.options || []).map(function (o) { return h("option", { key: o.value, value: o.value }, o.label); })
            ),
            h("p", { style: s.hint }, field.hint)
          );
        }
        return h("div", { key: field.key, style: s.field },
          h("label", { style: s.label }, field.label),
          h("input", { type: "text", style: s.input, value: current == null ? "" : String(current), placeholder: field.placeholder || "", disabled: !state.writable, onChange: function (e) { setField(field.key, e.target.value); } }),
          h("p", { style: s.hint }, field.hint)
        );
      }

      const dirty = Object.keys(draft).length > 0;
      const s = styles();
      return h("div", { style: s.wrap },
        h("p", { style: s.intro }, "修改后点击保存立即生效。首次使用请先填好 hostname、workspace、mention，然后在对话里让助手调用 gemlatch_setup 的 auto 动作完成其余引导。"),
        MAIN_FIELDS.map(renderField),
        h("div", { style: s.footer },
          h("button", { type: "button", style: s.button, disabled: saving || !state.writable || !dirty, onClick: handleSave }, saving ? "保存中…" : "保存"),
          message ? h("span", { style: s.ok }, message) : null,
          error ? h("span", { style: s.err }, error) : null,
          !state.writable ? h("span", { style: s.err }, "当前设置为只读") : null
        ),
        h("details", { style: s.details, open: advOpen, onToggle: function (e) { setAdvOpen(e.currentTarget.open); } },
          h("summary", { style: { cursor: "pointer", fontWeight: 600 } }, "高级设置（通常不需要改）"),
          h("div", { style: { display: "flex", flexDirection: "column", gap: "14px", marginTop: "12px" } },
            ADVANCED_FIELDS.map(renderField)
          )
        )
      );
    }

    return {
      name: "dsh-gemlatch-client",
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("plugins.row.config", function () {
          return ctx.slots.register({
            name: "plugins.row.config",
            key: "dsh-gemlatch#dsh-gemlatch",
          }, GemLatchConfigPage);
        });
      }
    };
  }
});
