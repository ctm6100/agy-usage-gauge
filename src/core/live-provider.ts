import path from 'node:path';
import { createContextEngine } from './context-engine.js';
import { readHostTheme } from './host-theme.js';
import { createNanoBananaTracker } from './nano-banana.js';
import { LocalSnapshotProvider } from './provider.js';
import { BUCKET_FIELDS, isoTimestamp, POOL_IDS, QUOTA_WINDOWS, quotaPercent } from './quota-buckets.js';
import { fetchQuota, resolveQuotaSource, type QuotaRefreshOptions } from './quota-source.js';
import type { UsageStore } from './store.js';
import type { ContextSummary, GaugeSource, NanoBananaStatus, PoolId, PoolSnapshot, StructuredGaugePayload } from './types.js';

export { fetchLiveQuotaSummary, parseQuotaSummaryResponse, type LiveQuotaOptions } from './quota-source.js';

export type HybridLiveProviderOptions = Omit<QuotaRefreshOptions, 'now'> & {
  contextReader?: () => ContextSummary | null;
  disableContext?: boolean;
  nanoBananaReader?: (now?: Date) => NanoBananaStatus | null;
  disableNanoBanana?: boolean;
};

export class HybridLiveProvider extends LocalSnapshotProvider {
  private readonly liveOptions: Omit<QuotaRefreshOptions, 'now'>;
  private readonly contextReader: (() => ContextSummary | null) | null;
  private readonly nanoBananaReader: ((now?: Date) => NanoBananaStatus | null) | null;
  private readonly dataDir: string;

  constructor(store: UsageStore, options: HybridLiveProviderOptions = {}) {
    super(store);
    this.dataDir = store.getDataDir();
    const { contextReader, disableContext, nanoBananaReader, disableNanoBanana, ...liveOptions } = options;
    this.liveOptions = { ...liveOptions, source: liveOptions.source ?? resolveQuotaSource() };
    if (disableContext) {
      this.contextReader = null;
    } else if (contextReader) {
      this.contextReader = contextReader;
    } else {
      const engine = createContextEngine({
        activeConversationPath: path.join(store.getDataDir(), 'active-conversation.json'),
      });
      this.contextReader = () => engine.readCurrent();
    }
    if (disableNanoBanana) {
      this.nanoBananaReader = null;
    } else if (nanoBananaReader) {
      this.nanoBananaReader = nanoBananaReader;
    } else {
      const tracker = createNanoBananaTracker();
      this.nanoBananaReader = (now?: Date) => tracker.readCurrent(now);
    }
  }

  private readContext(): ContextSummary | null {
    if (!this.contextReader) return null;
    try {
      return this.contextReader();
    } catch {
      return null;
    }
  }

  private readNanoBanana(now: Date): NanoBananaStatus | null {
    if (!this.nanoBananaReader) return null;
    try {
      return this.nanoBananaReader(now);
    } catch {
      return null;
    }
  }

  getCachedPayload(now = new Date()): StructuredGaugePayload {
    const payload = this.getPayload(now);
    const poolSources = {
      gemini: payload.pools.gemini.capturedAt ? 'cached' : 'unavailable',
      claude: payload.pools.claude.capturedAt ? 'cached' : 'unavailable',
    } as const;
    const hasData = POOL_IDS.some((id) => poolSources[id] === 'cached') ||
      payload.dedicatedPools.some((pool) => pool.capturedAt);
    return {
      ...payload,
      source: hasData ? 'cached' : 'unavailable',
      poolSources,
      context: this.readContext(),
      nanoBanana: this.readNanoBanana(now),
      hostTheme: readHostTheme(this.dataDir),
    };
  }

  async refreshFromLive(now = new Date()): Promise<StructuredGaugePayload> {
    const patch = await fetchQuota({ ...this.liveOptions, now });
    if (!patch) return this.getCachedPayload(now);

    this.updateSnapshot(patch, now);
    const payload = this.getCachedPayload(now);
    const freshBuckets: NonNullable<StructuredGaugePayload['freshBuckets']> = {};
    const poolSources: Record<PoolId, GaugeSource> = {
      gemini: payload.poolSources?.gemini ?? 'unavailable',
      claude: payload.poolSources?.claude ?? 'unavailable',
    };
    const freshWindows = (pool: Pick<PoolSnapshot, 'bucketCapturedAt'>, update?: Partial<Omit<PoolSnapshot, 'id'>>) =>
      QUOTA_WINDOWS.filter((window) => quotaPercent(update?.[BUCKET_FIELDS[window].remaining]) &&
        pool.bucketCapturedAt?.[window] === (isoTimestamp(update?.capturedAt) ?? now.toISOString()));
    for (const id of POOL_IDS) {
      const pool = payload.pools[id];
      const windows = freshWindows(pool, patch[id]);
      if (windows.length) {
        freshBuckets[id] = windows;
        poolSources[id] = Object.keys(pool.bucketCapturedAt ?? {}).length === windows.length ? 'live' : 'partial';
      }
    }
    for (const pool of payload.dedicatedPools) {
      const windows = freshWindows(pool, patch.dedicatedPools?.find(({ id }) => id === pool.id));
      if (windows.length) freshBuckets[pool.id] = windows;
    }
    if (!Object.keys(freshBuckets).length) return payload;
    const complete = POOL_IDS.every((id) => freshBuckets[id]?.length === QUOTA_WINDOWS.length) &&
      payload.dedicatedPools.every((pool) =>
        freshBuckets[pool.id]?.length === Object.keys(pool.bucketCapturedAt ?? {}).length);
    return {
      ...payload,
      source: complete ? 'live' : 'partial',
      lastSyncedAt: now.toISOString(),
      freshBuckets,
      poolSources,
    };
  }
}
