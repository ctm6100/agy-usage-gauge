import { LocalSnapshotProvider } from './provider.js';
import { callLs, discoverLsEndpoint, makeEndpoint } from './ls-discovery.js';
import type { UsageStore } from './store.js';
import type { DedicatedPoolSnapshot, PoolId, PoolSnapshot, StructuredGaugePayload } from './types.js';

type QuotaPatch = Partial<Record<PoolId, Partial<PoolSnapshot>>> & {
  dedicatedPools?: DedicatedPoolSnapshot[];
};

interface RawBucket {
  bucketId?: unknown;
  window?: unknown;
  remainingFraction?: unknown;
  resetTime?: unknown;
  displayName?: unknown;
  disabled?: unknown;
}

interface RawGroup {
  displayName?: unknown;
  buckets?: unknown;
}

export interface LiveQuotaOptions {
  address?: string;
  csrfToken?: string;
  timeoutMs?: number;
  now?: Date;
  fetchImpl?: typeof fetch;
  daemonDirs?: string[];
  processDiscovery?: boolean;
}

function clampPctFromFraction(fraction: unknown): number | null {
  const value = typeof fraction === 'number' ? fraction :
    typeof fraction === 'string' && fraction.trim() ? Number(fraction) : NaN;
  if (!Number.isFinite(value)) {
    return null;
  }
  const pct = Math.round(value * 1000) / 10;
  return Math.max(0, Math.min(100, pct));
}

function parseValidIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  return new Date(parsed).toISOString();
}

export function parseQuotaSummaryResponse(
  json: unknown,
  now: Date = new Date(),
): QuotaPatch {
  if (!json || typeof json !== 'object') {
    return {};
  }

  const response = (json as { response?: unknown }).response ?? json;
  if (!response || typeof response !== 'object') {
    return {};
  }

  const data = response as { groups?: unknown; buckets?: unknown };
  const groups = Array.isArray(data.groups) ? data.groups :
    Array.isArray(data.buckets) ? [{ buckets: data.buckets }] : null;
  if (!groups) {
    return {};
  }

  const capturedAt = now.toISOString();
  const result: Partial<Record<PoolId, Partial<PoolSnapshot>>> = {};
  const dedicated = new Map<DedicatedPoolSnapshot['id'], DedicatedPoolSnapshot>();

  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const group = rawGroup as RawGroup;
    const displayName = typeof group.displayName === 'string' ? group.displayName : '';
    const buckets = Array.isArray(group.buckets) ? (group.buckets as RawBucket[]) : [];
    if (buckets.length === 0) continue;

    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const identity = `${String(bucket.bucketId ?? '')} ${String(bucket.displayName ?? '')} ${displayName}`;
      const dedicatedId = /carbon/i.test(identity) ? 'carbon' : /argon/i.test(identity) ? 'argon' : null;
      const poolId: PoolId | null = /(?:\b3p\b|claude|gpt)/i.test(identity) ? 'claude' :
        /gemini/i.test(identity) ? 'gemini' : null;
      if (!poolId && !dedicatedId) continue;
      const resetAt = parseValidIso(bucket.resetTime);
      let pct = clampPctFromFraction(bucket.remainingFraction);
      if (bucket.disabled === true) pct = 0;
      else if (bucket.remainingFraction == null && resetAt && Date.parse(resetAt) > now.getTime()) pct = 0;
      if (pct === null) continue;
      const label = `${String(bucket.window ?? '')} ${String(bucket.bucketId ?? '')} ${String(bucket.displayName ?? '')}`;
      const fiveHour = /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/i.test(label) ||
        (!/week|(?:^|[-_\s])7d(?:$|[-_\s])/i.test(label) && !!resetAt &&
          Date.parse(resetAt) <= now.getTime() + 6 * 3600_000);
      const values = fiveHour
        ? { fiveHourLeft: pct, fiveHourResetAt: resetAt }
        : { weeklyLeft: pct, resetAt: resetAt ?? null };
      if (dedicatedId) {
        const previous = dedicated.get(dedicatedId) ?? {
          id: dedicatedId, name: dedicatedId === 'argon' ? 'Gemini Argon' : 'Gemini Carbon',
          capturedAt, weeklyLeft: null, resetAt: null, fiveHourLeft: null, fiveHourResetAt: undefined,
        };
        dedicated.set(dedicatedId, { ...previous, ...values });
      } else if (poolId) {
        const previous = result[poolId] ?? { capturedAt, weeklyLeft: null, resetAt: null, fiveHourLeft: null, fiveHourResetAt: undefined };
        result[poolId] = { ...previous, ...values };
      }
    }
  }

  return { ...result, dedicatedPools: [...dedicated.values()] };
}

export async function fetchLiveQuotaSummary(
  opts?: LiveQuotaOptions,
): Promise<QuotaPatch | null> {
  try {
    const address = (opts?.address ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
    const csrfToken = (opts?.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    const explicit = opts?.address !== undefined || opts?.csrfToken !== undefined || !!address || !!csrfToken;
    const endpoint = explicit
      ? makeEndpoint(address, csrfToken)
      : await discoverLsEndpoint({ daemonDirs: opts?.daemonDirs, processDiscovery: opts?.processDiscovery, timeoutMs: Math.min(opts?.timeoutMs ?? 800, 800), fetchImpl: opts?.fetchImpl });
    if (!endpoint) {
      console.error('[agy-usage-gauge] Antigravity language server unavailable');
      return null;
    }
    const json = await callLs(endpoint, 'RetrieveUserQuotaSummary', { forceRefresh: true }, opts?.timeoutMs ?? 2500, opts?.fetchImpl);
    const result = parseQuotaSummaryResponse(json, opts?.now ?? new Date());
    if (!result.gemini && !result.claude && !result.dedicatedPools?.length) {
      console.error('[agy-usage-gauge] Quota response contained no supported quota buckets');
      return null;
    }
    return result;
  } catch (error) {
    console.error(`[agy-usage-gauge] Live quota unavailable: ${(error as Error).message}`);
    return null;
  }
}

export class HybridLiveProvider extends LocalSnapshotProvider {
  constructor(
    store: UsageStore,
    private readonly liveOptions?: Omit<LiveQuotaOptions, 'now'>,
  ) {
    super(store);
  }

  getCachedPayload(now: Date = new Date()): StructuredGaugePayload {
    const payload = this.getPayload(now);
    const gemini = payload.pools.gemini.capturedAt ? 'cached' : 'unavailable';
    const claude = payload.pools.claude.capturedAt ? 'cached' : 'unavailable';
    return { ...payload, source: gemini === 'unavailable' && claude === 'unavailable' && payload.dedicatedPools.length === 0 ? 'unavailable' : 'cached', poolSources: { gemini, claude } };
  }

  async refreshFromLive(now: Date = new Date()): Promise<StructuredGaugePayload> {
    const patch = await fetchLiveQuotaSummary({ ...this.liveOptions, now });
    if (patch && (patch.gemini || patch.claude || patch.dedicatedPools?.length)) {
      this.updateLiveSnapshot(patch, now, patch.dedicatedPools ?? []);
      const payload = this.getPayload(now);
      return { ...payload, source: 'live', lastSyncedAt: now.toISOString(), poolSources: {
        gemini: patch.gemini ? 'live' : payload.pools.gemini.capturedAt ? 'cached' : 'unavailable',
        claude: patch.claude ? 'live' : payload.pools.claude.capturedAt ? 'cached' : 'unavailable',
      } };
    }

    return this.getCachedPayload(now);
  }
}
