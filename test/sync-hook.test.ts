import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { runSyncHook } from '../src/hook/sync-hook.js';
import { UsageStore } from '../src/core/store.js';

const execFileAsync = promisify(execFile);

function makeQuotaResponse(geminiFrac: number, claudeFrac: number) {
  return {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: geminiFrac,
              resetTime: '2026-12-13T06:22:54Z',
            },
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.36,
              resetTime: '2026-12-10T12:47:12Z',
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-weekly',
              window: 'weekly',
              remainingFraction: claudeFrac,
              resetTime: '2026-12-14T09:17:40Z',
            },
            {
              bucketId: '3p-5h',
              window: '5h',
              remainingFraction: 1,
            },
          ],
        },
      ],
    },
  };
}

test('runSyncHook syncs live quota, persists state/history, and debounces repeat calls', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-hook-'));
  try {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify(makeQuotaResponse(0.37, 0.42)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const t0 = new Date('2026-12-10T11:30:00Z');
    const first = await runSyncHook({
      dataDir,
      now: t0,
      address: '127.0.0.1:59999',
      csrfToken: 'tok-123',
      fetchImpl: mockFetch,
    });
    assert.equal(first.synced, true);
    assert.equal(calls, 1);

    const store = new UsageStore(dataDir);
    const state = store.getState();
    assert.equal(state.pools.gemini.weeklyLeft, 37);
    assert.equal(state.pools.gemini.fiveHourLeft, 36);
    assert.equal(state.pools.claude.weeklyLeft, 42);
    assert.equal(store.getHistory().length, 1);

    // Within 15s debounce window -> skipped
    const t1 = new Date(t0.getTime() + 5_000);
    const second = await runSyncHook({
      dataDir,
      now: t1,
      address: '127.0.0.1:59999',
      csrfToken: 'tok-123',
      fetchImpl: mockFetch,
    });
    assert.equal(second.synced, false);
    assert.equal(second.reason, 'debounced');
    assert.equal(calls, 1);

    // With force: true -> bypasses debounce
    const third = await runSyncHook({
      dataDir,
      force: true,
      now: t1,
      address: '127.0.0.1:59999',
      csrfToken: 'tok-123',
      fetchImpl: mockFetch,
    });
    assert.equal(third.synced, true);
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('runSyncHook fails open when LS env vars are missing', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-hook-missing-'));
  try {
    const res = await runSyncHook({
      dataDir,
      address: '',
      csrfToken: '',
    });
    assert.equal(res.synced, false);
    assert.equal(res.reason, 'unavailable');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('bin/usage-gauge-sync-hook emits strict protojson for SessionStart and Stop', async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const scriptPath = path.join(repoRoot, 'bin/usage-gauge-sync-hook');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-cli-'));

  try {
    const runWithStdin = async (stdinJson: string) => {
      const child = execFileAsync('bash', [scriptPath, `--data_dir=${dataDir}`], {
        cwd: repoRoot,
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: '',
          ANTIGRAVITY_CSRF_TOKEN: '',
        },
      });
      child.child.stdin?.end(stdinJson);
      return child;
    };

    const sessionRes = await runWithStdin(JSON.stringify({ hookEventName: 'SessionStart' }));
    assert.deepEqual(JSON.parse(sessionRes.stdout.trim()), {});

    const stopRes = await runWithStdin(JSON.stringify({ hookEventName: 'Stop' }));
    assert.deepEqual(JSON.parse(stopRes.stdout.trim()), { decision: 'stop' });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
