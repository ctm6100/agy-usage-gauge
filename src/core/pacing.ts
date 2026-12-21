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
    fiveHourResetAt: undefined,
    capturedAt: now.toISOString(),
  };
}

export function computePoolTimeline(
  pool: PoolSnapshot,
  config: UsageConfig,
  now: Date = new Date(),
): PoolTimeline | null {
  if (pool.weeklyLeft === null || !pool.resetAt || !Number.isFinite(Date.parse(pool.resetAt))) {
    return null;
  }
  const resetDate = new Date(pool.resetAt);
  const msLeft = Math.max(0, resetDate.getTime() - now.getTime());
  const totalHoursLeft = Math.floor(msLeft / (1000 * 60 * 60));
  const resetDaysLeft = Math.floor(totalHoursLeft / 24);
  const resetHoursLeft = totalHoursLeft % 24;
  const resetText = formatDayTime(resetDate);

  let fiveHourResetText = '';
  if (pool.fiveHourResetAt) {
    const fhDate = new Date(pool.fiveHourResetAt);
    fiveHourResetText = `${pad2(fhDate.getHours())}:${pad2(fhDate.getMinutes())}`;
  }

  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const resetMidnight = new Date(resetDate.getFullYear(), resetDate.getMonth(), resetDate.getDate());
  const resetDayOffset = Math.round((resetMidnight.getTime() - todayMidnight.getTime()) / 86_400_000);

  const cycleStartOffset = Math.min(0, resetDayOffset - 6);
  const cycleStartDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + cycleStartOffset);
  const cycleRange = `${formatShortDate(cycleStartDate)} - ${formatShortDate(resetDate)}`;

  const workDaySet = new Set(config.workDays);
  const holidaySet = new Set(config.holidays);

  const activeDays: DaySegment[] = [];
  for (let offset = cycleStartOffset; offset <= resetDayOffset; offset++) {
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
  const positionFor = (date: Date): number => {
    if (!activeDays.length) return 0;
    const dateStr = formatLocalDate(date);
    const before = activeDays.filter((day) => day.dateStr < dateStr).length;
    const included = activeDays.some((day) => day.dateStr === dateStr);
    const seconds = date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds() + date.getMilliseconds() / 1000;
    const fraction = included ? seconds / 86_400 : 0;
    return ((before + fraction) / activeDays.length) * 100;
  };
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
    todayText: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    todayPositionPct: positionFor(now),
    resetPositionPct: positionFor(resetDate),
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

export function updateTimelineClock(payload: StructuredGaugePayload, now: Date = new Date()): StructuredGaugePayload {
  return {
    ...payload,
    now: now.toISOString(),
    timelines: {
      gemini: computePoolTimeline(payload.pools.gemini, payload.config, now),
      claude: computePoolTimeline(payload.pools.claude, payload.config, now),
    },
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
    pools: state.pools,
    dedicatedPools: state.dedicatedPools ?? [],
    timelines: {
      gemini: computePoolTimeline(state.pools.gemini, state.config, now),
      claude: computePoolTimeline(state.pools.claude, state.config, now),
    },
    history,
  };
}
