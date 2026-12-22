import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
  const defaultDir = path.join(dir, '.gemini/antigravity/plugin_data/agy-usage-gauge');
  assert.ok(fs.existsSync(path.join(defaultDir, 'state.json')));
  assert.equal(new UsageStore(defaultDir).getHistory().length, 0);
  await assert.rejects(run([`--data_dir=${defaultDir}`], { USAGE_GAUGE_QUOTA_SOURCE: 'private-value' }), {
    code: 1, stdout: '', stderr: 'Invalid USAGE_GAUGE_QUOTA_SOURCE: set it to auto, cli, or language-server.\n',
  });
});

test('standalone discovers dedicated-only quota and retains it after a shared-only CLI refresh', posix, async (t) => {
  const { dir, env, run } = setup(t);
  const dataDir = path.join(dir, 'shared-cache');
  const daemonDir = path.join(dir, '.gemini', 'antigravity', 'daemon');
  fs.mkdirSync(daemonDir, { recursive: true });
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const method = req.url?.split('/').at(-1) ?? '';
    requests.push(method);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(method === 'GetUserStatus' ? { userStatus: {} } : {
      buckets: [
        { bucketId: 'argon-weekly', remainingFraction: 0.61 },
        { bucketId: 'argon-five-hour', remainingFraction: 0.55 },
        { bucketId: 'carbon-weekly', remainingFraction: 0.72 },
      ],
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  fs.writeFileSync(path.join(daemonDir, 'hub_test.json'),
    JSON.stringify({ httpPort: address.port, csrfToken: 'fixture-token' }));
  const live = await run([`--data_dir=${dataDir}`], {
    AGY_TEST_MODE: 'auth', ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_GEMINI_DIR: path.join(dir, '.gemini'),
  });
  assert.equal(live.stderr, '');
  assert.match(live.stdout, /Gemini Argon\n  Weekly: 61% left \(live, captured .+\n  5-hour: 55% left \(live, captured /);
  assert.match(live.stdout, /Gemini Carbon\n  Weekly: 72% left \(live, captured /);
  assert.doesNotMatch(live.stdout, /fixture-token/);
  assert.deepEqual(requests, ['GetUserStatus', 'RetrieveUserQuotaSummary']);

  const previous = new UsageStore(dataDir).getState().dedicatedPools?.[0]?.bucketCapturedAt?.weekly;
  assert.ok(previous);
  env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse({ id: 'gemini-5h', remaining_fraction: 0.34 }));
  const mixed = await run([`--data_dir=${dataDir}`]);
  assert.match(mixed.stdout, /5-hour: 34% left \(live, captured /);
  assert.ok(mixed.stdout.includes(`61% left (cached, captured ${previous})`));
  assert.deepEqual(requests, ['GetUserStatus', 'RetrieveUserQuotaSummary']);
});

test('standalone --json outputs structured payload and ignores flag-like --data_dir values', posix, async (t) => {
  const { dir, env, run } = setup(t);
  const dataDir = path.join(dir, 'json-data');
  const reset = new Date(Date.now() + 3 * 86_400_000).toISOString();
  env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse(
    { id: 'gemini-weekly', remaining_fraction: 0.72, reset_time: reset },
    { id: 'gemini-5h', remaining_fraction: 0.85 },
  ));

  const live = await run([`--data_dir=${dataDir}`, '--json']);
  assert.equal(live.stderr, '');
  const livePayload = JSON.parse(live.stdout);
  assert.equal(livePayload.source, 'partial');
  assert.equal(livePayload.pools.gemini.weeklyLeft, 72);
  assert.equal(livePayload.pools.gemini.fiveHourLeft, 85);
  assert.ok(livePayload.config);

  const unavailable = await run(['--data_dir', '--json'], {
    USAGE_GAUGE_DATA_DIR: path.join(dir, 'fallback-data'),
    AGY_TEST_MODE: 'invalid',
  });
  assert.equal(unavailable.stderr, '');
  const emptyPayload = JSON.parse(unavailable.stdout);
  assert.equal(emptyPayload.source, 'unavailable');
  assert.equal(emptyPayload.pools.gemini.weeklyLeft, null);
  assert.equal(fs.existsSync(path.join(process.cwd(), '--json')), false);
  assert.equal(fs.existsSync(path.join(dir, '--json')), false);
  assert.ok(fs.existsSync(path.join(dir, 'fallback-data', 'state.json')));
});

test('standalone --cached returns saved snapshot without live refresh and combines with --json', posix, async (t) => {
  const { dir, run } = setup(t);
  const dataDir = path.join(dir, 'cached-only');
  const store = new UsageStore(dataDir);
  const captured = new Date(Date.now() - 120_000);
  const reset = new Date(Date.now() + 4 * 86_400_000).toISOString();
  store.updatePools({
    gemini: { weeklyLeft: 48, resetAt: reset, fiveHourLeft: 76, fiveHourResetAt: reset },
    claude: { weeklyLeft: 62, resetAt: reset, fiveHourLeft: 91, fiveHourResetAt: reset },
  }, captured);

  const textRes = await run([`--data_dir=${dataDir}`, '--cached'], {
    AGY_TEST_MODE: 'invalid',
    ANTIGRAVITY_GEMINI_DIR: path.join(dir, 'no-daemon'),
    ANTIGRAVITY_LS_ADDRESS: '',
  });
  assert.equal(textRes.stderr, '');
  assert.ok(textRes.stdout.includes(`48% left (cached, captured ${captured.toISOString()})`));
  assert.ok(textRes.stdout.includes(`62% left (cached, captured ${captured.toISOString()})`));

  const jsonRes = await run([`--data_dir=${dataDir}`, '--cached', '--json'], {
    AGY_TEST_MODE: 'invalid',
    ANTIGRAVITY_GEMINI_DIR: path.join(dir, 'no-daemon'),
    ANTIGRAVITY_LS_ADDRESS: '',
  });
  assert.equal(jsonRes.stderr, '');
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.source, 'cached');
  assert.equal(payload.pools.gemini.weeklyLeft, 48);
  assert.equal(payload.pools.gemini.fiveHourLeft, 76);
  assert.equal(payload.pools.claude.weeklyLeft, 62);
  assert.equal(payload.pools.claude.fiveHourLeft, 91);
});

test('standalone --save-config persists reservePct, fiveHourReservePct, and showNanoBanana', posix, async (t) => {
  const { dir, run } = setup(t);
  const dataDir = path.join(dir, 'save-config');
  const res = await run([
    `--data_dir=${dataDir}`,
    '--save-config={"reservePct":15,"fiveHourReservePct":20,"showNanoBanana":false}',
  ]);
  assert.equal(res.stderr, '');
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.config.reservePct, 15);
  assert.equal(payload.config.fiveHourReservePct, 20);
  assert.equal(payload.config.showNanoBanana, false);

  const reloaded = new UsageStore(dataDir);
  assert.equal(reloaded.getConfig().reservePct, 15);
  assert.equal(reloaded.getConfig().fiveHourReservePct, 20);
  assert.equal(reloaded.getConfig().showNanoBanana, false);
});
