---
name: usage-gauge
description: Update and inspect Gemini and Claude & GPT weekly quota pacing, working-day budgets, and 5-hour limits from View Usage screenshots or user questions.
---

# Usage Gauge

Use this skill when the user pastes a **View Usage** screenshot or asks about their remaining quota, working-day budget, or pacing.

## Workflow

1. **Open the gauge**:
   - Call `open_usage_gauge` to open the interactive Usage Gauge UI and inspect live quota, pacing, working-day budgets, and 5-hour limits.
2. **Or interpret a View Usage screenshot**:
   - If the user pastes a **View Usage** screenshot, read **Gemini** and **Claude & GPT** `weeklyLeft` (`% left`), reset countdown (`resetDays`, `resetHours`), and `fiveHourLeft` (`% left`), and point out that manual overrides can also be entered in the gauge's settings drawer.
3. **Respond concisely**:
   - Summarize weekly `% left`, reset countdown, safe-per-workday budget, and whether each pool is ahead or behind pace.
