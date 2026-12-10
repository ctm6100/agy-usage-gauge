import fs from 'node:fs';
import path from 'node:path';
import { createSnapshotFromCountdown } from './pacing.js';
import {
  BUCKET_FIELDS, isoTimestamp, POOL_IDS, QUOTA_WINDOWS, quotaPercent,
  type QuotaPatch,
} from './quota-buckets.js';
import type { HistoryEntry, PoolSnapshot, UsageConfig, UsageState } from './types.js';

const MAX_HISTORY_ENTRIES = 200;

export const DEFAULT_CONFIG: UsageConfig = {
  workDays: [1, 2, 3, 4, 5],
  workStartHour: 9,
  workEndHour: 18,
  prorateToday: false,
  colorMode: 'remaining',
  reservePct: 0,
  holidays: [],
};

export function createDefaultState(now: Date = new Date()): UsageState {
  return {
    config: { ...DEFAULT_CONFIG, workDays: [...DEFAULT_CONFIG.workDays], holidays: [] },
    pools: {
      gemini: { ...createSnapshotFromCountdown('gemini', 'Gemini', 54, 3, 1, 100, now), bucketCapturedAt: {} },
      claude: { ...createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 4, 100, now), bucketCapturedAt: {} },
    },
  };
}

function withBucketCaptures(pool: PoolSnapshot, sample: PoolSnapshot): PoolSnapshot {
  const bucketCapturedAt: NonNullable<PoolSnapshot['bucketCapturedAt']> = {};
  for (const window of QUOTA_WINDOWS) {
    const { remaining, reset } = BUCKET_FIELDS[window];
    if (!quotaPercent(pool[remaining])) continue;
    let capturedAt = isoTimestamp(pool.bucketCapturedAt?.[window]);
    if (!pool.bucketCapturedAt &&
      (pool[remaining] !== sample[remaining] || (window === 'fiveHour' && isoTimestamp(pool[reset])))) {
      // Legacy state had a pool-wide clock and no way to distinguish unchanged samples.
      capturedAt = isoTimestamp(pool.capturedAt);
    }
    if (capturedAt) bucketCapturedAt[window] = capturedAt;
  }
  return { ...pool, bucketCapturedAt };
}

export function sanitizeConfig(
  patch: Partial<UsageConfig>,
  base: UsageConfig = DEFAULT_CONFIG,
): UsageConfig {
  const rawWorkDays = Array.isArray(patch.workDays) ? patch.workDays : base.workDays;
  const validWorkDays = Array.from(
    new Set(rawWorkDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)),
  ).sort((a, b) => a - b);
  const workDays = validWorkDays.length > 0 ? validWorkDays : [...base.workDays];

  let workStartHour =
    typeof patch.workStartHour === 'number' && Number.isFinite(patch.workStartHour)
      ? Math.floor(patch.workStartHour)
      : base.workStartHour;
  let workEndHour =
    typeof patch.workEndHour === 'number' && Number.isFinite(patch.workEndHour)
      ? Math.floor(patch.workEndHour)
      : base.workEndHour;

  workStartHour = Math.max(0, Math.min(23, workStartHour));
  workEndHour = Math.max(1, Math.min(24, workEndHour));
  if (workStartHour >= workEndHour) {
    workStartHour = base.workStartHour;
    workEndHour = base.workEndHour;
  }

  const prorateToday =
    typeof patch.prorateToday === 'boolean' ? patch.prorateToday : base.prorateToday;

  const colorMode =
    patch.colorMode === 'remaining' || patch.colorMode === 'used'
      ? patch.colorMode
      : base.colorMode;

  const rawReserve =
    typeof patch.reservePct === 'number' && Number.isFinite(patch.reservePct)
      ? patch.reservePct
      : base.reservePct;
  const reservePct = Math.max(0, Math.min(50, rawReserve));

  const rawHolidays = Array.isArray(patch.holidays) ? patch.holidays : base.holidays;
  const holidays = Array.from(
    new Set(rawHolidays.filter((h) => typeof h === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h))),
  ).sort();

  return {
    workDays,
    workStartHour,
    workEndHour,
    prorateToday,
    colorMode,
    reservePct,
    holidays,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonOrNull<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export class UsageStore {
  readonly dataDir: string;
  private readonly configPath: string;
  private readonly statePath: string;
  private readonly historyPath: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.configPath = path.join(dataDir, 'config.json');
    this.statePath = path.join(dataDir, 'state.json');
    this.historyPath = path.join(dataDir, 'history.json');
  }

  getConfig(): UsageConfig {
    const saved = readJsonOrNull<Partial<UsageConfig>>(this.configPath);
    if (!saved) {
      return sanitizeConfig({}, DEFAULT_CONFIG);
    }
    return sanitizeConfig(saved, DEFAULT_CONFIG);
  }

  saveConfig(patch: Partial<UsageConfig>): UsageConfig {
    const current = this.getConfig();
    const next = sanitizeConfig(patch, current);
    atomicWriteJson(this.configPath, next);

    const state = this.getState();
    state.config = next;
    atomicWriteJson(this.statePath, state);
    return next;
  }

  getState(): UsageState {
    const config = this.getConfig();
    const saved = readJsonOrNull<UsageState>(this.statePath);
    if (!saved || !saved.pools?.gemini || !saved.pools?.claude) {
      const defaults = createDefaultState();
      defaults.config = config;
      atomicWriteJson(this.statePath, defaults);
      return defaults;
    }
    const samples = createDefaultState().pools;
    return {
      config,
      pools: {
        gemini: withBucketCaptures(saved.pools.gemini, samples.gemini),
        claude: withBucketCaptures(saved.pools.claude, samples.claude),
      },
    };
  }

  updatePools(
    updates: QuotaPatch,
    now: Date = new Date(),
  ): UsageState {
    const state = this.getState();
    const historyEntry: HistoryEntry = { timestamp: now.toISOString() };
    const historyFields = {
      gemini: { weekly: 'geminiWeeklyLeft', fiveHour: 'geminiFiveHourLeft' },
      claude: { weekly: 'claudeWeeklyLeft', fiveHour: 'claudeFiveHourLeft' },
    } as const;
    let updated = false;
    for (const id of POOL_IDS) {
      const patch = updates[id];
      if (!patch) continue;
      const pool = state.pools[id];
      const capturedAt = isoTimestamp(patch.capturedAt) ?? now.toISOString();
      const bucketCapturedAt = (pool.bucketCapturedAt ??= {});
      for (const window of QUOTA_WINDOWS) {
        const { remaining, reset } = BUCKET_FIELDS[window];
        const value = patch[remaining];
        if (!quotaPercent(value)) continue;
        pool[remaining] = value;
        const resetAt = isoTimestamp(patch[reset]);
        if (resetAt) pool[reset] = resetAt;
        else delete pool[reset];
        bucketCapturedAt[window] = capturedAt;
        pool.capturedAt = capturedAt;
        if (patch.name) pool.name = patch.name;
        historyEntry[historyFields[id][window]] = value;
        updated = true;
      }
    }
    if (!updated) return state;
    atomicWriteJson(this.statePath, state);

    const history = this.getHistory();
    history.push(historyEntry);
    const trimmed =
      history.length > MAX_HISTORY_ENTRIES
        ? history.slice(history.length - MAX_HISTORY_ENTRIES)
        : history;
    atomicWriteJson(this.historyPath, trimmed);

    return state;
  }

  getHistory(): HistoryEntry[] {
    const saved = readJsonOrNull<HistoryEntry[]>(this.historyPath);
    return Array.isArray(saved) ? saved : [];
  }
}
