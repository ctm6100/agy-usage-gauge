import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computePoolTimeline,
  computeStructuredPayload,
  createSnapshotFromCountdown,
} from '../src/core/pacing.js';
import { DEFAULT_CONFIG } from '../src/core/store.js';
import type { UsageConfig } from '../src/core/types.js';

describe('createSnapshotFromCountdown', () => {
  it('creates a snapshot with resetAt offset by days and hours', () => {
    const now = new Date(2026, 11, 7, 10, 0, 0); // Mon Dec 7, 2026 10:00 local
    const snap = createSnapshotFromCountdown('gemini', 'Gemini', 54, 3, 2, 100, now);
    assert.equal(snap.id, 'gemini');
    assert.equal(snap.name, 'Gemini');
    assert.equal(snap.weeklyLeft, 54);
    assert.equal(snap.fiveHourLeft, 100);
    const expectedReset = new Date(now.getTime() + (3 * 24 + 2) * 3600 * 1000).toISOString();
    assert.equal(snap.resetAt, expectedReset);
    assert.equal(snap.capturedAt, now.toISOString());
  });

  it('clamps percentages to [0, 100]', () => {
    const snap = createSnapshotFromCountdown('claude', 'Claude & GPT', 150, 1, 0, -10);
    assert.equal(snap.weeklyLeft, 100);
    assert.equal(snap.fiveHourLeft, 0);
  });
});

describe('computePoolTimeline', () => {
  it('computes 7-day cycle workdays, expected remaining, and delta', () => {
    // Wed Dec 9, 2026 12:00 local; reset on Fri Dec 11, 2026 16:00 local (2d 4h)
    const now = new Date(2026, 11, 9, 12, 0, 0);
    const resetAt = new Date(2026, 11, 11, 16, 0, 0);
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 60,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };

    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.equal(timeline.resetDaysLeft, 2);
    assert.equal(timeline.resetHoursLeft, 4);
    assert.equal(timeline.resetText, 'Fri 16:00');
    // 7-day cycle: Dec 5 (Sat) .. Dec 11 (Fri)
    // Workdays (Mon-Fri): Dec 7 (Mon, past), Dec 8 (Tue, past), Dec 9 (Wed, today), Dec 10 (Thu), Dec 11 (Fri)
    assert.equal(timeline.segmentCount, 5);
    assert.equal(timeline.workDayUnitsLeft, 3);
    assert.equal(timeline.expectedRemainingPct, 60);
    assert.equal(timeline.expectedUsedPct, 40);
    assert.equal(timeline.usableLeft, 60);
    assert.equal(timeline.delta, 0);
    assert.equal(timeline.safePerWorkDay, 20);
    assert.equal(timeline.todayBudget, 20);
  });

  it('excludes holidays from active workdays', () => {
    const now = new Date(2026, 11, 9, 12, 0, 0); // Wed
    const resetAt = new Date(2026, 11, 11, 16, 0, 0); // Fri
    const pool = {
      id: 'claude' as const,
      name: 'Claude & GPT',
      weeklyLeft: 50,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 80,
      capturedAt: now.toISOString(),
    };
    const config: UsageConfig = {
      ...DEFAULT_CONFIG,
      holidays: ['2026-12-10'], // Thu is a holiday
    };

    const timeline = computePoolTimeline(pool, config, now);
    assert.equal(timeline.segmentCount, 4); // Mon, Tue, Wed, Fri
    assert.equal(timeline.workDayUnitsLeft, 2); // Wed, Fri
    assert.equal(timeline.expectedRemainingPct, 50);
    assert.equal(timeline.safePerWorkDay, 25);
  });

  it('prorates today when prorateToday is enabled', () => {
    // Wed Dec 9, 2026 13:30 local; workStartHour=9, workEndHour=18 (9h span, 4.5h left = 0.5)
    const now = new Date(2026, 11, 9, 13, 30, 0);
    const resetAt = new Date(2026, 11, 11, 16, 0, 0);
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 50,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const config: UsageConfig = {
      ...DEFAULT_CONFIG,
      prorateToday: true,
    };

    const timeline = computePoolTimeline(pool, config, now);
    assert.equal(timeline.workDayUnitsLeft, 2.5); // 0.5 (Wed) + 1 (Thu) + 1 (Fri)
    assert.equal(timeline.safePerWorkDay, 20); // 50 / 2.5
    assert.equal(timeline.todayBudget, 10); // 20 * 0.5
  });

  it('subtracts reservePct from usableLeft', () => {
    const now = new Date(2026, 11, 9, 12, 0, 0);
    const resetAt = new Date(2026, 11, 11, 16, 0, 0);
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 40,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const config: UsageConfig = {
      ...DEFAULT_CONFIG,
      reservePct: 10,
    };

    const timeline = computePoolTimeline(pool, config, now);
    assert.equal(timeline.usableLeft, 30);
    assert.equal(timeline.safePerWorkDay, 10);
  });

  it('computes structured payload for both pools', () => {
    const now = new Date(2026, 11, 9, 12, 0, 0);
    const payload = computeStructuredPayload(
      {
        config: DEFAULT_CONFIG,
        pools: {
          gemini: createSnapshotFromCountdown('gemini', 'Gemini', 54, 3, 1, 100, now),
          claude: createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 4, 100, now),
        },
      },
      [],
      now,
    );
    assert.equal(payload.now, now.toISOString());
    assert.equal(payload.timelines.gemini.pool.weeklyLeft, 54);
    assert.equal(payload.timelines.claude.pool.weeklyLeft, 42);
  });
});
