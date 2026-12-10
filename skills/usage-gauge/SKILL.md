---
name: usage-gauge
description: Check shared Gemini and Claude & GPT quota, reset times, and working-day pacing from the terminal or the optional Antigravity MCP gauge.
---

# Usage Gauge

Use this skill when the user pastes a **View Usage** screenshot or asks about their remaining quota, working-day budget, or pacing.

## Live quota

Run `./bin/usage-gauge` from the project root. First-time setup: `npm install` and `npm run build:server`. A running MCP server or installed plugin is not required.

Use `--data_dir DIR` (or `USAGE_GAUGE_DATA_DIR`) to share snapshots and pacing settings with the MCP server. When using the installed plugin, point the terminal command at the plugin's data directory.

`USAGE_GAUGE_QUOTA_SOURCE=auto` (the default) tries the signed-in `agy` CLI first, then the local Antigravity language server if no CLI bucket is usable, then a saved snapshot. `cli` and `language-server` try only their named live source before using the cache. The CLI must be on `PATH` or at `~/.local/bin/agy` on Unix. The language server is discovered automatically; explicit overrides need both `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. Don't print these values. Partial refreshes keep previously captured buckets and label them cached with their capture time. Missing values are unavailable; if nothing was measured, the command reports an error on stderr and exits `1`.

Summarize each pool's weekly and 5-hour percentages and resets, plus safe-per-workday pace for shared pools when available. Report dedicated Gemini Argon and Carbon separately if present. Preserve the live/cached distinction: these are quota buckets, not individual models' token usage.

## Optional MCP gauge

- Call `open_usage_gauge` to show or configure the interactive gauge.
- From a **View Usage** screenshot, extract `weeklyLeft`, `resetDays`, `resetHours`, and `fiveHourLeft` and call `update_usage_snapshot` with the measured `gemini` and/or `claude` values. Manual overrides can also be entered in the settings drawer. Do not infer missing values.
