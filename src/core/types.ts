import type { QuotaWindow } from './quota-buckets.js';

export type PoolId = 'gemini' | 'claude';

export type ColorMode = 'remaining' | 'used';

export interface UsageConfig {
  /** Days of week considered work days (0 = Sun .. 6 = Sat). Default [1,2,3,4,5]. */
  workDays: number[];
  /** Workday start hour (0..23). Default 9. */
  workStartHour: number;
  /** Workday end hour (1..24). Default 18. */
  workEndHour: number;
  /** Whether to prorate today's remaining work hours. Default false. */
  prorateToday: boolean;
  /** Gauge color mode. Default 'remaining'. */
  colorMode: ColorMode;
  /** Reserve percentage (0..50) kept untouched. Default 0. */
  reservePct: number;
  /** Local dates (YYYY-MM-DD) excluded from work days. Default []. */
  holidays: string[];
}

export interface PoolSnapshot {
  id: PoolId;
  name: string;
  /** Weekly quota remaining (0..100). */
  weeklyLeft: number;
  /** ISO timestamp when weekly quota resets. */
  resetAt?: string;
  /** 5-hour quota remaining (0..100). */
  fiveHourLeft: number;
  /** Optional ISO timestamp when 5-hour quota resets. */
  fiveHourResetAt?: string;
  /** ISO timestamp when this snapshot was captured. */
  capturedAt: string;
  /** Capture times for measured buckets; absent entries are not measurements. */
  bucketCapturedAt?: Partial<Record<QuotaWindow, string>>;
}

export interface UsageState {
  config: UsageConfig;
  pools: Record<PoolId, PoolSnapshot>;
}

export interface DaySegment {
  /** Day offset relative to today (0 = today, negative = past, positive = future). */
  offset: number;
  /** Local date string YYYY-MM-DD. */
  dateStr: string;
  /** Day of week (0 = Sun .. 6 = Sat). */
  dow: number;
  /** Short label e.g. "Mon 12/08". */
  label: string;
  isPast: boolean;
  isToday: boolean;
  isResetDay: boolean;
  isWorkDay: boolean;
  isHoliday: boolean;
  /** Remaining work-day weight in [0, 1] for this day. */
  weight: number;
}

export interface PoolTimeline {
  pool: PoolSnapshot;
  resetDaysLeft: number;
  resetHoursLeft: number;
  resetText: string;
  cycleRange: string;
  activeDays: DaySegment[];
  segmentCount: number;
  workDayUnitsLeft: number;
  expectedRemainingPct: number;
  expectedUsedPct: number;
  delta: number;
  usableLeft: number;
  safePerWorkDay: number;
  todayBudget: number;
  fiveHourResetText: string;
}

export interface HistoryEntry {
  timestamp: string;
  geminiWeeklyLeft?: number;
  claudeWeeklyLeft?: number;
  geminiFiveHourLeft?: number;
  claudeFiveHourLeft?: number;
}

export interface StructuredGaugePayload {
  now: string;
  config: UsageConfig;
  timelines: Record<PoolId, PoolTimeline>;
  history: HistoryEntry[];
  source?: 'live' | 'partial' | 'cached';
  lastSyncedAt?: string;
  freshBuckets?: Partial<Record<PoolId, QuotaWindow[]>>;
}
