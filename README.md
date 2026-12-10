# Antigravity Usage Gauge (`agy-usage-gauge`)

Track **Gemini** and **Claude & GPT** weekly quota pacing, working-day budgets, and 5-hour limits inside Antigravity.

## Build

```bash
npm install
npm run build
```

## Install Plugin

```bash
./scripts/install-plugin.sh
```

This builds the server and UI, creates `~/.gemini/config/plugins`, and symlinks `agy-usage-gauge` to this repository.

## Surfaces

1. **Inline Chat Card**: Call `open_usage_gauge` or `update_usage_snapshot` in chat to render the interactive gauge inline.
2. **Aux Pane**: Open **Usage Gauge** from the side/aux pane entrypoint.
3. **Global Full-Page**: Open **Usage Gauge** from the global plugin entrypoint for full-screen pacing and configuration.
