# Antigravity Usage Gauge (`agy-usage-gauge`)

Track **Gemini** and **Claude & GPT** weekly quota pacing, working-day budgets, and 5-hour limits in a terminal or inside Antigravity. These are shared quota buckets, not individual models' token counts.

## Terminal

```bash
npm install
npm run build:server
./bin/usage-gauge
```

With Node.js on `PATH`, the command refreshes quota each time it runs and shows remaining percentages, reset times, and weekly pacing. It labels cached values with their capture time and marks missing buckets as unavailable. A quota whose reset has passed is shown as historical, without pacing. If no measured quota is available, it reports the failure on stderr and exits with status `1` instead of showing sample data. No MCP server or plugin installation is required. Without Bash, run `node dist/src/cli/usage-gauge.js` after building.

The terminal command, MCP server, and lifecycle hook use `--data_dir DIR` (or `--data_dir=DIR`), then `USAGE_GAUGE_DATA_DIR`, then `PLUGIN_DATA` if set, and otherwise `~/.gemini/antigravity/plugin_data/agy-usage-gauge`. If the installed plugin supplies a different directory, point the terminal at that same directory to share its settings and snapshots.

## Quota sources

Set `USAGE_GAUGE_QUOTA_SOURCE` for the terminal command, MCP server, or lifecycle hook:

| Value | Refresh behavior |
| --- | --- |
| `auto` (default) | Try `agy`, then the language server if the CLI returned no usable buckets, then use the saved snapshot. |
| `cli` | Try only `agy` before using the saved snapshot. |
| `language-server` | Try only the language server before using the saved snapshot. |

CLI mode requires a signed-in Antigravity `agy` executable on `PATH` (on Unix, `~/.local/bin/agy` is also checked). The gauge runs `agy usage --json` and tries `agy -p /usage --output-format json` only if `agy` explicitly rejects the `usage` command. The language server is discovered locally unless explicitly configured below. A partial refresh updates only the buckets it received; other buckets stay cached or unavailable. An invalid source setting is reported on stderr; the hook still responds to Antigravity normally.

## Install Plugin

```bash
./scripts/install-plugin.sh
```

This builds the server and UI, creates `~/.gemini/config/plugins`, and symlinks `agy-usage-gauge` to this repository.

## Live quota

With Antigravity running and signed in, the gauge discovers its local language server from
`~/.gemini/antigravity/daemon` or `~/.gemini/antigravity-cli/daemon`. On macOS and Linux
it also checks current-user processes and listening ports if daemon discovery fails.
`ANTIGRAVITY_GEMINI_DIR` overrides `~/.gemini`. The server and lifecycle hook share
the host's plugin data directory (or `USAGE_GAUGE_DATA_DIR`).

For manual configuration, set both `ANTIGRAVITY_LS_ADDRESS` (a loopback host and port,
optionally with `http://` or `https://`) and `ANTIGRAVITY_CSRF_TOKEN` in the server and
hook environments. Self-signed HTTPS is accepted only for loopback connections.

The gauge shows live, cached, or unavailable status per quota window. Missing windows are
unavailable, not zero. Manual snapshots remain available in settings. Dedicated Argon
and Carbon pools reported in the quota summary are displayed separately; pacing is
currently available only for the shared Gemini and Claude & GPT pools.
The interface shows cached data first, then refreshes it in the background. In Remain
mode, future working days appear on the left; Used mode runs chronologically. Now and
Reset markers show their local time within each included day. Now advances automatically;
on excluded dates, both markers are pinned to the nearest working-day boundary.
Weekly quota fill is scaled to the part of the timeline before reset.
When multiple Antigravity instances are running, discovery selects a responsive local
instance; account-specific history isolation is not yet supported.

## Surfaces

1. **Inline Chat Card**: Call `open_usage_gauge` in chat to render the interactive gauge inline.
2. **Aux Pane**: Open **Usage Gauge** from the side/aux pane entrypoint.
3. **Global Full-Page**: Open **Usage Gauge** from the global plugin entrypoint for full-screen pacing and configuration.

## Experimental model menu overlay

The desktop app has no supported plugin hook for its View Usage menu. This optional
integration uses the local Chrome DevTools Protocol to show the same gauge cards above
the model menu when it opens (or beside it when space is limited). It is English-label
dependent and may stop working after app updates;
it does not replace the native usage view. It requires Node.js 22 or later.

1. The overlay is enabled in `mcp_config.json`. Restart the `agy-usage-gauge` MCP
   server in Antigravity after changing this setting.
2. Completely quit Antigravity and launch it with local debugging enabled. On macOS:
   `open -a Antigravity --args --remote-debugging-port=0`. Reopen the plugin if needed.
3. Open the **model menu** to show the gauge. The gauge also appears when selecting
   **View Usage**. Close it with its × button, Escape, or a click outside it. Disable the integration by setting
   `USAGE_GAUGE_VIEW_USAGE_OVERLAY` to `0` in `mcp_config.json` and
   restarting the MCP server.

The debugging port grants powerful access to the app to local processes. Enable it
only in a trusted environment and disable it by restarting Antigravity normally.
The bridge attaches only to local debugger targets, does not alter application files,
and removes its overlay after disconnecting. Antigravity IDE's embedded chat view
and non-English menu labels are not currently supported.
