---
name: usage-gauge
description: Update and inspect Gemini and Claude & GPT weekly quota pacing, working-day budgets, and 5-hour limits from View Usage screenshots or user questions.
---

# Usage Gauge

Use this skill when the user pastes a **View Usage** screenshot or asks about their remaining quota, working-day budget, or pacing.

## Workflow

1. **Sync live quota from terminal (when asked to sync/refresh in chat)**:
   - Antigravity exposes `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` in agent terminal shells (though not inside plugin MCP subprocesses).
   - Run `curl -sS -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary" -H "Content-Type: application/json" -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" -d '{}'` to read `gemini-weekly`, `gemini-5h`, `3p-weekly`, and `3p-5h`, then call `update_usage_snapshot` with those values.
2. **Or extract values from a View Usage screenshot**:
   - For **Gemini** and **Claude & GPT**, extract:
     - `weeklyLeft`: weekly `% left` (0–100)
     - `resetDays`: days until weekly reset (>= 0)
     - `resetHours`: hours until weekly reset (>= 0)
     - `fiveHourLeft`: 5-hour `% left` (0–100)
   - Call `update_usage_snapshot` with the extracted `gemini` and/or `claude` objects.
3. **Or open the gauge**:
   - If the user just wants to view or configure their gauge, call `open_usage_gauge`.
4. **Respond concisely**:
   - Summarize weekly `% left`, reset countdown, safe-per-workday budget, and whether each pool is ahead or behind pace.
