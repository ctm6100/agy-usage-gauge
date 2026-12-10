import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HybridLiveProvider, parseQuotaSummaryResponse, fetchLiveQuotaSummary } from '../src/core/live-provider.js';
import { makeEndpoint } from '../src/core/ls-discovery.js';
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

    assert.equal(payload.source, 'live');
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
      try {
        const firstPort = await start(0.7);
        const descriptor = path.join(daemonDir, 'hub_test.json');
        fs.writeFileSync(descriptor, JSON.stringify({ httpPort: firstPort, csrfToken: 'first-token' }));
        const store = new UsageStore(path.join(dir, 'data'));
        const provider = new HybridLiveProvider(store, {
          daemonDirs: [daemonDir], processDiscovery: false,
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
