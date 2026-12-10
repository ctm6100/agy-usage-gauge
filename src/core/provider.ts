import { computeStructuredPayload } from './pacing.js';
import type { QuotaPatch } from './quota-buckets.js';
import type { UsageStore } from './store.js';
import type {
  StructuredGaugePayload,
  UsageConfig,
  UsageState,
} from './types.js';

export interface UsageProvider {
  getState(): UsageState;
  updateSnapshot(patch: QuotaPatch, now?: Date): UsageState;
  saveConfig(patch: Partial<UsageConfig>): UsageConfig;
  getPayload(now?: Date): StructuredGaugePayload;
}

export class LocalSnapshotProvider implements UsageProvider {
  constructor(private readonly store: UsageStore) {}

  getState(): UsageState {
    return this.store.getState();
  }

  updateSnapshot(patch: QuotaPatch, now?: Date): UsageState {
    return this.store.updatePools(patch, now);
  }

  saveConfig(patch: Partial<UsageConfig>): UsageConfig {
    return this.store.saveConfig(patch);
  }

  getPayload(now: Date = new Date()): StructuredGaugePayload {
    const state = this.store.getState();
    const history = this.store.getHistory();
    return computeStructuredPayload(state, history, now);
  }
}
