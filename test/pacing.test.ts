import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computePoolTimeline,
  computeStructuredPayload,
  createSnapshotFromCountdown,
  updateTimelineClock,
} from '../src/core/pacing.js';
import { DEFAULT_CONFIG } from '../src/core/store.js';
import type { UsageConfig } from '../src/core/types.js';
import { renderPoolCard } from '../src/ui/pool-cards.js';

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
    assert.ok(timeline);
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
    assert.equal(timeline.todayPositionPct, 50);
    assert.ok(Math.abs(timeline.resetPositionPct - (280 / 3)) < 1e-8);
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
    assert.ok(timeline);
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
    assert.ok(timeline);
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
    assert.ok(timeline);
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
    assert.equal(payload.timelines.gemini?.pool.weeklyLeft, 54);
    assert.equal(payload.timelines.claude?.pool.weeklyLeft, 42);
  });

  it('places excluded-day markers at workday boundaries', () => {
    const now = new Date(2026, 11, 12, 12, 0); // Saturday
    const reset = new Date(2026, 11, 13, 14, 22); // Sunday
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 50, 1, 0, 40, now);
    pool.resetAt = reset.toISOString();
    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    assert.equal(timeline.todayPositionPct, 100);
    assert.equal(timeline.resetPositionPct, 100);
    assert.equal(timeline.todayText, '12:00');
    assert.equal(timeline.resetText, 'Sun 14:22');
    const later = computePoolTimeline(pool, DEFAULT_CONFIG, new Date(2026, 11, 12, 21, 0));
    assert.equal(later?.todayPositionPct, timeline.todayPositionPct);
  });

  it('positions Now and Claude reset using the full local day', () => {
    const now = new Date(2026, 11, 10, 21, 33);
    const reset = new Date(2026, 11, 14, 17, 17);
    const pool = createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 0, 100, now);
    pool.resetAt = reset.toISOString();
    const config = { ...DEFAULT_CONFIG, workDays: [1, 2, 3, 4, 5, 6] };
    const timeline = computePoolTimeline(pool, config, now);
    assert.ok(timeline);
    assert.ok(Math.abs(timeline.todayPositionPct - ((2 + 1293 / 1440) / 6 * 100)) < 1e-8);
    assert.ok(Math.abs(timeline.resetPositionPct - ((5 + 1037 / 1440) / 6 * 100)) < 1e-8);
    const later = computePoolTimeline(pool, config, new Date(2026, 11, 10, 22, 33));
    assert.ok(later);
    assert.ok(Math.abs(later.todayPositionPct - timeline.todayPositionPct - (100 / 144)) < 1e-8);
  });

  it('advances cached timeline clocks without changing quota or source', () => {
    const now = new Date(2026, 11, 9, 12, 0);
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 50, 2, 4, 70, now);
    const payload = {
      ...computeStructuredPayload({ config: DEFAULT_CONFIG, pools: { gemini: pool, claude: { ...pool, id: 'claude' } } }, [], now),
      source: 'cached' as const,
    };
    const updated = updateTimelineClock(payload, new Date(2026, 11, 9, 13, 0));
    assert.equal(updated.timelines.gemini?.todayText, '13:00');
    assert.ok(updated.timelines.gemini!.todayPositionPct > payload.timelines.gemini!.todayPositionPct);
    assert.equal(updated.pools.gemini.weeklyLeft, 50);
    assert.equal(updated.source, 'cached');
  });

  it('keeps chronological day order and marker positions in both remain and used modes', () => {
    const now = new Date(2026, 11, 9, 12, 0);
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 50, 2, 4, 70, now);
    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    const remaining = renderPoolCard('gemini', pool, timeline, 'remaining', { now: now.toISOString() });
    const used = renderPoolCard('gemini', pool, timeline, 'used', { now: now.toISOString() });
    const labels = (html: string) => [...html.matchAll(/class="week-day-label[^"]*"[^>]*>([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.deepEqual(labels(remaining), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.deepEqual(labels(used), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.match(remaining, new RegExp(`class="time-tick today" style="left: ${timeline.todayPositionPct}%;"`));
    assert.match(remaining, new RegExp(`class="time-tick reset" style="left: ${timeline.resetPositionPct}%;"`));
    assert.match(used, new RegExp(`class="time-tick reset" style="left: ${timeline.resetPositionPct}%;"`));
    assert.ok(remaining.indexOf('today-badge') > remaining.indexOf('week-bar-wrap'));
    assert.ok(remaining.includes('<span class="tl-dot today"></span>Now</span>'));
    assert.ok(remaining.includes('Reset Fri 16:00'));
  });

  it('limits weekly fill to the pre-reset interval in both display modes', () => {
    const now = new Date(2026, 11, 10, 21, 33);
    const pool = createSnapshotFromCountdown('claude', 'Claude & GPT', 50, 4, 0, 100, now);
    pool.resetAt = new Date(2026, 11, 14, 17, 17).toISOString();
    const timeline = computePoolTimeline(pool, { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] }, now);
    assert.ok(timeline);
    const clip = (html: string) => {
      const match = html.match(/class="week-bar-fill claude(?: is-critical)?" style="clip-path: inset\(0 ([\d.]+)% 0 ([\d.]+)%/);
      assert.ok(match);
      return { left: Number(match[2]), right: 100 - Number(match[1]) };
    };
    for (const left of [0, 50, 100]) {
      const current = { ...pool, weeklyLeft: left };
      const remaining = clip(renderPoolCard('claude', current, timeline, 'remaining', { now: now.toISOString() }));
      const used = clip(renderPoolCard('claude', current, timeline, 'used', { now: now.toISOString() }));
      const expectedLeft = timeline.resetPositionPct * (100 - left) / 100;
      assert.ok(Math.abs(remaining.right - timeline.resetPositionPct) < 1e-8);
      assert.ok(Math.abs(remaining.left - expectedLeft) < 1e-8);
      assert.ok(Math.abs((remaining.right - remaining.left) - timeline.resetPositionPct * left / 100) < 1e-8);
      assert.ok(Math.abs(used.right - timeline.resetPositionPct) < 1e-8);
      assert.ok(Math.abs(used.left - expectedLeft) < 1e-8);
      assert.ok(Math.abs((used.right - used.left) - timeline.resetPositionPct * left / 100) < 1e-8);
    }
  });

  it('includes today on post-reset same-weekday cycles when today is a workday', () => {
    const now = new Date(2026, 11, 20, 14, 32); // Sun Dec 20
    const resetAt = new Date(2026, 11, 27, 14, 22); // Sun Dec 27 (resetDayOffset = 7)
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 100, 7, 0, 78, now);
    pool.resetAt = resetAt.toISOString();

    const allDays = computePoolTimeline(pool, { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] }, now);
    assert.ok(allDays);
    assert.deepEqual(allDays.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.equal(allDays.activeDays[0].isToday, true);
    assert.equal(allDays.activeDays[7].isResetDay, true);
    assert.ok(allDays.todayPositionPct > 0 && allDays.todayPositionPct < 12.5);
    assert.ok(allDays.resetPositionPct > 87.5 && allDays.resetPositionPct < 100);

    const rendered = renderPoolCard('gemini', pool, allDays, 'remaining', { now: now.toISOString() });
    const labels = [...rendered.matchAll(/class="week-day-label[^"]*"[^>]*>([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.deepEqual(labels, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);

    const weekdaysOnly = computePoolTimeline(pool, { ...DEFAULT_CONFIG, workDays: [1, 2, 3, 4, 5] }, now);
    assert.ok(weekdaysOnly);
    assert.deepEqual(weekdaysOnly.activeDays.map((d) => d.label.slice(0, 3)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
  });

  it('renders full iOS card when weekly resetAt is missing on a fresh 100% pool', () => {
    const now = new Date(2026, 11, 21, 19, 56);
    const pool = {
      id: 'claude' as const,
      name: 'Claude & GPT',
      weeklyLeft: 100,
      resetAt: null,
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const html = renderPoolCard('claude', pool, null, 'remaining', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
    });
    assert.ok(html.includes('avatar-ring claude'));
    assert.ok(html.includes('five-hour-track'));
    assert.ok(html.includes('weekly-pct-num">100%'));
    assert.ok(html.includes('week-bar-fill claude'));
    assert.ok(html.includes('Ready · starts on first use'));
    assert.ok(!html.includes('Reset unavailable'));
  });

  it('renders weekly and 5h reserve overlays and ticks when reserves are positive', () => {
    const now = new Date(2026, 11, 21, 14, 0);
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 70, 3, 0, 80, now);
    const timeline = computePoolTimeline(pool, { ...DEFAULT_CONFIG, reservePct: 20, fiveHourReservePct: 15 }, now);
    assert.ok(timeline);

    const htmlZero = renderPoolCard('gemini', pool, timeline, 'remaining', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
      config: { reservePct: 0, fiveHourReservePct: 0 },
    });
    assert.ok(!htmlZero.includes('week-bar-reserve'));
    assert.ok(!htmlZero.includes('reserve-tick'));
    assert.ok(!htmlZero.includes('five-hour-reserve'));

    const htmlReserved = renderPoolCard('gemini', pool, timeline, 'used', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
      config: { reservePct: 20, fiveHourReservePct: 15 },
    });
    assert.ok(htmlReserved.includes('week-bar-reserve'));
    assert.ok(htmlReserved.includes('reserve-tick'));
    assert.ok(htmlReserved.includes('five-hour-reserve'));
    assert.ok(htmlReserved.includes('five-hour-reserve-tick'));
  });

  it('places pace-tick at the end of today (between Mon and Tue on Monday)', () => {
    const now = new Date(2026, 11, 21, 22, 0); // Mon Dec 21, 2026
    const resetAt = new Date(2026, 11, 27, 14, 22); // Sun Dec 27, 2026
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 68,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 88,
      capturedAt: now.toISOString(),
    };
    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    assert.deepEqual(timeline.activeDays.map((d) => d.label.slice(0, 3)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

    const html = renderPoolCard('gemini', pool, timeline, 'used', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
    });
    assert.ok(html.includes('class="pace-tick" style="left: 20%;"'));
  });

  it('hides the 5h countdown timer when 5h quota is 100% full', () => {
    const now = new Date(2026, 11, 22, 11, 14);
    const futureReset = new Date(now.getTime() + 4 * 3_600_000 + 59 * 60_000 + 54_000).toISOString();
    const fullPool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 80,
      resetAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
      fiveHourLeft: 100,
      fiveHourResetAt: futureReset,
      capturedAt: now.toISOString(),
    };
    const status = {
      now: now.toISOString(),
      source: 'live' as const,
      poolSources: { gemini: 'live' as const, claude: 'live' as const },
    };

    const fullHtml = renderPoolCard('gemini', fullPool, null, 'remaining', status);
    assert.ok(fullHtml.includes('five-hour-timer is-empty'));
    assert.ok(!fullHtml.includes('data-five-hour-reset='));

    const usedHtml = renderPoolCard('gemini', { ...fullPool, fiveHourLeft: 95 }, null, 'remaining', status);
    assert.ok(usedHtml.includes(`data-five-hour-reset="${futureReset}"`));
  });
});
