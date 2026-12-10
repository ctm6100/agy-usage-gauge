import { LocalSnapshotProvider } from './provider.js';
import type { UsageStore } from './store.js';
import type { PoolId, PoolSnapshot, StructuredGaugePayload } from './types.js';

interface RawBucket {
  bucketId?: unknown;
  window?: unknown;
  remainingFraction?: unknown;
  resetTime?: unknown;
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
}

function clampPctFromFraction(fraction: unknown): number | null {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) {
    return null;
  }
  const pct = Math.round(fraction * 1000) / 10;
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
): Partial<Record<PoolId, Partial<PoolSnapshot>>> {
  if (!json || typeof json !== 'object') {
    return {};
  }

  const response = (json as { response?: unknown }).response;
  if (!response || typeof response !== 'object') {
    return {};
  }

  const groups = (response as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) {
    return {};
  }

  const capturedAt = now.toISOString();
  const result: Partial<Record<PoolId, Partial<PoolSnapshot>>> = {};

  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const group = rawGroup as RawGroup;
    const displayName = typeof group.displayName === 'string' ? group.displayName : '';
    const buckets = Array.isArray(group.buckets) ? (group.buckets as RawBucket[]) : [];
    if (buckets.length === 0) continue;

    const isGeminiGroup =
      buckets.some((b) => b.bucketId === 'gemini-weekly' || b.bucketId === 'gemini-5h') ||
      /gemini/i.test(displayName);
    const isClaudeGroup =
      buckets.some((b) => b.bucketId === '3p-weekly' || b.bucketId === '3p-5h') ||
      /claude|gpt/i.test(displayName);

    const poolId: PoolId | null = isGeminiGroup ? 'gemini' : isClaudeGroup ? 'claude' : null;
    if (!poolId) continue;

    const weeklyBucket = buckets.find(
      (b) =>
        b.bucketId === (poolId === 'gemini' ? 'gemini-weekly' : '3p-weekly') ||
        b.window === 'weekly',
    );
    const fiveHourBucket = buckets.find(
      (b) =>
        b.bucketId === (poolId === 'gemini' ? 'gemini-5h' : '3p-5h') ||
        b.window === '5h',
    );

    const patch: Partial<PoolSnapshot> = { capturedAt };
    let hasValue = false;

    if (weeklyBucket) {
      const weeklyLeft = clampPctFromFraction(weeklyBucket.remainingFraction);
      if (weeklyLeft !== null) {
        patch.weeklyLeft = weeklyLeft;
        hasValue = true;
      }
      const resetAt = parseValidIso(weeklyBucket.resetTime);
      if (resetAt) {
        patch.resetAt = resetAt;
      }
    }

    if (fiveHourBucket) {
      const fiveHourLeft = clampPctFromFraction(fiveHourBucket.remainingFraction);
      if (fiveHourLeft !== null) {
        patch.fiveHourLeft = fiveHourLeft;
        hasValue = true;
      }
      const fiveHourResetAt = parseValidIso(fiveHourBucket.resetTime);
      if (fiveHourResetAt) {
        patch.fiveHourResetAt = fiveHourResetAt;
      }
    }

    if (hasValue) {
      result[poolId] = patch;
    }
  }

  return result;
}

export async function fetchLiveQuotaSummary(
  opts?: LiveQuotaOptions,
): Promise<Partial<Record<PoolId, Partial<PoolSnapshot>>> | null> {
  const address = (opts?.address ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrfToken = (opts?.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();

  if (!address || !csrfToken) {
    return null;
  }

  try {
    const fetchFn = opts?.fetchImpl ?? fetch;
    const res = await fetchFn(
      `http://${address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrfToken,
        },
        body: '{}',
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 2500),
      },
    );

    if (!res.ok) {
      return null;
    }

    const json = (await res.json()) as unknown;
    return parseQuotaSummaryResponse(json, opts?.now ?? new Date());
  } catch {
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

  async refreshFromLive(now: Date = new Date()): Promise<StructuredGaugePayload> {
    const patch = await fetchLiveQuotaSummary({ ...this.liveOptions, now });
    if (patch && (patch.gemini || patch.claude)) {
      this.updateSnapshot(patch);
      return {
        ...this.getPayload(now),
        source: 'live',
        lastSyncedAt: now.toISOString(),
      };
    }

    return {
      ...this.getPayload(now),
      source: 'cached',
    };
  }
}
