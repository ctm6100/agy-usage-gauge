import type { DedicatedPoolSnapshot, PoolId, PoolSnapshot } from './types.js';

export const POOL_IDS = ['gemini', 'claude'] as const;
export const QUOTA_WINDOWS = ['weekly', 'fiveHour'] as const;
export type QuotaWindow = (typeof QUOTA_WINDOWS)[number];
export type QuotaPatch = Partial<Record<PoolId, Partial<PoolSnapshot>>> & {
  dedicatedPools?: DedicatedPoolSnapshot[];
};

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
  const dedicated = new Map<DedicatedPoolSnapshot['id'], DedicatedPoolSnapshot>();
  const capturedAt = now.toISOString();
  for (const rawGroup of groups) {
    const group = record(rawGroup);
    if (!group || !Array.isArray(group.buckets) || isDisabled(group)) continue;
    const isCli = schema === 'cli';
    const groupName: unknown = isCli ? group.name : group.displayName;
    const lsPool = !isCli ? group.buckets
      .map((entry) => knownBucket(record(entry)?.bucketId)?.[0]).find(Boolean) : undefined;

    for (const rawBucket of group.buckets) {
      const bucket = record(rawBucket);
      if (!bucket || (isCli && isDisabled(bucket))) continue;
      const known = knownBucket(isCli ? bucket.id : bucket.bucketId);
      const bucketName = [isCli ? bucket.id : bucket.bucketId, isCli ? bucket.name : bucket.displayName]
        .filter((value): value is string => typeof value === 'string').join(' ');
      const identity = `${bucketName} ${typeof groupName === 'string' ? groupName : ''}`;
      const dedicatedId = /\bcarbon\b/i.test(identity) ? 'carbon' : /\bargon\b/i.test(identity) ? 'argon' : undefined;
      const pool = known?.[0] ?? (!isCli
        ? sharedPool(bucketName) ?? sharedPool(identity) ?? lsPool : undefined);
      if (!pool && !dedicatedId) continue;

      const resetAt = isoTimestamp(isCli ? bucket.reset_time : bucket.resetTime);
      if (resetAt && Date.parse(resetAt) <= now.getTime()) continue;
      const rawFraction = isCli ? bucket.remaining_fraction : bucket.remainingFraction;
      // The language server uses protobuf defaults and also reports disabled buckets as exhausted.
      const fraction = !isCli && (isDisabled(bucket) || (rawFraction == null && resetAt)) ? 0 :
        !isCli && typeof rawFraction === 'string' && rawFraction.trim() ? Number(rawFraction) : rawFraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction)) continue;
      if (isCli && (fraction < 0 || fraction > 1)) continue;

      const label = `${typeof bucket.window === 'string' ? bucket.window : ''} ${bucketName}`;
      const window = known?.[1] ?? (
        /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/i.test(label) ? 'fiveHour' :
        /week|(?:^|[-_\s])7d(?:$|[-_\s])/i.test(label) ? 'weekly' :
        !isCli ? (resetAt && Date.parse(resetAt) <= now.getTime() + 6 * 3600_000 ? 'fiveHour' : 'weekly') :
        undefined
      );
      if (!window) continue;
      const key = `${dedicatedId ?? pool}-${window}`;
      const clamped = Math.max(0, Math.min(1, fraction));
      const previous = limiting.get(key);
      const fields = BUCKET_FIELDS[window];
      const dedicatedPatch: DedicatedPoolSnapshot | undefined = dedicatedId ? dedicated.get(dedicatedId) ?? {
        id: dedicatedId, name: dedicatedId === 'argon' ? 'Gemini Argon' : 'Gemini Carbon',
        capturedAt, weeklyLeft: null, resetAt: null, fiveHourLeft: null,
      } : undefined;
      const sharedPatch: Partial<PoolSnapshot> | undefined = !dedicatedPatch && pool
        ? result[pool] ?? (isCli ? { capturedAt } : { capturedAt, weeklyLeft: null, resetAt: null, fiveHourLeft: null })
        : undefined;
      const patch = dedicatedPatch ?? sharedPatch;
      if (!patch) continue;
      if (previous !== undefined && (previous < clamped ||
        (previous === clamped && (patch[fields.reset] || !resetAt)))) continue;

      limiting.set(key, clamped);
      patch[fields.remaining] = Math.round(clamped * 1000) / 10;
      if (window === 'weekly') {
        if (resetAt || !isCli || dedicatedPatch) patch.resetAt = resetAt ?? null;
        else if (sharedPatch) delete sharedPatch.resetAt;
      } else if (resetAt) patch.fiveHourResetAt = resetAt;
      else delete patch.fiveHourResetAt;
      if (dedicatedPatch) {
        dedicated.set(dedicatedPatch.id, dedicatedPatch);
      } else if (pool && sharedPatch) {
        result[pool] = sharedPatch;
      }
    }
  }
  if (dedicated.size) result.dedicatedPools = [...dedicated.values()];
  return result;
}

function sharedPool(name: string): PoolId | undefined {
  return /(?:\b3p\b|claude|gpt)/i.test(name) ? 'claude' : /gemini/i.test(name) ? 'gemini' : undefined;
}

function knownBucket(id: unknown) {
  return typeof id === 'string' && Object.hasOwn(BUCKET_IDS, id)
    ? BUCKET_IDS[id as keyof typeof BUCKET_IDS] : undefined;
}

function isDisabled(entry: Record<string, unknown>): boolean {
  return entry.disabled === true || entry.is_disabled === true || entry.enabled === false;
}
