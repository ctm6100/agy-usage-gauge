import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageStore, sanitizeConfig } from '../src/core/store.js';

describe('sanitizeConfig', () => {
  it('clamps reservePct, validates hours, and deduplicates holidays', () => {
    const cfg = sanitizeConfig({
      workDays: [5, 1, 1, 9, -1],
      workStartHour: 18,
      workEndHour: 9, // invalid: start >= end, falls back to base
      reservePct: 80,
      holidays: ['2026-12-25', '2026-12-25', 'invalid-date', '2026-01-01'],
    });
    assert.deepEqual(cfg.workDays, [1, 5]);
    assert.equal(cfg.workStartHour, 9);
    assert.equal(cfg.workEndHour, 18);
    assert.equal(cfg.reservePct, 50);
    assert.deepEqual(cfg.holidays, ['2026-01-01', '2026-12-25']);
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
  });

  it('persists config updates and syncs state', () => {
    const updated = store.saveConfig({ reservePct: 15, colorMode: 'used' });
    assert.equal(updated.reservePct, 15);
    assert.equal(updated.colorMode, 'used');

    const reloaded = new UsageStore(tmpDir);
    assert.equal(reloaded.getConfig().reservePct, 15);
    assert.equal(reloaded.getState().config.colorMode, 'used');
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
  });
});
