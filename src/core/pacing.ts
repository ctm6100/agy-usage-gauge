import type {
  DaySegment,
  HistoryEntry,
  PoolId,
  PoolSnapshot,
  PoolTimeline,
  StructuredGaugePayload,
  UsageConfig,
  UsageState,
} from './types.js';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatDayTime(d: Date): string {
  return `${DAY_NAMES[d.getDay()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatShortDate(d: Date): string {
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function createSnapshotFromCountdown(
  id: PoolId,
  name: string,
  weeklyLeft: number,
  resetDays: number,
  resetHours: number,
  fiveHourLeft: number,
  now: Date = new Date(),
): PoolSnapshot {
  const msOffset = Math.max(0, (resetDays * 24 + resetHours) * 60 * 60 * 1000);
  const resetAt = new Date(now.getTime() + msOffset).toISOString();
  return {
    id,
    name,
    weeklyLeft: clampPct(weeklyLeft),
    resetAt,
    fiveHourLeft: clampPct(fiveHourLeft),
    capturedAt: now.toISOString(),
  };
}

export function computePoolTimeline(
  pool: PoolSnapshot,
  config: UsageConfig,
  now: Date = new Date(),
): PoolTimeline {
  const resetDate = pool.resetAt ? new Date(pool.resetAt) : undefined;
  const resetKnown = resetDate !== undefined && Number.isFinite(resetDate.getTime());
  const msLeft = resetKnown ? Math.max(0, resetDate.getTime() - now.getTime()) : 0;
  const totalHoursLeft = Math.floor(msLeft / (1000 * 60 * 60));
  const resetDaysLeft = Math.floor(totalHoursLeft / 24);
  const resetHoursLeft = totalHoursLeft % 24;
  const resetText = resetKnown ? formatDayTime(resetDate) : '';

  let fiveHourResetText = '';
  if (pool.fiveHourResetAt) {
    const fhDate = new Date(pool.fiveHourResetAt);
    fiveHourResetText = `${pad2(fhDate.getHours())}:${pad2(fhDate.getMinutes())}`;
  }

  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const resetMidnight = resetKnown
    ? new Date(resetDate.getFullYear(), resetDate.getMonth(), resetDate.getDate())
    : undefined;
  const resetDayOffset = resetMidnight
    ? Math.round((resetMidnight.getTime() - todayMidnight.getTime()) / 86_400_000) : -1;

  const cycleStartOffset = resetDayOffset - 6;
  const cycleStartDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + cycleStartOffset);
  const cycleRange = resetKnown ? `${formatShortDate(cycleStartDate)} - ${formatShortDate(resetDate)}` : '';

  const workDaySet = new Set(config.workDays);
  const holidaySet = new Set(config.holidays);

  const activeDays: DaySegment[] = [];
  for (let offset = cycleStartOffset; resetKnown && offset <= resetDayOffset; offset++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const dateStr = formatLocalDate(d);
    const dow = d.getDay();
    const isPast = offset < 0;
    const isToday = offset === 0;
    const isResetDay = offset === resetDayOffset;
    const isHoliday = holidaySet.has(dateStr);
    const isWorkDay = workDaySet.has(dow) && !isHoliday;

    if (!isWorkDay) {
      continue;
    }

    let weight = 0;
    if (!isPast) {
      if (isToday && config.prorateToday) {
        const currentHour = now.getHours() + now.getMinutes() / 60;
        const span = Math.max(1, config.workEndHour - config.workStartHour);
        const remainingHours = Math.max(
          0,
          Math.min(span, config.workEndHour - Math.max(currentHour, config.workStartHour)),
        );
        weight = remainingHours / span;
      } else {
        weight = 1;
      }
    }

    activeDays.push({
      offset,
      dateStr,
      dow,
      label: `${DAY_NAMES[dow]} ${formatShortDate(d)}`,
      isPast,
      isToday,
      isResetDay,
      isWorkDay,
      isHoliday,
      weight,
    });
  }

  const segmentCount = Math.max(1, activeDays.length);
  const workDayUnitsLeft = activeDays.reduce((sum, seg) => sum + seg.weight, 0);
  const expectedRemainingPct = (workDayUnitsLeft / segmentCount) * 100;
  const expectedUsedPct = 100 - expectedRemainingPct;

  const usableLeft = Math.max(0, pool.weeklyLeft - config.reservePct);
  const safePerWorkDay = workDayUnitsLeft > 0 ? usableLeft / workDayUnitsLeft : usableLeft;
  const delta = usableLeft - expectedRemainingPct;

  const todaySeg = activeDays.find((seg) => seg.isToday);
  const todayBudget = todaySeg ? safePerWorkDay * todaySeg.weight : 0;

  return {
    pool,
    resetDaysLeft,
    resetHoursLeft,
    resetText,
    cycleRange,
    activeDays,
    segmentCount,
    workDayUnitsLeft,
    expectedRemainingPct,
    expectedUsedPct,
    delta,
    usableLeft,
    safePerWorkDay,
    todayBudget,
    fiveHourResetText,
  };
}

export function computeStructuredPayload(
  state: UsageState,
  history: HistoryEntry[],
  now: Date = new Date(),
): StructuredGaugePayload {
  return {
    now: now.toISOString(),
    config: state.config,
    timelines: {
      gemini: computePoolTimeline(state.pools.gemini, state.config, now),
      claude: computePoolTimeline(state.pools.claude, state.config, now),
    },
    history,
  };
}
