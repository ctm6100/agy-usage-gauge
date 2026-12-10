# Antigravity Usage Gauge (`agy-usage-gauge`)

Track **Gemini** and **Claude & GPT** weekly quota pacing, working-day budgets, and 5-hour limits in a terminal or inside Antigravity. These are shared quota buckets, not individual models' token counts.

## Terminal

```bash
npm install
npm run build:server
./bin/usage-gauge
```

With Node.js on `PATH`, the command refreshes quota each time it runs and shows remaining percentages, reset times, and weekly pacing. It labels cached values with their capture time and marks missing buckets as unavailable. A quota whose reset has passed is shown as historical, without pacing. If no measured quota is available, it reports the failure on stderr and exits with status `1` instead of showing sample data. No MCP server or plugin installation is required. Without Bash, run `node dist/src/cli/usage-gauge.js` after building.

The terminal command and MCP server use `--data_dir DIR` (or `--data_dir=DIR`), then `USAGE_GAUGE_DATA_DIR`, then `~/.gemini/config/plugins/agy-usage-gauge-data`. The installed plugin supplies its own `${PLUGIN_DATA}` directory to MCP and the lifecycle hook. To share its settings and snapshots with the terminal, point the terminal at that same directory.

## Quota sources

Set `USAGE_GAUGE_QUOTA_SOURCE` for the terminal command, MCP server, or lifecycle hook:

| Value | Refresh behavior |
| --- | --- |
| `auto` (default) | Try `agy`, then the language server if the CLI returned no usable buckets, then use the saved snapshot. |
| `cli` | Try only `agy` before using the saved snapshot. |
| `language-server` | Try only the language server before using the saved snapshot. |

CLI mode requires a signed-in Antigravity `agy` executable on `PATH` (on Unix, `~/.local/bin/agy` is also checked). The gauge runs `agy usage --json` and tries `agy -p /usage --output-format json` only if `agy` explicitly rejects the `usage` command. Language-server mode requires `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` in the gauge process, as provided by some Antigravity terminals. A partial refresh updates only the buckets it received; other buckets stay cached or unavailable. An invalid source setting is reported on stderr; the hook still responds to Antigravity normally.

## Install Plugin

```bash
./scripts/install-plugin.sh
```

This builds the server and UI, creates `~/.gemini/config/plugins`, and symlinks `agy-usage-gauge` to this repository.

## Surfaces

1. **Inline Chat Card**: Call `open_usage_gauge` or `update_usage_snapshot` in chat to render the interactive gauge inline.
2. **Aux Pane**: Open **Usage Gauge** from the side/aux pane entrypoint.
3. **Global Full-Page**: Open **Usage Gauge** from the global plugin entrypoint for full-screen pacing and configuration.
