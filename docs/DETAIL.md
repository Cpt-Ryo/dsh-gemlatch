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

Every field of the plugin Config is `.volatile()`, so DSH shows a settings namespace and the client page (`plugins.row.config`, key `dsh-gemlatch#dsh-gemlatch`) can save changes without restarting the plugin. Hot appliers read `.get()` on every tool call; network fields take effect after `gemlatch_stack action=restart` or the next DSH start.

## First run

1. Install `https://github.com/Cpt-Ryo/dsh-gemlatch` (or a release `.tgz`).
2. Edit the plugin settings: `hostname`, `workspace`, optionally `mention`.
3. Call `gemlatch_setup action=auto` from a DSH conversation (or just ask the assistant to initialize GemLatch).
4. Finish the one-time human steps: Cloudflare login → Google login → register the Custom MCP App in Gemini Developer Mode (see `action=guide`).
5. From then on: `gemlatch_delegate`.

## Security boundary

- Default allowlist leaves `allow_shell_exec = false`.
- The proxy enforces the 43-char secret path key with constant-time comparison; `/health` on the public host is 403.
- The gateway reads within `workspace` only; secret-like files are excluded and content redacted.
- No auto-clicking of Google Allow/Deny cards.
- The plugin ships no user secrets; `secret.key`, `\.cloudflared` credentials and browser profiles are local only.
