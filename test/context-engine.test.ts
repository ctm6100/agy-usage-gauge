import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createContextEngine,
  mergeSteps,
  modelLabel,
  modelSlug,
  parseContext,
  readActiveConversationRecord,
  writeActiveConversationRecord,
} from '../src/core/context-engine.js';
import type { ContextSummary } from '../src/core/types.js';
import { contextTokenCount, getContextModelVisual, renderContextCard } from '../src/ui/context-card.js';
import {
  CLAUDE_ICON,
  DEFAULT_MODEL_ICON,
  GEMINI_ARGON_ICON,
  GEMINI_CARBON_ICON,
  GEMINI_HELIUM_ICON,
  GEMINI_HYDROGEN_ICON,
  GEMINI_ICON,
  GEMINI_NEON_ICON,
  GEMINI_NEON_R_ICON,
  GPT_ICON,
} from '../src/ui/icons.js';

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8), encodeVarint(value)]);
}

function pbBytesField(fieldNumber: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 2), encodeVarint(data.length), data]);
}

function pbStringField(fieldNumber: number, text: string): Buffer {
  return pbBytesField(fieldNumber, Buffer.from(text, 'utf8'));
}

test('modelSlug and modelLabel format model names cleanly', () => {
  assert.equal(modelSlug('Gemini 4 Helium (High)'), 'gemini-4-helium-high');
  assert.equal(modelLabel('gemini-4-helium-high'), 'Gemini 4 Helium');
  assert.equal(modelLabel('claude-opus-4-6'), 'Claude Opus 4.6');
  assert.equal(modelLabel('claude-sonnet-5-5-medium'), 'Claude Sonnet 5.5');
  assert.equal(modelLabel('gemini-pro-orchestrator'), 'Orchestrator (Carbon)');
  assert.equal(modelLabel('gemini-pro-orchestrator-argon'), 'Orchestrator (Argon)');
  assert.equal(modelLabel('gpt-oss-120b-medium'), 'GPT OSS 120b');
  assert.equal(modelLabel(''), 'Default model');
});

test('mergeSteps deduplicates anchor and appends newer compact steps', () => {
  const full = [
    { type: 'USER_INPUT', step_index: 1, content: 'hello' },
    { type: 'PLANNER_RESPONSE', step_index: 2, content: 'hi' },
  ];
  const compact = [
    { type: 'PLANNER_RESPONSE', step_index: 2, content: 'hi', input_tokens: 1000 },
    { type: 'TOOL_RESULT', step_index: 3, tool_name: 'read_file', content: 'data' },
  ];
  const merged = mergeSteps(full, compact, false);
  assert.equal(merged.length, 3);
  assert.equal(merged[1].input_tokens, 1000);
  assert.equal(merged[2].step_index, 3);

  const olderCompact = [
    { type: 'USER_INPUT', step_index: 1, content: 'stale' },
  ];
  assert.equal(mergeSteps(full, olderCompact, true).length, 2);
});

test('parseContext reconciles 4 buckets, cache hit, free tokens, and topTools', () => {
  const lines = [
    JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'System prompt '.repeat(40) }),
    JSON.stringify({ type: 'USER_INPUT', content: 'Please check the repo status and run tests.' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-helium-high',
      context_limit: 512_000,
      input_tokens: 2000,
      cache_read_tokens: 18_000,
      output_tokens: 600,
      content: 'Let me inspect the files.',
      tool_calls: [
        { name: 'read_file', args: { Path: '/tmp/a.ts' } },
        { name: 'run_command', args: { CommandLine: 'npm test' } },
      ],
    }),
    JSON.stringify({ type: 'TOOL_RESULT', tool_name: 'read_file', content: 'x'.repeat(3850) }),
    JSON.stringify({ type: 'TOOL_RESULT', tool_name: 'run_command', content: 'y'.repeat(1155) }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-helium-high',
      context_limit: 512_000,
      input_tokens: 1000,
      cache_read_tokens: 29_000,
      output_tokens: 300,
      content: 'All tests passed.',
    }),
  ].join('\n');

  const ctx = parseContext(lines);
  assert.ok(ctx);
  assert.equal(ctx.available, true);
  assert.equal(ctx.modelLabel, 'Gemini 4 Helium');
  assert.equal(ctx.usedTokens, 30_300);
  assert.equal(ctx.contextLimit, 512_000);
  assert.equal(ctx.freeTokens, 481_700);

  const bucketSum =
    ctx.buckets.messages.tokens +
    ctx.buckets.replies.tokens +
    ctx.buckets.tools.tokens +
    ctx.buckets.system.tokens;
  assert.equal(bucketSum, 30_300);
  assert.ok(ctx.buckets.tools.tokens > 0);
  assert.ok(ctx.buckets.replies.tokens > 0);
  assert.ok(ctx.buckets.messages.tokens > 0);

  assert.equal(ctx.cacheReadTokens, 29_000);
  assert.ok(Math.abs(ctx.cacheHitRate - (29_000 / 30_000) * 100) < 0.01);
  assert.ok(Math.abs(ctx.sessionCacheRate - ((18_000 + 29_000) / 50_000) * 100) < 0.01);
  assert.equal(ctx.topTools[0].name, 'read_file');
  assert.equal(ctx.topTools[1].name, 'run_command');
});

test('parseContext detects CHECKPOINT and prompt-drop compactions', () => {
  const checkpointLines = [
    JSON.stringify({ type: 'USER_INPUT', content: 'start' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 500 }),
    JSON.stringify({ type: 'CHECKPOINT', output_tokens: 2000 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 300 }),
  ].join('\n');
  const cp = parseContext(checkpointLines);
  assert.ok(cp);
  assert.equal(cp.compactionCount, 1);
  assert.equal(cp.compactionSavedTokens, 80_500);

  const dropLines = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 500 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 300 }),
  ].join('\n');
  const drop = parseContext(dropLines);
  assert.ok(drop);
  assert.equal(drop.compactionCount, 1);
  assert.equal(drop.compactionSavedTokens, 60_000);
});

test('createContextEngine reads active-conversation.json, sqlite protobuf metadata, and pbtxt fallback', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-test-'));
  try {
    const appDataDir = path.join(tmpRoot, '.gemini', 'antigravity');
    const convOld = 'conv-old-111';
    const convActive = 'conv-active-222';

    const writeTranscript = (convId: string, content: string, mtimeSec: number) => {
      const logs = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      const file = path.join(logs, 'transcript_full.jsonl');
      fs.writeFileSync(file, content, 'utf8');
      fs.utimesSync(file, mtimeSec, mtimeSec);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    writeTranscript(
      convOld,
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 100 }),
      nowSec - 1,
    );
    writeTranscript(
      convActive,
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 12_000, cache_read_tokens: 30_000, output_tokens: 200 }),
      nowSec - 2,
    );

    fs.writeFileSync(
      path.join(appDataDir, 'antigravity_state.pbtxt'),
      'last_selected_agent_model: "gemini-4-helium-high"\n',
      'utf8',
    );

    const activeFile = path.join(tmpRoot, 'active-conversation.json');
    writeActiveConversationRecord(activeFile, {
      conversationId: convActive,
      appDataDir,
      updatedAt: Date.now(),
    });
    const readBack = readActiveConversationRecord(activeFile);
    assert.equal(readBack?.conversationId, convActive);

    const engine = createContextEngine({ home: tmpRoot, activeConversationPath: activeFile, pollMs: 0 });
    const summary = engine.readCurrent();
    assert.ok(summary);
    assert.equal(summary.conversationId, convActive);
    assert.equal(summary.modelLabel, 'Gemini 4 Helium');
    assert.equal(summary.usedTokens, 42_200);
    assert.ok(summary.etag.length > 0);

    // Optional SQLite protobuf check when node:sqlite is available
    const getBuiltinModule = (
      process as unknown as { getBuiltinModule?: (name: string) => unknown }
    ).getBuiltinModule;
    const sqlite = getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync?: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void } }
      | undefined;
    if (sqlite?.DatabaseSync) {
      const convDir = path.join(appDataDir, 'conversations');
      fs.mkdirSync(convDir, { recursive: true });
      const dbPath = path.join(convDir, `${convActive}.db`);
      const db = new sqlite.DatabaseSync(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('CREATE TABLE executor_metadata (data BLOB);');
      const stepMeta = pbBytesField(24, pbStringField(12, 'gemini-4-helium-high'));
      const execMeta = pbBytesField(10, pbBytesField(2, pbVarintField(5, 512_000)));
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, stepMeta);
      db.prepare('INSERT INTO executor_metadata (data) VALUES (?)').run(execMeta);
      db.close();

      const fromDb = engine.readCurrent();
      assert.ok(fromDb);
      assert.equal(fromDb.modelLabel, 'Gemini 4 Helium');
      assert.equal(fromDb.contextLimit, 512_000);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('renderContextCard renders critical state, 4 segments, cache hit, free tokens, and details', () => {
  assert.equal(renderContextCard(null), '');
  assert.equal(contextTokenCount(478_900, 1), '478.9k');
  assert.equal(contextTokenCount(512_000, 0), '512k');
  assert.equal(contextTokenCount(1_250_000, 1), '1.3M');

  const sample: ContextSummary = {
    conversationId: 'conv-1',
    available: true,
    isEmpty: false,
    updatedAt: Date.now(),
    usedTokens: 478_900,
    contextLimit: 512_000,
    usedPct: 93.535,
    freeTokens: 33_100,
    model: 'gemini-4-helium-high',
    modelLabel: 'Gemini 4 Helium',
    cacheHitRate: 100,
    cacheReadTokens: 475_000,
    sessionCacheRate: 92,
    compactionCount: 0,
    compactionSavedTokens: 0,
    buckets: {
      messages: { tokens: 4600, pct: 1.0 },
      replies: { tokens: 21_000, pct: 4.4 },
      tools: { tokens: 174_000, pct: 36.3 },
      system: { tokens: 279_300, pct: 58.3 },
    },
    topTools: [
      { name: 'read_file', tokens: 110_000 },
      { name: 'run_command', tokens: 64_000 },
    ],
    skillsCount: 5,
    mcpCount: 2,
    etag: 'etag-1',
  };

  const closedHtml = renderContextCard(sample, { detailsOpen: false });
  assert.match(closedHtml, /Gemini 4 Helium/);
  assert.match(closedHtml, /CTX/);
  assert.match(closedHtml, /context-pct is-critical">93\.5%/);
  assert.match(closedHtml, /478\.9k \/ 512k/);
  assert.match(closedHtml, /Cache hit 100% \(475k\)/);
  assert.match(closedHtml, /33k free/);
  assert.match(closedHtml, /data-bucket="messages"/);
  assert.match(closedHtml, /data-bucket="replies"/);
  assert.match(closedHtml, /data-bucket="tools"/);
  assert.match(closedHtml, /data-bucket="system"/);
  assert.match(closedHtml, /5 skills · 2 MCP · Session cache 92%/);
  assert.match(closedHtml, /read_file/);
  assert.doesNotMatch(closedHtml, /<details class="context-details" open>/);

  const openHtml = renderContextCard(sample, { detailsOpen: true });
  assert.match(openHtml, /<details class="context-details" open>/);
});

test('getContextModelVisual maps all 10 model families to dedicated icons and rings', () => {
  const cases = [
    { model: 'gemini-4-helium-high', modelLabel: 'Gemini 4 Helium', icon: GEMINI_HELIUM_ICON, ring: 'linear-gradient(135deg, #7DD3FC, #FDE68A, #FDA4AF)', tone: 'helium' },
    { model: 'gemini-3.1-pro', modelLabel: 'Gemini 3.1 Pro', icon: GEMINI_ICON, ring: 'linear-gradient(135deg, #4F8CFF, #9B6DFF, #EC6BC9)', tone: 'gemini' },
    { model: 'gemini-4-neon-high', modelLabel: 'Gemini 4 Neon', icon: GEMINI_NEON_ICON, ring: 'linear-gradient(135deg, #60C8FF, #A5F3FC, #FDE68A, #F9A8D4)', tone: 'neon' },
    { model: 'gemini-4-neon-r', modelLabel: 'Gemini 4 Neon R', icon: GEMINI_NEON_R_ICON, ring: 'linear-gradient(135deg, #98F5E1, #C4B5FD, #E2E8F0)', tone: 'gemini-4-neon-r' },
    { model: 'gemini-4-argon-medium', modelLabel: 'Gemini 4 Argon', icon: GEMINI_ARGON_ICON, ring: 'linear-gradient(135deg, #7C6CFF, #A78BFA, #60A5FA)', tone: 'argon' },
    { model: 'gemini-4-carbon-high', modelLabel: 'Gemini 4 Carbon', icon: GEMINI_CARBON_ICON, ring: 'linear-gradient(135deg, #CBD5E1, #64748B, #E2E8F0)', tone: 'carbon' },
    { model: 'gemini-4-hydrogen-medium', modelLabel: 'Gemini 4 Hydrogen', icon: GEMINI_HYDROGEN_ICON, ring: 'linear-gradient(135deg, #38BDF8, #93C5FD, #F472B6)', tone: 'hydrogen' },
    { model: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6', icon: CLAUDE_ICON, ring: 'linear-gradient(135deg, #F59E6C, #E8703A, #D95A2B)', tone: 'claude' },
    { model: 'gpt-oss-120b-medium', modelLabel: 'GPT OSS 120b', icon: GPT_ICON, ring: 'linear-gradient(135deg, #F8FAFC, #CBD5E1, #94A3B8)', tone: 'gpt' },
    { model: '', modelLabel: 'Default model', icon: DEFAULT_MODEL_ICON, ring: 'linear-gradient(135deg, #3B82F6, #2563EB, #60A5FA)', tone: 'ds' },
  ];

  const uniqueIcons = new Set(cases.map((c) => c.icon));
  assert.equal(uniqueIcons.size, 10);

  for (const c of cases) {
    const visual = getContextModelVisual({ model: c.model, modelLabel: c.modelLabel });
    assert.equal(visual.icon, c.icon, `icon mismatch for ${c.modelLabel}`);
    assert.equal(visual.ring, c.ring, `ring mismatch for ${c.modelLabel}`);
    assert.equal(visual.tone, c.tone, `tone mismatch for ${c.modelLabel}`);
    assert.ok(visual.icon.startsWith('data:image/jpeg;base64,'));
  }
});
