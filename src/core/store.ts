import fs from 'node:fs';
import path from 'node:path';
import type { DedicatedPoolSnapshot, HistoryEntry, PoolId, PoolSnapshot, UsageConfig, UsageState } from './types.js';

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
      gemini: { id: 'gemini', name: 'Gemini', weeklyLeft: null, resetAt: null, fiveHourLeft: null, capturedAt: '' },
      claude: { id: 'claude', name: 'Claude & GPT', weeklyLeft: null, resetAt: null, fiveHourLeft: null, capturedAt: '' },
    },
  };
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
    return {
      config,
      pools: saved.pools,
      dedicatedPools: Array.isArray(saved.dedicatedPools) ? saved.dedicatedPools : [],
    };
  }

  updatePools(
    updates: Partial<Record<PoolId, Partial<PoolSnapshot>>>,
    now: Date = new Date(),
    dedicatedPools?: DedicatedPoolSnapshot[],
  ): UsageState {
    const state = this.getState();
    for (const id of ['gemini', 'claude'] as const) {
      const patch = updates[id];
      if (!patch) continue;
      state.pools[id] = {
        ...state.pools[id],
        ...patch,
        id,
        capturedAt: patch.capturedAt ?? now.toISOString(),
      };
    }
    if (dedicatedPools) state.dedicatedPools = dedicatedPools;
    atomicWriteJson(this.statePath, state);

    const history = this.getHistory();
    history.push({
      timestamp: now.toISOString(),
      geminiWeeklyLeft: state.pools.gemini.weeklyLeft,
      claudeWeeklyLeft: state.pools.claude.weeklyLeft,
      geminiFiveHourLeft: state.pools.gemini.fiveHourLeft,
      claudeFiveHourLeft: state.pools.claude.fiveHourLeft,
    });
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
