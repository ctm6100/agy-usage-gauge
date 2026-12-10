import type { PoolId, PoolSnapshot } from './types.js';

export const POOL_IDS = ['gemini', 'claude'] as const;
export const QUOTA_WINDOWS = ['weekly', 'fiveHour'] as const;
export type QuotaWindow = (typeof QUOTA_WINDOWS)[number];
export type QuotaPatch = Partial<Record<PoolId, Partial<PoolSnapshot>>>;

export const BUCKET_FIELDS = {
  weekly: { remaining: 'weeklyLeft', reset: 'resetAt' },
  fiveHour: { remaining: 'fiveHourLeft', reset: 'fiveHourResetAt' },
} as const;

const BUCKET_IDS = {
  'gemini-weekly': ['gemini', 'weekly'],
  'gemini-5h': ['gemini', 'fiveHour'],
  '3p-weekly': ['claude', 'weekly'],
  '3p-5h': ['claude', 'fiveHour'],
} as const;

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function quotaPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function isoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match) return undefined;
  const calendarDay = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (calendarDay.getUTCDate() !== Number(match[3])) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function parseQuotaGroups(
  groups: unknown,
  now: Date,
  schema: 'cli' | 'language-server',
): QuotaPatch {
  const result: QuotaPatch = {};
  if (!Array.isArray(groups)) return result;

  const limiting = new Map<string, number>();
  const capturedAt = now.toISOString();
  for (const rawGroup of groups) {
    const group = record(rawGroup);
    if (!group || !Array.isArray(group.buckets) || isDisabled(group)) continue;
    const name = typeof group.displayName === 'string' ? group.displayName : '';
    const lsPool = schema === 'language-server'
      ? group.buckets.map((entry) => knownBucket(record(entry)?.bucketId)?.[0]).find(Boolean) ??
        (/gemini/i.test(name) ? 'gemini' : /claude|gpt/i.test(name) ? 'claude' : undefined)
      : undefined;

    for (const rawBucket of group.buckets) {
      const bucket = record(rawBucket);
      if (!bucket || isDisabled(bucket)) continue;
      const isCli = schema === 'cli';
      const known = knownBucket(isCli ? bucket.id : bucket.bucketId);
      const pool = known?.[0] ?? lsPool;
      const window = known?.[1] ?? (bucket.window === 'weekly'
        ? 'weekly' : bucket.window === '5h' ? 'fiveHour' : undefined);
      if (!pool || !window) continue;

      const fraction = isCli ? bucket.remaining_fraction : bucket.remainingFraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction)) continue;
      if (isCli && (fraction < 0 || fraction > 1)) continue;
      const resetAt = isoTimestamp(isCli ? bucket.reset_time : bucket.resetTime);
      if (resetAt && Date.parse(resetAt) <= now.getTime()) continue;

      const key = `${pool}-${window}`;
      const clamped = Math.max(0, Math.min(1, fraction));
      const previous = limiting.get(key);
      const fields = BUCKET_FIELDS[window];
      const patch = result[pool] ?? { capturedAt };
      if (previous !== undefined && (previous < clamped ||
        (previous === clamped && (patch[fields.reset] || !resetAt)))) continue;

      limiting.set(key, clamped);
      patch[fields.remaining] = Math.round(clamped * 1000) / 10;
      if (resetAt) patch[fields.reset] = resetAt;
      else delete patch[fields.reset];
      result[pool] = patch;
    }
  }
  return result;
}

function knownBucket(id: unknown) {
  return typeof id === 'string' && Object.hasOwn(BUCKET_IDS, id)
    ? BUCKET_IDS[id as keyof typeof BUCKET_IDS] : undefined;
}

function isDisabled(entry: Record<string, unknown>): boolean {
  return entry.disabled === true || entry.is_disabled === true || entry.enabled === false;
}
