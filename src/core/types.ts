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
  /** Weekly reserve percentage (0..50) kept untouched. Default 0. */
  reservePct: number;
  /** 5-hour reserve percentage (0..50) kept untouched. Default 0. */
  fiveHourReservePct: number;
  /** Whether to show Nano Banana status in the Gemini card and floating pill. Default true. */
  showNanoBanana: boolean;
  /** Local dates (YYYY-MM-DD) excluded from work days. Default []. */
  holidays: string[];
}

export interface PoolSnapshot {
  id: PoolId;
  name: string;
  /** Weekly quota remaining (0..100). */
  weeklyLeft: number | null;
  /** ISO timestamp when weekly quota resets. */
  resetAt: string | null;
  /** 5-hour quota remaining (0..100). */
  fiveHourLeft: number | null;
  /** Optional ISO timestamp when 5-hour quota resets. */
  fiveHourResetAt?: string;
  /** ISO timestamp when this snapshot was captured. */
  capturedAt: string;
  /** Capture times for measured buckets; absent entries are not measurements. */
  bucketCapturedAt?: Partial<Record<QuotaWindow, string>>;
}

export interface DedicatedPoolSnapshot {
  id: 'argon' | 'carbon';
  name: string;
  weeklyLeft: number | null;
  resetAt: string | null;
  fiveHourLeft: number | null;
  fiveHourResetAt?: string;
  capturedAt: string;
  bucketCapturedAt?: PoolSnapshot['bucketCapturedAt'];
}

export interface UsageState {
  config: UsageConfig;
  pools: Record<PoolId, PoolSnapshot>;
  dedicatedPools?: DedicatedPoolSnapshot[];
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
  todayText: string;
  /** Chronological position on the working-day bar, from 0 to 100. */
  todayPositionPct: number;
  resetPositionPct: number;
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
  geminiWeeklyLeft?: number | null;
  claudeWeeklyLeft?: number | null;
  geminiFiveHourLeft?: number | null;
  claudeFiveHourLeft?: number | null;
}

export type GaugeSource = 'live' | 'partial' | 'cached' | 'unavailable';

export interface HostThemeSnapshot {
  theme?: 'dark' | 'light';
  variables: Record<string, string>;
  updatedAt?: string;
}

export type ContextBucketKey = 'messages' | 'replies' | 'tools' | 'system';

export interface ContextBucket {
  tokens: number;
  pct: number;
}

export interface ContextToolEntry {
  name: string;
  tokens: number;
}

export interface ContextSummary {
  conversationId: string | null;
  available: boolean;
  isEmpty: boolean;
  updatedAt: number;
  usedTokens: number;
  contextLimit: number;
  usedPct: number;
  freeTokens: number;
  model: string;
  modelLabel: string;
  cacheHitRate: number;
  cacheReadTokens: number;
  sessionCacheRate: number;
  compactionCount: number;
  compactionSavedTokens: number;
  buckets: Record<ContextBucketKey, ContextBucket>;
  topTools: ContextToolEntry[];
  skillsCount: number;
  mcpCount: number;
  etag: string;
}

export type NanoBananaState =
  | 'ready'
  | 'quota_reached'
  | 'server_busy'
  | 'error'
  | 'blocked';

export interface NanoBananaStatus {
  state: NanoBananaState;
  model?: string;
  resetAt?: string;
  lastEventAt?: string;
  quotaScope?: 'image_bucket' | 'baseline';
  httpStatus?: number;
  errorCode?: string;
  detail?: string;
  recentCalls5h: number;
  etag: string;
}

export interface StructuredGaugePayload {
  now: string;
  config: UsageConfig;
  pools: Record<PoolId, PoolSnapshot>;
  dedicatedPools: DedicatedPoolSnapshot[];
  timelines: Record<PoolId, PoolTimeline | null>;
  history: HistoryEntry[];
  source?: GaugeSource;
  poolSources?: Record<PoolId, GaugeSource>;
  lastSyncedAt?: string;
  freshBuckets?: Partial<Record<PoolId | DedicatedPoolSnapshot['id'], QuotaWindow[]>>;
  context?: ContextSummary | null;
  nanoBanana?: NanoBananaStatus | null;
  hostTheme?: HostThemeSnapshot | null;
}
