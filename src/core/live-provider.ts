import { LocalSnapshotProvider } from './provider.js';
import { BUCKET_FIELDS, POOL_IDS, QUOTA_WINDOWS, quotaPercent } from './quota-buckets.js';
import { fetchQuota, resolveQuotaSource, type QuotaRefreshOptions } from './quota-source.js';
import type { UsageStore } from './store.js';
import type { StructuredGaugePayload } from './types.js';

export { fetchLiveQuotaSummary, parseQuotaSummaryResponse, type LiveQuotaOptions } from './quota-source.js';

export class HybridLiveProvider extends LocalSnapshotProvider {
  private readonly liveOptions: Omit<QuotaRefreshOptions, 'now'>;

  constructor(store: UsageStore, liveOptions: Omit<QuotaRefreshOptions, 'now'> = {}) {
    super(store);
    this.liveOptions = { ...liveOptions, source: liveOptions.source ?? resolveQuotaSource() };
  }

  async refreshFromLive(now = new Date()): Promise<StructuredGaugePayload> {
    const patch = await fetchQuota({ ...this.liveOptions, now });
    if (!patch) return { ...this.getPayload(now), source: 'cached' };

    this.updateSnapshot(patch, now);
    const freshBuckets: NonNullable<StructuredGaugePayload['freshBuckets']> = {};
    let freshCount = 0;
    for (const pool of POOL_IDS) {
      const windows = QUOTA_WINDOWS.filter((window) =>
        quotaPercent(patch[pool]?.[BUCKET_FIELDS[window].remaining]));
      if (windows.length) freshBuckets[pool] = windows;
      freshCount += windows.length;
    }
    return {
      ...this.getPayload(now),
      source: freshCount === POOL_IDS.length * QUOTA_WINDOWS.length ? 'live' : 'partial',
      lastSyncedAt: now.toISOString(),
      freshBuckets,
    };
  }
}
