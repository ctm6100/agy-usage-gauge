import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HybridLiveProvider, parseQuotaSummaryResponse, fetchLiveQuotaSummary } from '../src/core/live-provider.js';
import { makeEndpoint } from '../src/core/ls-discovery.js';
import { fetchQuota, resolveQuotaSource } from '../src/core/quota-source.js';
import { UsageStore } from '../src/core/store.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-provider-test-'));
}

test('parseQuotaSummaryResponse parses Gemini & Claude/GPT buckets and clamps fractions', () => {
  const now = new Date('2026-12-10T10:00:00.000Z');
  const parsed = parseQuotaSummaryResponse(
    {
      response: {
        groups: [
          {
            displayName: 'Gemini',
            buckets: [
              {
                bucketId: 'gemini-weekly',
                window: 'weekly',
                remainingFraction: 0.6734,
                resetTime: '2026-12-13T18:00:00Z',
              },
              {
                bucketId: 'gemini-5h',
                window: '5h',
                remainingFraction: 1.25,
                resetTime: '2026-12-10T14:30:00Z',
              },
            ],
          },
          {
            displayName: 'Claude & GPT',
            buckets: [
              {
                bucketId: '3p-weekly',
                window: 'weekly',
                remainingFraction: -0.1,
                resetTime: '2026-12-14T00:00:00Z',
              },
              {
                bucketId: '3p-5h',
                window: '5h',
                remainingFraction: 0.428,
              },
            ],
          },
        ],
      },
    },
    now,
  );

  assert.equal(parsed.gemini?.weeklyLeft, 67.3);
  assert.equal(parsed.gemini?.resetAt, '2026-12-13T18:00:00.000Z');
  assert.equal(parsed.gemini?.fiveHourLeft, 100);
  assert.equal(parsed.gemini?.fiveHourResetAt, '2026-12-10T14:30:00.000Z');
  assert.equal(parsed.gemini?.capturedAt, now.toISOString());

  assert.equal(parsed.claude?.weeklyLeft, 0);
  assert.equal(parsed.claude?.resetAt, '2026-12-14T00:00:00.000Z');
  assert.equal(parsed.claude?.fiveHourLeft, 42.8);
  assert.equal(parsed.claude?.fiveHourResetAt, undefined);
  assert.equal(parsed.claude?.capturedAt, now.toISOString());
});

test('HybridLiveProvider.refreshFromLive updates store from injected fetchImpl', async () => {
  const dir = makeTempDir();
  const store = new UsageStore(dir);

  let seenUrl = '';
  let seenMethod = '';
  let seenCsrf = '';

  const mockFetch: typeof fetch = async (input, init) => {
    seenUrl = String(input);
    seenMethod = init?.method ?? '';
    const headers = init?.headers as Record<string, string> | undefined;
    seenCsrf = headers?.['x-codeium-csrf-token'] ?? '';

    return new Response(
      JSON.stringify({
        response: {
          groups: [
            {
              displayName: 'Gemini',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  window: 'weekly',
                  remainingFraction: 0.812,
                  resetTime: '2026-12-14T12:00:00Z',
                },
                {
                  bucketId: 'gemini-5h',
                  window: '5h',
                  remainingFraction: 0.95,
                  resetTime: '2026-12-10T15:00:00Z',
                },
              ],
            },
          ],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const provider = new HybridLiveProvider(store, {
      source: 'language-server',
      address: '127.0.0.1:42100',
      csrfToken: 'test-csrf',
      timeoutMs: 1000,
      fetchImpl: mockFetch,
    });
    const now = new Date('2026-12-10T10:30:00.000Z');
    const payload = await provider.refreshFromLive(now);

    assert.equal(
      seenUrl,
      'http://127.0.0.1:42100/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
    );
    assert.equal(seenMethod, 'POST');
    assert.equal(seenCsrf, 'test-csrf');

    assert.equal(payload.source, 'partial');
    assert.deepEqual(payload.freshBuckets, { gemini: ['weekly', 'fiveHour'] });
    assert.equal(payload.lastSyncedAt, now.toISOString());
    assert.equal(payload.timelines.gemini?.pool.weeklyLeft, 81.2);
    assert.equal(payload.timelines.gemini?.pool.fiveHourLeft, 95);
    assert.equal(store.getState().pools.gemini.weeklyLeft, 81.2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HybridLiveProvider.refreshFromLive falls back gracefully on error or non-200 response', async () => {
  const dir = makeTempDir();
  const store = new UsageStore(dir);

  try {
    const errorProvider = new HybridLiveProvider(store, {
      source: 'language-server',
      address: '127.0.0.1:42100',
      csrfToken: 'test-csrf',
      timeoutMs: 300,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const errorPayload = await errorProvider.refreshFromLive(new Date('2026-12-10T10:30:00.000Z'));

    assert.equal(errorPayload.source, 'unavailable');
    assert.equal(errorPayload.lastSyncedAt, undefined);
    assert.equal(errorPayload.timelines.gemini, null);

    const http500Provider = new HybridLiveProvider(store, {
      source: 'language-server',
      address: '127.0.0.1:42100',
      csrfToken: 'test-csrf',
      timeoutMs: 300,
      fetchImpl: async () => new Response('Internal Error', { status: 500 }),
    });
    const http500Payload = await http500Provider.refreshFromLive(
      new Date('2026-12-10T10:31:00.000Z'),
    );

    assert.equal(http500Payload.source, 'unavailable');
    assert.equal(http500Payload.lastSyncedAt, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

    test('parses flat buckets, omitted proto zero, alternate windows, and dedicated pools', () => {
      const parsed = parseQuotaSummaryResponse({
        buckets: [
          { bucketId: 'gemini-weekly', remainingFraction: '0.42', resetTime: '2026-12-15T00:00:00Z' },
          { bucketId: 'gemini-five-hour', resetTime: '2026-12-10T12:00:00Z' },
          { bucketId: '3p-7d', remainingFraction: 0.3, resetTime: '2026-12-14T00:00:00Z' },
          { bucketId: 'argon-weekly', remainingFraction: 0.9 },
          { bucketId: 'carbon-weekly', remainingFraction: 0.8 },
        ],
      }, new Date('2026-12-10T10:00:00Z'));
      assert.equal(parsed.gemini?.weeklyLeft, 42);
      assert.equal(parsed.gemini?.fiveHourLeft, 0);
      assert.equal(parsed.claude?.weeklyLeft, 30);
      assert.equal(parsed.claude?.fiveHourLeft, null);
      assert.deepEqual(parsed.dedicatedPools?.map((pool) => [pool.id, pool.weeklyLeft]), [['argon', 90], ['carbon', 80]]);
    });

    test('discovers and reconnects to a restarted local server, retaining stale data on failure', async () => {
      const dir = makeTempDir();
      const daemonDir = path.join(dir, 'daemon');
      fs.mkdirSync(daemonDir);
      const servers: http.Server[] = [];
      const requests: string[] = [];
      const start = async (fraction: number) => {
        const server = http.createServer((req, res) => {
          requests.push(`${req.url}:${req.headers['x-codeium-csrf-token']}`);
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            if (req.url?.endsWith('/GetUserStatus')) res.end(JSON.stringify({ userStatus: {} }));
            else {
              assert.deepEqual(JSON.parse(body), { forceRefresh: true });
              res.end(JSON.stringify({ response: { groups: [{ displayName: 'Gemini', buckets: [
                { bucketId: 'gemini-weekly', remainingFraction: fraction, resetTime: '2026-12-15T00:00:00Z' },
                { bucketId: 'argon-weekly', remainingFraction: 0.9, resetTime: '2026-12-15T00:00:00Z' },
              ] }] } }));
            }
          });
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        assert.ok(address && typeof address !== 'string');
        return address.port;
      };
      const prevLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
      const prevCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
      try {
        delete process.env.ANTIGRAVITY_LS_ADDRESS;
        delete process.env.ANTIGRAVITY_CSRF_TOKEN;
        const firstPort = await start(0.7);
        const descriptor = path.join(daemonDir, 'hub_test.json');
        fs.writeFileSync(descriptor, JSON.stringify({ httpPort: firstPort, csrfToken: 'first-token' }));
        const store = new UsageStore(path.join(dir, 'data'));
        const provider = new HybridLiveProvider(store, {
          source: 'language-server', daemonDirs: [daemonDir], processDiscovery: false,
        });
        const now = new Date('2026-12-10T10:00:00Z');
        const first = await provider.refreshFromLive(now);
        assert.equal(first.pools.gemini.weeklyLeft, 70);
        assert.equal(first.poolSources?.gemini, 'live');
        assert.equal(first.pools.gemini.fiveHourLeft, null);
        assert.equal(first.poolSources?.claude, 'unavailable');
        assert.equal(first.dedicatedPools[0]?.weeklyLeft, 90);
        assert.ok(requests.some((entry) => entry.endsWith('/GetUserStatus:first-token')));

        provider.updateSnapshot({ claude: { weeklyLeft: 52, capturedAt: now.toISOString() } });
        await new Promise<void>((resolve, reject) => servers[0].close((err) => err ? reject(err) : resolve()));
        const secondPort = await start(0.4);
        fs.writeFileSync(descriptor, JSON.stringify({ httpPort: secondPort, csrfToken: 'second-token' }));
        const second = await provider.refreshFromLive(now);
        assert.equal(second.pools.gemini.weeklyLeft, 40);
        assert.equal(second.pools.claude.weeklyLeft, 52);
        assert.equal(second.poolSources?.claude, 'cached');
        assert.ok(requests.some((entry) => entry.endsWith('/RetrieveUserQuotaSummary:second-token')));

        await new Promise<void>((resolve, reject) => servers[1].close((err) => err ? reject(err) : resolve()));
        const stale = await provider.refreshFromLive(now);
        assert.equal(stale.poolSources?.gemini, 'cached');
        assert.equal(stale.pools.gemini.weeklyLeft, 40);
        assert.equal(stale.dedicatedPools[0]?.weeklyLeft, 90);
      } finally {
        if (prevLsAddress === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
        else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddress;
        if (prevCsrfToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
        else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrfToken;
        for (const server of servers) {
          if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('rejects non-loopback overrides and does not send their CSRF token', async () => {
      assert.throws(() => makeEndpoint('https://example.com:443', 'secret'), /loopback/);
      let called = false;
      const result = await fetchLiveQuotaSummary({
        address: 'example.com:443', csrfToken: 'secret',
        fetchImpl: async () => { called = true; return new Response('{}'); },
      });
      assert.equal(result, null);
      assert.equal(called, false);
    });
test('validates source values without echoing invalid input', () => {
  for (const value of ['auto', 'cli', 'language-server']) assert.equal(resolveQuotaSource(value), value);
  for (const value of ['', 'private-value']) {
    assert.throws(() => resolveQuotaSource(value),
      { message: 'Invalid USAGE_GAUGE_QUOTA_SOURCE: set it to auto, cli, or language-server.' });
  }
});

test('auto prefers even partial CLI data and skips unusable data, while explicit modes do not cross over', async () => {
  const calls: string[] = [];
  const now = new Date('2026-12-10T10:00:00Z');
  const cliPatch = { gemini: { fiveHourLeft: 30 } };
  const options = {
    now,
    address: '127.0.0.1:42100',
    csrfToken: 'test-csrf',
    fetchCli: async () => {
      calls.push('cli');
      return cliPatch;
    },
    fetchImpl: async () => {
      calls.push('language-server');
      return Response.json({ response: { groups: [
        { buckets: [{ bucketId: '3p-weekly', remainingFraction: 0.75 }] },
      ] } });
    },
  };
  assert.deepEqual(await fetchQuota({ ...options, source: 'auto' }), cliPatch);
  assert.deepEqual(calls.splice(0), ['cli']);

  const unusable = async () => {
    calls.push('cli');
    return { claude: { capturedAt: now.toISOString() } };
  };
  assert.equal((await fetchQuota({ ...options, source: 'auto', fetchCli: unusable }))?.claude?.weeklyLeft, 75);
  assert.deepEqual(calls.splice(0), ['cli', 'language-server']);
  assert.equal(await fetchQuota({ ...options, source: 'cli', fetchCli: unusable }), null);
  assert.deepEqual(calls.splice(0), ['cli']);
  assert.equal((await fetchQuota({ ...options, source: 'language-server' }))?.claude?.weeklyLeft, 75);
  assert.deepEqual(calls.splice(0), ['language-server']);
});

test('partial refresh preserves the cache for missing or already expired buckets', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(dir);
  const old = new Date('2026-12-10T09:00:00Z');
  const oldReset = '2026-12-10T09:30:00.000Z';
  store.updatePools({
    gemini: { weeklyLeft: 35, resetAt: '2026-12-13T10:00:00Z', fiveHourLeft: 50, fiveHourResetAt: oldReset },
  }, old);
  const now = new Date('2026-12-10T10:00:00Z');
  const provider = new HybridLiveProvider(store, {
    source: 'language-server',
    address: '127.0.0.1:42100',
    csrfToken: 'test-csrf',
    fetchImpl: async () => Response.json({ response: { groups: [
      { buckets: [
        { bucketId: 'gemini-weekly', remainingFraction: 0.27, resetTime: '2026-12-13T10:00:00Z' },
        { bucketId: 'gemini-5h', remainingFraction: 1, resetTime: oldReset },
      ] },
    ] } }),
  });
  const payload = await provider.refreshFromLive(now);
  assert.equal(payload.source, 'partial');
  assert.deepEqual(payload.freshBuckets, { gemini: ['weekly'] });
  assert.equal(payload.pools.gemini.weeklyLeft, 27);
  assert.equal(payload.pools.gemini.fiveHourLeft, 50);
  assert.equal(payload.pools.gemini.fiveHourResetAt, oldReset);
  assert.deepEqual(payload.pools.gemini.bucketCapturedAt, {
    weekly: now.toISOString(), fiveHour: old.toISOString(),
  });
  assert.deepEqual(payload.pools.claude.bucketCapturedAt, {});
  assert.deepEqual(store.getHistory().at(-1), { timestamp: now.toISOString(), geminiWeeklyLeft: 27 });
});

test('dedicated refresh only replaces returned windows and preserves other dedicated pools', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(dir);
  const old = new Date('2026-12-10T09:00:00Z');
  const now = new Date('2026-12-10T10:00:00Z');
  store.updatePools({ dedicatedPools: [
    { id: 'argon', name: 'Gemini Argon', weeklyLeft: 80, resetAt: null, fiveHourLeft: 70, capturedAt: old.toISOString() },
    { id: 'carbon', name: 'Gemini Carbon', weeklyLeft: 60, resetAt: null, fiveHourLeft: null, capturedAt: old.toISOString() },
  ] }, old);
  const provider = new HybridLiveProvider(store, {
    source: 'language-server', address: '127.0.0.1:42100', csrfToken: 'test-csrf',
    fetchImpl: async () => Response.json({ buckets: [{ bucketId: 'argon-5h', remainingFraction: 0.25 }] }),
  });
  const payload = await provider.refreshFromLive(now);
  assert.deepEqual(payload.freshBuckets, { argon: ['fiveHour'] });
  assert.deepEqual(payload.dedicatedPools.map(({ id, weeklyLeft, fiveHourLeft }) => [id, weeklyLeft, fiveHourLeft]),
    [['argon', 80, 25], ['carbon', 60, null]]);
  assert.deepEqual(payload.dedicatedPools[0].bucketCapturedAt, { weekly: old.toISOString(), fiveHour: now.toISOString() });
});
