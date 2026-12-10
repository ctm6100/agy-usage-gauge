import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fetchCliQuotaSummary, parseCliQuotaResponse } from '../src/core/cli-quota.js';
import { installFakeAgy, usageResponse } from './agy-fixture.js';

const now = new Date('2026-12-10T10:00:00Z');

test('parses real CLI schema, limits duplicates, and skips disabled, stale and invalid buckets', () => {
  const response = usageResponse(
    { id: 'gemini-weekly', remaining_fraction: 0.2524, reset_time: '2026-12-13T14:00:00+02:00' },
    { id: 'gemini-weekly', remaining_fraction: 0.8, reset_time: '2026-12-14T12:00:00Z' },
    { id: 'gemini-weekly', remaining_fraction: 0, disabled: true },
    { id: 'gemini-weekly', remaining_fraction: 0.1, reset_time: '2026-12-10T09:00:00Z' },
    { id: 'gemini-5h', remaining_fraction: '0.5' },
    { id: 'gemini-5h', remaining_fraction: 1.2 },
    { id: 'gemini-5h', remaining_fraction: -0.2 },
    { id: 'gemini-5h', remaining_fraction: NaN },
    { id: '3p-weekly', remaining_fraction: 0 },
    { id: '3p-5h', remaining_fraction: 1, reset_time: '2027-02-30T12:00:00Z' },
    { id: 'other', window: '5h', remaining_fraction: 0.1 },
  );
  response.command.data.groups.push({ buckets: [
    { id: 'gemini-weekly', remaining_fraction: 0.25245, reset_time: '2026-12-13T14:00:00Z' },
  ] });
  assert.deepEqual(parseCliQuotaResponse(response, now), {
    gemini: {
      capturedAt: now.toISOString(),
      weeklyLeft: 25.2,
      resetAt: '2026-12-13T12:00:00.000Z',
    },
    claude: { capturedAt: now.toISOString(), weeklyLeft: 0, fiveHourLeft: 100 },
  });
});

test('rejects failed, malformed, and unrelated command responses', () => {
  const response = usageResponse({ id: 'gemini-weekly', remaining_fraction: 0.33 });
  for (const data of [
    null, {}, { ...response, status: 'ERROR' }, { command: { name: 'other', data: response.command.data } },
    { command: { name: 'usage', data: { groups: [null, false, { disabled: true, buckets: response.command.data.groups[0].buckets }] } } },
  ]) {
    assert.deepEqual(parseCliQuotaResponse(data, now), {});
  }
});

test('queries without a shell and only retries an explicitly unsupported subcommand',
  { skip: process.platform === 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-adapter-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = installFakeAgy(dir);
    env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse({ id: 'gemini-weekly', remaining_fraction: 0.33 }));
    const fetchMode = async (mode: string, expectedArgs: string[]) => {
      fs.writeFileSync(env.AGY_TEST_LOG!, '');
      const data = await fetchCliQuotaSummary({ env: { ...env, AGY_TEST_MODE: mode }, now });
      assert.deepEqual(fs.readFileSync(env.AGY_TEST_LOG!, 'utf8').trim().split('\n'), expectedArgs);
      return data;
    };
    assert.equal((await fetchMode('', ['usage --json']))?.gemini?.weeklyLeft, 33);
    assert.equal((await fetchMode('legacy', ['usage --json', '-p /usage --output-format json']))?.gemini?.weeklyLeft, 33);
    for (const mode of ['auth', 'flag', 'invalid', 'large']) {
      assert.equal(await fetchMode(mode, ['usage --json']), null);
    }
    assert.equal(await fetchCliQuotaSummary({ env: { ...env, PATH: '.:' } }), null);
  });

test('bounds a hung command and shares one timeout between primary and legacy invocations',
  { skip: process.platform === 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-adapter-timeout-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = installFakeAgy(dir);
    env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse({ id: 'gemini-weekly', remaining_fraction: 0.33 }));

    for (const [mode, timeoutMs, expectedArgs] of [
      ['hang', 400, ['usage --json']],
      ['slow-legacy', 750, ['usage --json', '-p /usage --output-format json']],
    ] as const) {
      fs.writeFileSync(env.AGY_TEST_LOG!, '');
      const start = performance.now();
      assert.equal(await fetchCliQuotaSummary({ env: { ...env, AGY_TEST_MODE: mode }, now, timeoutMs }), null);
      assert.ok(performance.now() - start < timeoutMs + 500, `${mode} was not bounded`);
      assert.deepEqual(fs.readFileSync(env.AGY_TEST_LOG!, 'utf8').trim().split('\n'), expectedArgs);
    }
  });
