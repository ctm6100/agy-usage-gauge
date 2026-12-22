import fs from 'node:fs';
import path from 'node:path';
import {
  BUCKET_FIELDS, isoTimestamp, POOL_IDS, QUOTA_WINDOWS, quotaPercent,
  type QuotaPatch,
} from './quota-buckets.js';
import type { DedicatedPoolSnapshot, HistoryEntry, PoolSnapshot, UsageConfig, UsageState } from './types.js';

const MAX_HISTORY_ENTRIES = 200;

export const DEFAULT_CONFIG: UsageConfig = {
  workDays: [1, 2, 3, 4, 5],
  workStartHour: 9,
  workEndHour: 18,
  prorateToday: false,
  colorMode: 'remaining',
  reservePct: 0,
  fiveHourReservePct: 0,
  showNanoBanana: true,
  holidays: [],
};

export function createDefaultState(): UsageState {
  return {
    config: { ...DEFAULT_CONFIG, workDays: [...DEFAULT_CONFIG.workDays], holidays: [] },
    pools: {
      gemini: { id: 'gemini', name: 'Gemini', weeklyLeft: null, resetAt: null, fiveHourLeft: null, capturedAt: '', bucketCapturedAt: {} },
      claude: { id: 'claude', name: 'Claude & GPT', weeklyLeft: null, resetAt: null, fiveHourLeft: null, capturedAt: '', bucketCapturedAt: {} },
    },
  };
}

type QuotaSnapshot = PoolSnapshot | DedicatedPoolSnapshot;

function withBucketCaptures<T extends QuotaSnapshot>(pool: T, legacySamples = false): T {
  const normalized = { ...pool };
  const bucketCapturedAt: NonNullable<PoolSnapshot['bucketCapturedAt']> = {};
  for (const window of QUOTA_WINDOWS) {
    const { remaining, reset } = BUCKET_FIELDS[window];
    const capturedAt = quotaPercent(pool[remaining]) &&
      (pool.bucketCapturedAt ? isoTimestamp(pool.bucketCapturedAt[window]) :
        legacySamples && (isLegacySample(pool) ||
          (window === 'fiveHour' && pool.fiveHourLeft === 100 && !pool.fiveHourResetAt))
          ? undefined : isoTimestamp(pool.capturedAt));
    if (capturedAt) {
      bucketCapturedAt[window] = capturedAt;
    } else {
      normalized[remaining] = null;
      if (reset === 'resetAt') normalized.resetAt = null;
      else delete normalized.fiveHourResetAt;
    }
  }
  normalized.bucketCapturedAt = bucketCapturedAt;
  normalized.capturedAt = Object.values(bucketCapturedAt).sort().at(-1) ?? '';
  return normalized;
}

function isLegacySample(pool: QuotaSnapshot): boolean {
  if (pool.id !== 'gemini' && pool.id !== 'claude') return false;
  // Old sample states had no bucket metadata; use their known values and, when available, reset offset.
  return !pool.bucketCapturedAt && pool.weeklyLeft === (pool.id === 'gemini' ? 54 : 42) &&
    pool.fiveHourLeft === 100 && !pool.fiveHourResetAt &&
    Date.parse(pool.resetAt ?? '') - Date.parse(pool.capturedAt) ===
      (pool.id === 'gemini' ? 73 : 100) * 3_600_000;
}

function applyBucketUpdate(
  pool: QuotaSnapshot, patch: Partial<QuotaSnapshot>, now: Date, window: keyof typeof BUCKET_FIELDS,
): number | undefined {
  const { remaining, reset } = BUCKET_FIELDS[window];
  const value = patch[remaining];
  if (!quotaPercent(value)) return undefined;
  const capturedAt = isoTimestamp(patch.capturedAt) ?? now.toISOString();
  if ((pool.bucketCapturedAt?.[window] ?? '') > capturedAt) return undefined;
  pool[remaining] = value;
  const resetAt = isoTimestamp(patch[reset]);
  if (reset === 'resetAt') pool.resetAt = resetAt ?? null;
  else if (resetAt) pool.fiveHourResetAt = resetAt;
  else delete pool.fiveHourResetAt;
  (pool.bucketCapturedAt ??= {})[window] = capturedAt;
  if (capturedAt > pool.capturedAt) pool.capturedAt = capturedAt;
  if (patch.name) pool.name = patch.name;
  return value;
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

  const rawFiveHourReserve =
    typeof patch.fiveHourReservePct === 'number' && Number.isFinite(patch.fiveHourReservePct)
      ? patch.fiveHourReservePct
      : base.fiveHourReservePct;
  const fiveHourReservePct = Math.max(0, Math.min(50, rawFiveHourReserve));

  const showNanoBanana =
    typeof patch.showNanoBanana === 'boolean' ? patch.showNanoBanana : base.showNanoBanana;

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
    fiveHourReservePct,
    showNanoBanana,
    holidays,
  };
}

let atomicWriteSeq = 0;

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`;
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

  getDataDir(): string {
    return this.dataDir;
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
    const legacySamples = POOL_IDS.some((id) => isLegacySample(saved.pools[id]));
    return {
      config,
      pools: {
        gemini: withBucketCaptures(saved.pools.gemini, legacySamples),
        claude: withBucketCaptures(saved.pools.claude, legacySamples),
      },
      dedicatedPools: Array.isArray(saved.dedicatedPools) ? saved.dedicatedPools
        .filter((pool) => pool?.id === 'argon' || pool?.id === 'carbon').map((pool) => withBucketCaptures(pool)) : [],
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
      for (const window of QUOTA_WINDOWS) {
        const value = applyBucketUpdate(pool, patch, now, window);
        if (value === undefined) continue;
        historyEntry[historyFields[id][window]] = value;
        updated = true;
      }
    }
    for (const patch of updates.dedicatedPools ?? []) {
      const pools = (state.dedicatedPools ??= []);
      let pool = pools.find(({ id }) => id === patch.id);
      if (!pool) {
        pool = { id: patch.id, name: patch.name, capturedAt: '', weeklyLeft: null, resetAt: null, fiveHourLeft: null };
        pools.push(pool);
      }
      for (const window of QUOTA_WINDOWS) {
        if (applyBucketUpdate(pool, patch, now, window) !== undefined) updated = true;
      }
    }
    if (!updated) return state;
    atomicWriteJson(this.statePath, state);

    if (Object.keys(historyEntry).length === 1) return state;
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
