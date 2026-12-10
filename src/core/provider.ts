import { computeStructuredPayload } from './pacing.js';
import type { UsageStore } from './store.js';
import type {
  PoolId,
  DedicatedPoolSnapshot,
  PoolSnapshot,
  StructuredGaugePayload,
  UsageConfig,
  UsageState,
} from './types.js';

export interface UsageProvider {
  getState(): UsageState;
  updateSnapshot(patch: Partial<Record<PoolId, Partial<PoolSnapshot>>>): UsageState;
  saveConfig(patch: Partial<UsageConfig>): UsageConfig;
  getPayload(now?: Date): StructuredGaugePayload;
}

export class LocalSnapshotProvider implements UsageProvider {
  constructor(private readonly store: UsageStore) {}

  getState(): UsageState {
    return this.store.getState();
  }

  updateSnapshot(patch: Partial<Record<PoolId, Partial<PoolSnapshot>>>): UsageState {
    return this.store.updatePools(patch);
  }

  updateLiveSnapshot(patch: Partial<Record<PoolId, Partial<PoolSnapshot>>>, now: Date, dedicatedPools: DedicatedPoolSnapshot[]): UsageState {
    return this.store.updatePools(patch, now, dedicatedPools);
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
