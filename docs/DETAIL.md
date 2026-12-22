# dsh-gemlatch — details

`dsh-gemlatch` is the public DeepSeek Harness distribution of the GemLatch suite.

## What it adds

Five DSH tools:

- `gemlatch_setup` — first-run state machine: download & checksum-verify `gemlatch.exe` and `cloudflared.exe`, create `allowlist.toml` / `secret.key`, request Cloudflare authorization, provision a named tunnel + DNS CNAME + cloudflared config, start the stack, open the Gemini browser and return the endpoint + Chinese step-by-step guide.
- `gemlatch_stack` — status/start/stop/restart/url/ensure_browser.
- `gemlatch_delegate` — dispatch a prompt to Gemini Web via `gemlatch delegate`, waiting for the Gemini input box first (cold start) and recovering once from CDP-unavailable (exit 12) or a short rate limit (exit 15).
- `gemlatch_doctor` — 11-point diagnostics (adds MCP key consistency).
- `gemlatch_setup_guide` — Developer Mode schema sync and one-time Always allow warmup guides.

`gemlatch_setup` additionally supports `warmup` (trigger all ten tools once inside a single delegate, verify coverage from the proxy's tool counters, net workspace change zero) and `adopt_key` (adopt the key an already-saved Gemini Dev Mode App is using, guarded by a required `keyPrefix`).

## Settings

Every field of the plugin Config is `.volatile()`, so DSH shows a settings namespace and the client page (`plugins.row.config`, key `dsh-gemlatch#dsh-gemlatch`) can save changes without restarting the plugin. Hot appliers read `.get()` on every tool call. A 2-second watcher notices form saves: it stops the old stack, re-provisions cloudflared config + DNS when hostname / proxyPort / tunnelName / tunnelId changed, and restarts only when the setup state machine is `ready`.

## First run

1. Install the Release tgz URL (no git needed): https://github.com/Cpt-Ryo/dsh-gemlatch/releases/download/v1.0.10/dsh-gemlatch-1.0.10.tgz . The repo URL https://github.com/Cpt-Ryo/dsh-gemlatch only works when git is installed on the machine.
2. Required one-time settings: `workspace` (an existing folder you authorize; there is no cwd fallback), `hostname` (bare DNS name), optionally `tunnelName` / `mention`. On a second PC use a NEW hostname and tunnelName.
3. Call `gemlatch_setup action=auto` from a DSH conversation. It unions concurrent asset downloads, validates the pinned SHA-256, starts Cloudflare login (returning the URL when captured), and refuses to reuse a same-named tunnel unless this PC has its credentials JSON. DNS route uses `--overwrite-dns`.
4. Finish the one-time human steps: Cloudflare login → Google login → register the Custom MCP App in Gemini Developer Mode (see `action=guide`).
5. From then on: `gemlatch_delegate`.

## Security boundary

- Default allowlist leaves `allow_shell_exec = false`.
- The proxy enforces the 43-char secret path key with constant-time comparison; `/health` on the public host is 403.
- The gateway reads within `workspace` only; secret-like files are excluded and content redacted.
- `workspace` must be explicitly configured and exist. An empty value is never replaced with the DSH profile cwd.
- Hostnames are bare DNS names; cloudflared YAML quotes the hostname. Paths explicitly entered in settings are honored rather than silently replaced by auto-detection.
- No auto-clicking of Google Allow/Deny cards unless `autoApproveCards = true` (default `false`). When enabled the clicker lives only inside one `gemlatch_delegate` call (`AbortSignal` + `try/finally`), only for this App's `mention`, only `Allow` / `Always allow`, never `shell_exec`, with a 12-click cap, a same-card fuse and an audit line per click in `<logDir>/approval-audit.jsonl`.
- The plugin ships no user secrets; `secret.key`, `\.cloudflared` credentials and browser profiles are local only.

## Browser and approval mechanics (1.0.10)

`browserMode` decides how the dedicated Chrome profile is launched:

- `background` (default) — headed window started minimized, plus `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`, `--disable-features=CalculateNativeWinOcclusion`, and a CDP `Browser.setWindowBounds(minimized)` fallback so the renderer keeps running at full speed without stealing focus.
- `headless` — `--headless=new` with `--disable-blink-features=AutomationControlled`; nothing appears on the desktop. A pending card cannot be recalled on screen, so `exitCode 4` only reports it.
- `visible` — an ordinary window, useful while diagnosing.

Gemini opens a new tab per delegate and never closes the previous ones, and an answered permission banner stays in the DOM with every button disabled. Both facts broke naive approval clicking, so the approver:

1. snapshots the tab ids that exist before the delegate runs and scans the tabs created afterwards first — the card for the run in flight lives in a fresh tab;
2. treats a banner whose allow/deny buttons are all disabled as answered instead of still waiting;
3. polls the tab after clicking until the card is gone or 6 seconds pass, and only then lets the delegate continue;
4. tolerates `gemlatch.exe` reporting `needs_human` for a banner it just answered by nudging the chat with `--continue --force` at most twice;
5. retries once when Google answers the first chat after a browser restart with `blocked by a permission policy change`, which happens even though every grant is still in place.

`browserMode` is read when the browser is launched, so switching it requires `gemlatch_stack action=stop` + `action=start` (or closing that Edge window). Headless detection uses `Browser.getVersion`'s user agent because Edge keeps reporting `Edg/...` under `--headless=new`.

## Environment inherited by the gateway

`gemlatch.exe` is spawned by DSH, so it inherits the PATH snapshot taken when DSH started. Software installed afterwards (for example Git into `D:\Software\Git`) is invisible to the gateway and `scoped_exec` / `git_diff` fail with `program not found` until DSH is restarted. Restart the DSH host after installing toolchains the workspace needs.