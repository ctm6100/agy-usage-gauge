import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createNanoBananaTracker, parseDurationMs } from '../src/core/nano-banana.js';
import { computeStructuredPayload, createSnapshotFromCountdown } from '../src/core/pacing.js';
import { formatQuotaSummary } from '../src/core/quota-summary.js';
import { DEFAULT_CONFIG } from '../src/core/store.js';
import { BANANA_PHOTO_ICON, NEON_BANANA_ICON } from '../src/ui/icons.js';
import { formatRelativeAge, renderNanoBananaFooter, renderNanoBananaPillDot } from '../src/ui/nano-banana-row.js';
import { renderPoolCard } from '../src/ui/pool-cards.js';

function makeBrainDir(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nb-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(
  brainDir: string,
  convId: string,
  steps: Array<Record<string, unknown>>,
  mtimeMs: number,
  filename: 'transcript.jsonl' | 'transcript_full.jsonl' = 'transcript.jsonl',
): string {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, filename);
  fs.writeFileSync(filePath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  const dt = new Date(mtimeMs);
  fs.utimesSync(filePath, dt, dt);
  return filePath;
}

test('parseDurationMs parses Go-style countdown durations and rejects invalid values', () => {
  assert.equal(parseDurationMs('4h44m39s'), (4 * 3600 + 44 * 60 + 39) * 1000);
  assert.equal(parseDurationMs('3h11m56s'), (3 * 3600 + 11 * 60 + 56) * 1000);
  assert.equal(parseDurationMs('15m'), 15 * 60 * 1000);
  assert.equal(parseDurationMs('45s'), 45 * 1000);
  assert.equal(parseDurationMs('0s'), null);
  assert.equal(parseDurationMs(''), null);
  assert.equal(parseDurationMs('tomorrow'), null);
});

test('detects image-bucket 429 quota reached and expires back to ready after resetAt', (t) => {
  const brainDir = makeBrainDir(t);
  const eventAt = Date.parse('2026-12-20T04:24:42.000Z');
  writeTranscript(brainDir, '56ecf4df-test', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T04:24:39.000Z',
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-12-20T04:24:42.000Z',
      content: 'Encountered error in step execution: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): You have exhausted your capacity on this model. Your quota will reset after 4h44m39s.: RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 4h44m39s.',
    },
  ], eventAt);

  let now = eventAt + 60_000;
  const tracker = createNanoBananaTracker({ directory: brainDir, clock: () => now, scanThrottleMs: 0 });
  const active = tracker.readCurrent(now);
  assert.equal(active.state, 'quota_reached');
  assert.equal(active.quotaScope, 'image_bucket');
  assert.equal(active.httpStatus, 429);
  assert.equal(active.errorCode, 'RESOURCE_EXHAUSTED');
  assert.equal(active.recentCalls5h, 1);
  assert.equal(active.resetAt, new Date(eventAt + parseDurationMs('4h44m39s')!).toISOString());

  // After resetAt passes, state automatically transitions back to ready without re-parsing
  now = Date.parse(active.resetAt!) + 1_000;
  const expired = tracker.readCurrent(now);
  assert.equal(expired.state, 'ready');
  assert.equal(expired.resetAt, undefined);
});

test('detects baseline 429 on image-generator subagent system message', (t) => {
  const brainDir = makeBrainDir(t);
  const eventAt = Date.parse('2026-12-19T19:39:26.000Z');
  const loggedAt = Date.parse('2026-12-19T19:45:00.000Z');
  writeTranscript(brainDir, 'e013545f-test', [
    {
      type: 'SYSTEM_MESSAGE',
      created_at: new Date(loggedAt).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T19:39:26Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>',
    },
  ], loggedAt);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(eventAt + 10_000);
  assert.equal(status.state, 'quota_reached');
  assert.equal(status.quotaScope, 'baseline');
  assert.equal(status.httpStatus, 429);
  assert.equal(status.recentCalls5h, 0);
  assert.equal(status.lastEventAt, new Date(eventAt).toISOString());
  assert.equal(status.resetAt, new Date(eventAt + parseDurationMs('3h11m56s')!).toISOString());
});

test('ignores read_file output containing baseline 429 system message fixture', (t) => {
  const brainDir = makeBrainDir(t);
  const now = Date.parse('2026-12-25T19:20:41.000Z');
  writeTranscript(brainDir, 'conv-read-file-fixture', [
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(now).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T19:20:41Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>',
    },
  ], now);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(now + 10_000);
  assert.equal(status.state, 'ready');
  assert.equal(status.recentCalls5h, 0);
});

test('detects 503 server busy, 500/504 errors, and safety blocks with TTL expiry', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-21T06:41:46.000Z');
  writeTranscript(brainDir, 'conv-503', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-12-21T06:41:46.000Z',
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server: UNAVAILABLE (code 503)',
    },
  ], t0);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(t0 + 2 * 60_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.model, 'gemini-nano-banana-3');
  assert.equal(busy.httpStatus, 503);
  assert.equal(tracker.readCurrent(t0 + 16 * 60_000).state, 'ready');

  const t1 = t0 + 20 * 60_000;
  writeTranscript(brainDir, 'conv-500', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL',
    },
  ], t1);
  const err = tracker.readCurrent(t1 + 60_000);
  assert.equal(err.state, 'error');
  assert.equal(err.httpStatus, 500);
  assert.equal(tracker.readCurrent(t1 + 11 * 60_000).state, 'ready');

  const t2 = t1 + 15 * 60_000;
  writeTranscript(brainDir, 'conv-block', [
    {
      type: 'GENERIC',
      tool_name: 'generate_image',
      status: 'ERROR',
      created_at: new Date(t2).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: IMAGE_SAFETY',
    },
  ], t2);
  const blocked = tracker.readCurrent(t2 + 30_000);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.errorCode, 'IMAGE_SAFETY');
  assert.equal(tracker.readCurrent(t2 + 11 * 60_000).state, 'ready');
});

test('ignores prose/search/code mentions and clears earlier errors on newer success', (t) => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T04:00:00.000Z');

  // False positives only (including DONE command output and SYSTEM_MESSAGE plan text)
  writeTranscript(brainDir, 'conv-meta', [
    {
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: new Date(base).toISOString(),
      content: 'Why did generate_image fail with RESOURCE_EXHAUSTED (code 429) and HTTP 503 UNAVAILABLE and IMAGE_SAFETY?',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 5_000).toISOString(),
      content: 'Research summary: HTTP 503 No capacity available for model gemini-nano-banana-3, IMAGE_SAFETY, NO_IMAGE.',
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      source: 'MODEL',
      created_at: new Date(base + 6_000).toISOString(),
      content: 'Command exited with code 0.\nCommand output:\nEncountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL\nimage generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): reset after 4h44m39s',
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(base + 7_000).toISOString(),
      content: '<SYSTEM_MESSAGE>\n<plan>\nimage failed to generate: with HTTP 500 / INTERNAL\n(image-generator) RESOURCE_EXHAUSTED (code 429): Resets in 3h11m56s.\n</plan>\n</SYSTEM_MESSAGE>',
    },
  ], base + 7_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const clean = tracker.readCurrent(base + 10_000);
  assert.equal(clean.state, 'ready');
  assert.equal(clean.recentCalls5h, 0);

  // Earlier 503 cleared by a newer successful generate_image step
  writeTranscript(brainDir, 'conv-503-then-ok', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 20_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 60_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 65_000).toISOString(),
      content: 'Saved generated image successfully.',
    },
  ], base + 65_000);

  const recovered = tracker.readCurrent(base + 70_000);
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.recentCalls5h, 2);
});

test('renders Option 2 neon status pill only on Gemini card and Option 3 pill dot states', () => {
  const now = new Date('2026-12-22T06:00:00.000Z');
  const resetAt = new Date(now.getTime() + 4 * 3_600_000 + 44 * 60_000).toISOString();
  const quotaStatus = {
    state: 'quota_reached' as const,
    httpStatus: 429,
    errorCode: 'RESOURCE_EXHAUSTED',
    quotaScope: 'image_bucket' as const,
    resetAt,
    recentCalls5h: 4,
    etag: 'abc',
  };
  const payload = computeStructuredPayload({
    config: DEFAULT_CONFIG,
    pools: {
      gemini: createSnapshotFromCountdown('gemini', 'Gemini', 58, 5, 1, 72, now),
      claude: createSnapshotFromCountdown('claude', 'Claude & GPT', 50, 6, 7, 100, now),
    },
  }, [], now);
  payload.nanoBanana = quotaStatus;

  const geminiHtml = renderPoolCard('gemini', payload.pools.gemini, payload.timelines.gemini, 'remaining', payload);
  const claudeHtml = renderPoolCard('claude', payload.pools.claude, payload.timelines.claude, 'remaining', payload);

  assert.ok(geminiHtml.includes('class="nb-footer"'));
  assert.ok(geminiHtml.includes('Nano Banana'));
  assert.ok(geminiHtml.includes(NEON_BANANA_ICON));
  assert.ok(geminiHtml.includes('· 4 × '));
  assert.ok(geminiHtml.includes(BANANA_PHOTO_ICON));
  assert.ok(geminiHtml.includes('(5h)'));
  assert.ok(geminiHtml.includes('Quota reached'));
  assert.ok(geminiHtml.includes(`data-five-hour-reset="${resetAt}"`));
  assert.ok(geminiHtml.includes('data-nb-reset="1"'));
  assert.ok(!claudeHtml.includes('nb-footer'));

  // Hidden when showNanoBanana is false
  const hiddenPayload = { ...payload, config: { ...payload.config, showNanoBanana: false } };
  const hiddenGeminiHtml = renderPoolCard('gemini', hiddenPayload.pools.gemini, hiddenPayload.timelines.gemini, 'remaining', hiddenPayload);
  assert.ok(!hiddenGeminiHtml.includes('nb-footer'));

  // Other footer states
  const busyHtml = renderNanoBananaFooter({
    state: 'server_busy',
    model: 'gemini-nano-banana-3',
    httpStatus: 503,
    lastEventAt: new Date(now.getTime() - 2 * 60_000).toISOString(),
    recentCalls5h: 1,
    etag: 'b',
  }, now.getTime());
  assert.ok(busyHtml.includes('Server busy · 503'));
  assert.ok(busyHtml.includes('2m ago'));
  assert.ok(busyHtml.includes('nb-avatar is-busy'));

  const readyHtml = renderNanoBananaFooter({ state: 'ready', recentCalls5h: 0, etag: 'r' }, now.getTime());
  assert.ok(readyHtml.includes('is-ready'));
  assert.ok(readyHtml.includes('Ready'));
  assert.ok(!readyHtml.includes('nb-call-icon'));

  const floatingHtml = renderNanoBananaFooter(quotaStatus, now.getTime(), { showCalls: false });
  assert.ok(floatingHtml.includes('Nano Banana'));
  assert.ok(floatingHtml.includes('Quota reached'));
  assert.ok(!floatingHtml.includes('nb-calls'));
  assert.ok(!floatingHtml.includes('nb-call-icon'));

  // Expired quota auto-renders as Ready
  const expiredHtml = renderNanoBananaFooter({ ...quotaStatus, resetAt: new Date(now.getTime() - 1000).toISOString() }, now.getTime());
  assert.ok(expiredHtml.includes('is-ready'));
  assert.ok(!expiredHtml.includes('Quota reached'));

  // Option 3 mini pill dot
  assert.ok(renderNanoBananaPillDot(quotaStatus, now.getTime()).includes('is-error is-pulse'));
  assert.ok(renderNanoBananaPillDot({ state: 'server_busy', httpStatus: 503, recentCalls5h: 0, etag: 'b' }, now.getTime()).includes('is-warning is-pulse'));
  assert.ok(renderNanoBananaPillDot({ state: 'error', httpStatus: 500, recentCalls5h: 0, etag: 'e' }, now.getTime()).includes('pill-nb-dot is-warning"'));
  assert.equal(renderNanoBananaPillDot({ state: 'ready', recentCalls5h: 0, etag: 'r' }, now.getTime()), '');
  assert.equal(renderNanoBananaPillDot(undefined, now.getTime()), '');
  assert.equal(renderNanoBananaPillDot({ ...quotaStatus, resetAt: new Date(now.getTime() - 1000).toISOString() }, now.getTime()), '');
  assert.equal(renderNanoBananaPillDot({ state: 'blocked', recentCalls5h: 0, etag: 'x' }, now.getTime()), '');

  // Relative age helper
  assert.equal(formatRelativeAge(new Date(now.getTime() - 20_000).toISOString(), now.getTime()), 'just now');
  assert.equal(formatRelativeAge(new Date(now.getTime() - 5 * 60_000).toISOString(), now.getTime()), '5m ago');
  assert.equal(formatRelativeAge(new Date(now.getTime() - 2 * 3_600_000).toISOString(), now.getTime()), '2h ago');

  // CLI text summary
  const summaryWithQuota = formatQuotaSummary(payload).text;
  assert.ok(summaryWithQuota.includes(`  Nano Banana: quota reached (HTTP 429); resets ${resetAt}`));

  const hiddenSummary = formatQuotaSummary({ ...payload, config: { ...payload.config, showNanoBanana: false } }).text;
  assert.ok(!hiddenSummary.includes('Nano Banana:'));

  payload.nanoBanana = { state: 'ready', recentCalls5h: 0, etag: 'idle' };
  assert.ok(!formatQuotaSummary(payload).text.includes('Nano Banana:'));
});
