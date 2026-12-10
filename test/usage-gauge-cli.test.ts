import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { UsageStore } from '../src/core/store.js';
import { installFakeAgy, usageResponse } from './agy-fixture.js';

const execFileAsync = promisify(execFile);
const launcher = path.resolve('bin/usage-gauge');
const posix = { skip: process.platform === 'win32' };

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-terminal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = installFakeAgy(dir);
  delete env.USAGE_GAUGE_QUOTA_SOURCE;
  const run = (args: string[] = [], overrides: NodeJS.ProcessEnv = {}) =>
    execFileAsync(launcher, args, { env: { ...env, ...overrides }, timeout: 9000 });
  return { dir, env, run };
}

test('standalone reads live buckets and then the same cached data and pacing settings', posix, async (t) => {
  const { dir, env, run } = setup(t);
  const dataDir = path.join(dir, 'chosen-data');
  const otherDataDir = path.join(dir, 'ignored-data');
  const store = new UsageStore(dataDir);
  store.saveConfig({ reservePct: 50 });
  env.USAGE_GAUGE_DATA_DIR = otherDataDir;
  const reset = new Date(Date.now() + 5 * 86_400_000).toISOString();
  env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse(
    { id: 'gemini-weekly', remaining_fraction: 0.37, reset_time: reset },
    { id: 'gemini-5h', remaining_fraction: 0 },
    { id: '3p-weekly', remaining_fraction: 0.65, reset_time: reset },
    { id: '3p-5h', remaining_fraction: 0.8 },
  ));

  const live = await run(['--data_dir', dataDir]);
  assert.equal(live.stderr, '');
  assert.match(live.stdout, /^Gemini\n  Weekly: 37% left \(live, captured .+\); resets .+; safe\/workday 0\.0%/);
  assert.match(live.stdout, /5-hour: 0% left \(live, captured .+\); reset unknown/);
  assert.match(live.stdout, /Claude & GPT\n  Weekly: 65% left \(live, captured /);
  assert.match(live.stdout, /5-hour: 80% left \(live, captured /);
  assert.ok(live.stdout.includes(reset));
  assert.equal(fs.existsSync(otherDataDir), false);

  const capturedAt = store.getState().pools.gemini.bucketCapturedAt?.weekly;
  assert.ok(capturedAt);
  const cached = await run([], { USAGE_GAUGE_DATA_DIR: dataDir, AGY_TEST_MODE: 'auth' });
  assert.equal(cached.stderr, '');
  assert.ok(cached.stdout.includes(`37% left (cached, captured ${capturedAt})`));
  assert.doesNotMatch(cached.stdout, /secret-test-detail|\(live,/);
  assert.equal(store.getHistory().length, 1);
});

test('standalone labels partial, missing, and expired buckets using their own capture times', posix, async (t) => {
  const { dir, env, run } = setup(t);
  const dataDir = path.join(dir, 'partial');
  const store = new UsageStore(dataDir);
  const previous = new Date(Date.now() - 86_400_000);
  const expired = new Date(previous.getTime() + 5 * 3_600_000).toISOString();
  store.updatePools({ gemini: {
    weeklyLeft: 33, resetAt: expired, fiveHourLeft: 55, fiveHourResetAt: expired,
  } }, previous);
  env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse({ id: 'gemini-5h', remaining_fraction: 0.41 }));

  const result = await run([`--data_dir=${dataDir}`]);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.includes(`33% left (cached, captured ${previous.toISOString()}); reset passed ${expired}; pacing unavailable`));
  assert.match(result.stdout, /5-hour: 41% left \(live, captured .+\); reset unknown/);
  assert.match(result.stdout, /Claude & GPT\n  Weekly: unavailable\n  5-hour: unavailable/);
  assert.doesNotMatch(result.stdout, /54% left|42% left|100% left/);
});

test('standalone exits nonzero with diagnostics on first run and invalid configuration', posix, async (t) => {
  const { dir, run } = setup(t);
  await assert.rejects(run([], { AGY_TEST_MODE: 'invalid' }), {
    code: 1, stdout: '', stderr: /^Quota unavailable: no live data or measured snapshot\./,
  });
  const defaultDir = path.join(dir, '.gemini/config/plugins/agy-usage-gauge-data');
  assert.equal(new UsageStore(defaultDir).getHistory().length, 0);
  await assert.rejects(run([`--data_dir=${defaultDir}`], { USAGE_GAUGE_QUOTA_SOURCE: 'private-value' }), {
    code: 1, stdout: '', stderr: 'Invalid USAGE_GAUGE_QUOTA_SOURCE: set it to auto, cli, or language-server.\n',
  });
});
