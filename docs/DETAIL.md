# dsh-gemlatch — details

`dsh-gemlatch` is the public DeepSeek Harness distribution of the GemLatch suite.

## What it adds

Five DSH tools:

- `gemlatch_setup` — first-run state machine: download & checksum-verify `gemlatch.exe` and `cloudflared.exe`, create `allowlist.toml` / `secret.key`, request Cloudflare authorization, provision a named tunnel + DNS CNAME + cloudflared config, start the stack, open the Gemini browser and return the endpoint + Chinese step-by-step guide.
- `gemlatch_stack` — status/start/stop/restart/url/ensure_browser.
- `gemlatch_delegate` — dispatch a prompt to Gemini Web via `gemlatch delegate`, waiting for the Gemini input box first (cold start) and recovering once from CDP-unavailable (exit 12) or a short rate limit (exit 15).
- `gemlatch_doctor` — 10-point diagnostics.
- `gemlatch_setup_guide` — Developer Mode schema sync and one-time Always allow warmup guides.

## Settings

Every field of the plugin Config is `.volatile()`, so DSH shows a settings namespace and the client page (`plugins.row.config`, key `dsh-gemlatch#dsh-gemlatch`) can save changes without restarting the plugin. Hot appliers read `.get()` on every tool call. A 2-second watcher notices form saves: it stops the old stack, re-provisions cloudflared config + DNS when hostname / proxyPort / tunnelName / tunnelId changed, and restarts only when the setup state machine is `ready`.

## First run

1. Install the Release tgz URL (no git needed): https://github.com/Cpt-Ryo/dsh-gemlatch/releases/download/v1.0.6/dsh-gemlatch-1.0.6.tgz . The repo URL https://github.com/Cpt-Ryo/dsh-gemlatch only works when git is installed on the machine.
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
- No auto-clicking of Google Allow/Deny cards.
- The plugin ships no user secrets; `secret.key`, `\.cloudflared` credentials and browser profiles are local only.
