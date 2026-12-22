import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageStore, createDefaultState, sanitizeConfig } from '../src/core/store.js';
import { createSnapshotFromCountdown } from '../src/core/pacing.js';

describe('sanitizeConfig', () => {
  it('clamps reservePct, validates hours, and deduplicates holidays', () => {
    const cfg = sanitizeConfig({
      workDays: [5, 1, 1, 9, -1],
      workStartHour: 18,
      workEndHour: 9, // invalid: start >= end, falls back to base
      reservePct: 80,
      fiveHourReservePct: 75,
      holidays: ['2026-12-25', '2026-12-25', 'invalid-date', '2026-01-01'],
    });
    assert.deepEqual(cfg.workDays, [1, 5]);
    assert.equal(cfg.workStartHour, 9);
    assert.equal(cfg.workEndHour, 18);
    assert.equal(cfg.reservePct, 50);
    assert.equal(cfg.fiveHourReservePct, 50);
    assert.deepEqual(cfg.holidays, ['2026-01-01', '2026-12-25']);
    assert.equal(sanitizeConfig({}).fiveHourReservePct, 0);
    assert.equal(sanitizeConfig({}).showNanoBanana, true);
    assert.equal(sanitizeConfig({ showNanoBanana: 'bad' as unknown as boolean }).showNanoBanana, true);
  });
});

describe('UsageStore', () => {
  let tmpDir: string;
  let store: UsageStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-store-'));
    store = new UsageStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('initializes default state and config', () => {
    const state = store.getState();
    assert.equal(state.pools.gemini.weeklyLeft, null);
    assert.equal(state.pools.claude.weeklyLeft, null);
    assert.deepEqual(state.config.workDays, [1, 2, 3, 4, 5]);
    assert.equal(state.config.fiveHourReservePct, 0);
    assert.equal(state.config.showNanoBanana, true);
  });

  it('persists config updates and syncs state', () => {
    const updated = store.saveConfig({ reservePct: 15, colorMode: 'used', showNanoBanana: false });
    assert.equal(updated.reservePct, 15);
    assert.equal(updated.colorMode, 'used');
    assert.equal(updated.showNanoBanana, false);

    const reloaded = new UsageStore(tmpDir);
    assert.equal(reloaded.getConfig().reservePct, 15);
    assert.equal(reloaded.getState().config.colorMode, 'used');
    assert.equal(reloaded.getConfig().showNanoBanana, false);
  });

  it('updates pools and appends history entries', () => {
    store.updatePools({
      gemini: { weeklyLeft: 48 },
      claude: { weeklyLeft: 35 },
    });
    const state = store.getState();
    assert.equal(state.pools.gemini.weeklyLeft, 48);
    assert.equal(state.pools.claude.weeklyLeft, 35);

    const history = store.getHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].geminiWeeklyLeft, 48);
    assert.equal(history[0].claudeWeeklyLeft, 35);
    assert.equal(history[0].geminiFiveHourLeft, undefined);
    assert.equal(history[0].claudeFiveHourLeft, undefined);
  });

  it('does not promote samples while retaining distinguishable legacy measurements', () => {
    const capturedAt = new Date('2026-12-10T10:00:00Z');
    const legacy = createDefaultState();
    legacy.pools.gemini = createSnapshotFromCountdown('gemini', 'Gemini', 68, 3, 1, 100, capturedAt);
    legacy.pools.claude = createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 4, 100, capturedAt);
    fs.writeFileSync(path.join(tmpDir, 'state.json'), JSON.stringify(legacy));
    store.saveConfig({ reservePct: 10 });

    const { pools } = new UsageStore(tmpDir).getState();
    assert.deepEqual(pools.gemini.bucketCapturedAt, { weekly: capturedAt.toISOString() });
    assert.deepEqual(pools.claude.bucketCapturedAt, {});
    assert.equal(pools.gemini.weeklyLeft, 68);
  });

  it('handles rapid back-to-back atomic writes without leaving temp files', () => {
    const base = Date.now();
    for (let i = 0; i < 10; i += 1) {
      store.saveConfig({ reservePct: i });
      store.updatePools({ gemini: { weeklyLeft: 90 - i } }, new Date(base + i * 1000));
    }
    const state = store.getState();
    assert.equal(state.config.reservePct, 9);
    assert.equal(state.pools.gemini.weeklyLeft, 81);
    const leftoverTmp = fs.readdirSync(tmpDir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftoverTmp, []);
  });
});
