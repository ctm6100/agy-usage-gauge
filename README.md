<div align="center">

<img src="assets/logo.png" alt="Antigravity Usage Gauge logo" width="96" />

# Antigravity Usage Gauge (`agy-usage-gauge`)

Track **Gemini** and **Claude & GPT** weekly quota pacing, live **5-hour reset countdowns**, **Nano Banana** image status, and active model **Context (`CTX`)** usage in a terminal, inside Antigravity, or as an always-on-top floating widget. Quota bars track shared quota buckets, while the CTX card tracks the active conversation's live context window.

![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Plugin-8b7cf6?style=flat-square)
![Version](https://img.shields.io/badge/Version-0.4.2-a78bfa?style=flat-square)
![MCP App](https://img.shields.io/badge/MCP-App-60a5fa?style=flat-square)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-f97316?style=flat-square&logo=tauri&logoColor=white)
![Node >= 22](https://img.shields.io/badge/Node-%3E%3D22-34d399?style=flat-square&logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?style=flat-square&logo=typescript&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-Floating%20Overlay-1f2937?style=flat-square&logo=apple&logoColor=white)

</div>

## What's New in v0.4.2

- **Nano Banana Tracker Hardening & Live Client Expiry (v0.4.2)**: Anchored `BASELINE_QUOTA_429_RE` to the outer `<SYSTEM_MESSAGE>` envelope (no `/m` multiline matching in task/subagent/plan/report outputs), rejected failed non-image tools, added positional `tool_calls` pairing and chronological tie-breaking so parallel calls never mask `429`/`503` errors or double-count `>60s` runs, merged newer `transcript.jsonl` tail steps when `transcript_full.jsonl` lags behind, preferred header `Completed At:` timestamps on tool results, and added client-side `15m`/`10m` TTL expiry + 1-second relative-age ticking across the side panel, overlay, and floating widget.
- **Nano Banana False-Positive Fix (v0.4.1)**: Restricted `isSystemMessage()` in `nano-banana.ts` to structured step metadata (`source === 'SYSTEM' || type === 'SYSTEM_MESSAGE'`), anchored `BASELINE_QUOTA_429_RE` to line-start `[Message] timestamp=... sender=system`, and anchored `lastEventAt` / `resetAt` to the message's actual `timestamp=` so `read_file` outputs containing test fixtures no longer trigger false HTTP 429 quota alerts.
- **Nano Banana Status Tracking (v0.4.0)**: Added a glowing **Nano Banana** status strip inside the **Gemini** card across the Usage Gauge panel, View Usage overlay, floating expanded card (single-row), and CLI summary—tracking live `Ready`, `Quota reached` (HTTP 429 countdown), `Server busy · 503`, `Error · 500/504`, and `Safety block` states from local transcripts, rolling 5-hour image call counts with a banana photo-frame micro-icon, an alert-only status dot on the collapsed floating pill (hidden when Ready), and a persisted **Nano Banana status** (`Show`/`Hide`) toggle in Settings.
- **Floating Pill Auto-Collapse & Screen-Aware Expansion (v0.4.0)**: Smoothly tucks away the drag grip and close button after `0.75s` idle and expands them back on `0.3s` hover; expanding near the bottom of the screen detects the monitor work area and opens **upward** above the Dock while staying clamped horizontally.
- **Context & 5h Timer Polish (v0.4.0)**: Added an **Other tools** aggregate row in the CTX card's **Details** section when tool token usage extends beyond the top 5 tools, and hid the `5h` countdown timer when a 5-hour pool is already at `100%`.
- **Live Antigravity Theme & Accent Sync (v0.3.0)**: The floating widget now mirrors Antigravity's Appearance theme (Light/Dark, presets like Catppuccin, custom colors, and font) via `host-theme.json` with automatic `app_storage.json` fallback, and applies the host `--accent` color to active controls (**Work days**, **Remain / Used**, reserve sliders, active icon buttons, and **Agy** pin) in both the side panel and floating widget.
- **Weekly & 5h Usage Reserve Bars (v0.3.0)**: Added visual hatched reserve overlays and ticks directly on both the **weekly** and **5-hour** bars, renamed the slider to **Weekly usage reserve**, and added a **5h usage reserve** slider (`0–50%`, default `0%`) in Settings (persisted across both MCP and CLI/floating paths).
- **Pacing & Layout Polish (v0.3.0)**: Aligned workday pills Sunday-first (`S M T W T F S`) in both surfaces and anchored the `.pace-tick` divider at the end of today's segment (between **Mon** and **Tue** on Monday).
- **Accurate `CTX` Bucketing Across Model Switches (v0.2.3)**: Replaced in-place per-turn reconciliation in `context-engine.ts` with stateless raw-window projection and persistent per-model base offsets, eliminating the `System & Extensions` ratchet across Plan/Execute model switches and preventing false implicit compactions.
- **Full Card for Untouched 100% Pools (v0.2.2)**: Keeps the full iOS card layout and weekly bar when a pool has no `resetTime` yet in both the MCP App and floating widget.
- **Chronological Weekday Pacing (v0.2.1)**: Keeps weekdays in left-to-right chronological order in both **Remain** and **Used** modes and includes today on post-reset same-weekday cycles.
- **Live Context (`CTX`) & Active Model Card (v0.2.0)**: Displays the active Antigravity model (with 10 dedicated model icons and color-matched ring palettes), context usage percentage and `used / limit` ratio, 4-segment breakdown (**Conversation Messages**, **Agent Replies**, **Tool Calls**, **System & Extensions**), cache hit rate, compaction savings, and a collapsible **Details** section (`skills`, `MCP` count, session cache rate, and top 5 tools). Reads local transcripts and read-only SQLite metadata with zero extra runtime dependencies.
- **5-Hour Live Countdown & Exhausted State**: Live ticking `5h` reset timer next to the 5-hour bar; exhausted `0%` limits display a muted grey bar, `—`, and clock `—`.
- **Critical Warnings & Quick Toggle**: Turns red when quota drops below `10%` remaining (`> 90%` used) or context reaches `>= 90%`. Click the `% left` / `% used` readout on any card to toggle modes.
- **Streamlined Settings & Toolbar**: Settings drawer simplified to work days and a sleek weekly **Reserve** slider (`0–50%`, default `0%`). Expanded floating toolbar cleaned up (`⋮⋮` drag grip, `^`, `Remain | Used`, `↻`, `⚙`, pin `Agy`/`All`, `×`).
- **Minimal MCP Context Footprint**: Only `open_usage_gauge` (empty input schema) is exposed to the model; `save_config`, `get_usage_state`, and `toggle_floating_gauge` are app-only UI tools (`visibility: ['app']`).

## Screenshots

![Usage Gauge Pane](assets/screenshots/usage-gauge-pane.png)

| Floating Pill | Floating Expanded |
| --- | --- |
| ![Floating Widget Pill](assets/screenshots/floating-pill.png) | ![Floating Widget Expanded](assets/screenshots/floating-expanded.png) |

## Terminal

```bash
npm install
npm run build:server
./bin/usage-gauge
```

With Node.js on `PATH`, the command refreshes quota each time it runs and shows remaining percentages, reset times, and weekly pacing. It labels cached values with their capture time and marks missing buckets as unavailable. A quota whose reset has passed is shown as historical, without pacing. If no measured quota is available, it reports the failure on stderr and exits with status `1` instead of showing sample data. Pass `--json` (`./bin/usage-gauge --json`) to print the structured gauge payload as JSON, and `--cached` (`./bin/usage-gauge --cached`) to read the saved snapshot without triggering a live refresh (combines with `--json`). No MCP server or plugin installation is required. Without Bash, run `node dist/src/cli/usage-gauge.js` after building.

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

### 1. Install with the CLI · macOS and Linux

```bash
agy plugin install https://github.com/ctm6100/antigravity-usage-gauge
```

Restart Antigravity. In the conversation’s Overview panel, open **Plugins → Usage Gauge** to launch it in the side panel. If the plugin is disabled, run `agy plugin enable agy-usage-gauge` and restart the app.

### 2. Ask your Antigravity agent · macOS and Linux

Copy this into an Antigravity conversation and approve the terminal command when prompted.

```text
Install Usage Gauge by running agy plugin install https://github.com/ctm6100/antigravity-usage-gauge, then tell me where to open its panel.
```

### 3. Install from local clone (development)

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
unavailable, not zero. Dedicated Argon and Carbon pools reported in the quota summary are
displayed separately; pacing is currently available only for the shared Gemini and Claude & GPT pools.
The interface shows cached data first, then refreshes it in the background. Both Remain and Used
modes run chronologically from left to right. Now and
Reset markers show their local time within each included day. Now advances automatically;
on excluded dates, both markers are pinned to the nearest working-day boundary.
Weekly quota fill is scaled to the part of the timeline before reset.
When multiple Antigravity instances are running, discovery selects a responsive local
instance; account-specific history isolation is not yet supported.

## Active Context (`CTX`) Card

The CTX card reads the active conversation locally from Antigravity's transcript logs (`transcript_full.jsonl` / `transcript.jsonl`) and read-only SQLite conversation metadata (using Node 22's built-in `node:sqlite`), with fallback to `antigravity_state.pbtxt` and the lightweight `PreInvocation` hook marker (`active-conversation.json`). No prompt text, tool arguments, or tool outputs are persisted by the hook. When expanded, both the Usage Gauge panel and the floating widget poll cached context changes every 5 seconds gated by `etag` (zero extra quota network requests).

## Surfaces

1. **Inline Chat Card**: Call `open_usage_gauge` in chat to render the interactive gauge inline.
2. **Aux Pane**: Open **Usage Gauge** from the side/aux pane entrypoint.
3. **Global Full-Page**: Open **Usage Gauge** from the global plugin entrypoint for full-screen pacing and configuration.
4. **Floating Widget**: Native always-on-top Tauri pill/card overlay (see [Floating widget](#floating-widget)).

## Floating widget

The floating widget is an optional native Tauri v2 overlay that stays compact as a pill and expands into full pacing cards.

```bash
npm run build:floating
./bin/usage-gauge-floating
```

- **Build**: `npm run build:floating` requires a Rust toolchain (`cargo`) and runs `build:server`, `build:floating:ui`, and `cargo build --release --manifest-path floating/src-tauri/Cargo.toml`.
- **Terminal launch**: `./bin/usage-gauge-floating` forwards arguments such as `--data_dir=...` to the binary. Set `USAGE_GAUGE_FLOATING_BIN` to override binary discovery.
- **Usage Gauge pane toggle**: Click the floating toggle button in the **Usage Gauge** pane to open or close the widget via the app-only MCP tool `toggle_floating_gauge`. The launcher tracks the running process in `<dataDir>/floating.pid`.
- **Controls**: Defaults to the `7d` (weekly) limit in the pill (`7d` / `5h` toggle persisted in local storage), auto-collapses the `⋮⋮` drag grip and `×` close button after `0.75s` idle (expands back on `0.3s` hover), shows an alert-only **Nano Banana** status dot on Gemini's avatar (hidden when Ready), detects the screen work area to expand **upward** when placed near the bottom edge, click the pill to expand into the **CTX** + pacing cards + single-row **Nano Banana** footer (collapse via `^`), switch between **Remain** and **Used** (or click `% left` / `% used` on a card), open `⚙` for **Work days**, **Weekly usage reserve** (`0–50%`, default `0%`), **5h usage reserve** (`0–50%`, default `0%`), and **Nano Banana status** (`Show` / `Hide`), toggle the pin button (`Agy` / `All`) for Antigravity-only (default) vs. all-apps always-on-top mode, and auto-refresh quotas every 60 seconds (plus 5s cached context, Nano Banana, and theme polling).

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
