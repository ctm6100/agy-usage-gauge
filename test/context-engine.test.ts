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
  assert.doesNotMatch(openHtml, /Other tools/);

  const withOtherTools: ContextSummary = {
    ...sample,
    buckets: {
      ...sample.buckets,
      tools: { tokens: 190_900, pct: 39.8 },
    },
  };
  const otherHtml = renderContextCard(withOtherTools, { detailsOpen: true });
  assert.match(otherHtml, /<li class="context-tools-other">[\s\S]*Other tools[\s\S]*16\.9k/);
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

function assertBucketInvariants(ctx: NonNullable<ReturnType<typeof parseContext>>) {
  const sum =
    ctx.buckets.messages.tokens +
    ctx.buckets.replies.tokens +
    ctx.buckets.tools.tokens +
    ctx.buckets.system.tokens;
  assert.equal(sum, ctx.usedTokens);
  assert.ok(ctx.buckets.messages.tokens >= 0);
  assert.ok(ctx.buckets.replies.tokens >= 0);
  assert.ok(ctx.buckets.tools.tokens >= 0);
  assert.ok(ctx.buckets.system.tokens >= 0);
  const topToolSum = ctx.topTools.reduce((total, tool) => total + tool.tokens, 0);
  assert.ok(topToolSum <= ctx.buckets.tools.tokens);
}

test('alternating model switches do not ratchet system bucket (low-start and high-start)', () => {
  for (const startHigh of [false, true]) {
    const steps: Array<Record<string, unknown>> = [];
    const lowBase = 20_000;
    const highBase = 46_000;
    let dyn = 0;

    steps.push({ type: 'USER_INPUT', content: 'start task' });
    dyn += 6;
    const initModel = startHigh ? 'gemini-4-neon-medium' : 'gemini-4-hydrogen-high';
    const initBase = startHigh ? highBase : lowBase;
    steps.push({
      type: 'PLANNER_RESPONSE',
      model: initModel,
      input_tokens: initBase + dyn,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'ok',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/0.ts' } }],
    });
    dyn += 500;

    for (let i = 1; i <= 44; i += 1) {
      const toolText = 'const x = 123456789;\n'.repeat(180); // ~3,780 chars => ~1,000 est tokens
      steps.push({ type: 'GENERIC', content: toolText });
      dyn += 1_300; // ~1.3x underestimation vs heuristic
      const isHigh = startHigh ? i % 2 === 0 : i % 2 === 1;
      const model = isHigh ? 'gemini-4-neon-medium' : 'gemini-4-hydrogen-high';
      const base = isHigh ? highBase : lowBase;
      if (i % 4 === 0) {
        steps.push({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'sys '.repeat(250) });
        dyn += 270;
      }
      steps.push({
        type: 'PLANNER_RESPONSE',
        model,
        input_tokens: base + dyn,
        cache_read_tokens: 0,
        output_tokens: 300,
        content: 'step',
        tool_calls: [{ name: 'read_file', args: { Path: `/tmp/${i}.ts` } }],
      });
      dyn += 300;
    }

    const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
    assert.ok(ctx);
    assertBucketInvariants(ctx);
    assert.equal(ctx.compactionCount, 0, `unexpected compaction for startHigh=${startHigh}`);
    const lastBase = startHigh ? highBase : lowBase;
    assert.ok(
      ctx.buckets.system.tokens <= lastBase + 4_000,
      `system inflated to ${ctx.buckets.system.tokens} (lastBase=${lastBase}) for startHigh=${startHigh}`,
    );
    assert.ok(
      ctx.buckets.tools.tokens >= 65_000,
      `tools eroded to ${ctx.buckets.tools.tokens} for startHigh=${startHigh}`,
    );
  }
});

test('model-switch prompt oscillations with missing step.model do not ratchet or falsely compact', () => {
  const steps: Array<Record<string, unknown>> = [];
  let dyn = 100;
  steps.push({ type: 'USER_INPUT', content: 'u'.repeat(350) });
  steps.push({
    type: 'PLANNER_RESPONSE',
    input_tokens: 20_000 + dyn,
    cache_read_tokens: 0,
    output_tokens: 400,
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
  });
  dyn += 400;

  for (let i = 1; i <= 44; i += 1) {
    steps.push({ type: 'GENERIC', content: 'a'.repeat(3850) });
    dyn += 1_000;
    const base = i % 2 === 1 ? 46_000 : 20_000;
    steps.push({
      type: 'PLANNER_RESPONSE',
      input_tokens: base + dyn,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
    });
    dyn += 200;
  }

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 0);
  assert.ok(ctx.buckets.system.tokens <= 22_000, `system ratcheted to ${ctx.buckets.system.tokens}`);
  assert.ok(ctx.buckets.tools.tokens >= 44_000, `tools eroded to ${ctx.buckets.tools.tokens}`);
});

test('single-model dense tool underestimation attributes surplus to tools and keeps replies exact', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'inspect files' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-high',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 5_000,
      thinking: 't'.repeat(16_000),
      content: 'reading',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/big.ts' } }],
    },
    { type: 'GENERIC', content: 'x'.repeat(38_500) }, // ~10k heuristic, ~15k actual (+5k)
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-high',
      input_tokens: 40_000, // 20k base + 5k reply + 15k tool
      cache_read_tokens: 0,
      output_tokens: 200,
      content: 'done',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 0);
  assert.ok(ctx.buckets.system.tokens <= 20_500, `system leaked to ${ctx.buckets.system.tokens}`);
  assert.ok(ctx.buckets.tools.tokens >= 14_500, `tools undercounted at ${ctx.buckets.tools.tokens}`);
  assert.ok(ctx.topTools[0].tokens >= 14_500, `topTools did not scale up: ${ctx.topTools[0].tokens}`);
  assert.equal(ctx.buckets.replies.tokens, 5_183);
});

test('multi-image media underestimation attributes surplus to messages bucket', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'initial' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'ok',
    },
    {
      type: 'USER_INPUT',
      content: 'look at screenshots',
      media: [{}, {}, {}], // heuristic 3 * 258 = 774
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 24_900, // +4,800 actual for the 3 images
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'seen',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.ok(ctx.buckets.messages.tokens >= 4_500, `messages got ${ctx.buckets.messages.tokens}`);
  assert.ok(ctx.buckets.system.tokens <= 20_500, `system leaked to ${ctx.buckets.system.tokens}`);
});

test('early downward and upward model switches avoid crushing dynamic buckets and leave zero residue', () => {
  // Downward: Turn-1 Neon 45k -> Turn-2 Hydrogen 21k
  const down = [
    { type: 'USER_INPUT', content: 'a'.repeat(1_000) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 45_000,
      cache_read_tokens: 0,
      output_tokens: 2_000,
      content: 'plan',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    },
    { type: 'GENERIC', content: 'b'.repeat(7_700) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 21_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'exec',
    },
  ];
  const downCtx = parseContext(down.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(downCtx);
  assertBucketInvariants(downCtx);
  assert.ok(downCtx.buckets.messages.tokens > 0);
  assert.ok(downCtx.buckets.replies.tokens > 0);
  assert.ok(downCtx.buckets.tools.tokens > 0);

  // Upward then return: Hydrogen 18k -> Neon 38k on 100-token input -> Hydrogen 18.2k
  const upAndBack = [
    { type: 'USER_INPUT', content: 'start' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 18_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'ok',
    },
    { type: 'USER_INPUT', content: 'u'.repeat(380) }, // ~105 tokens
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 38_105,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'ok',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 18_205,
      cache_read_tokens: 0,
      output_tokens: 50,
      content: 'back',
    },
  ];
  const upCtx = parseContext(upAndBack.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(upCtx);
  assertBucketInvariants(upCtx);
  assert.equal(upCtx.compactionCount, 0);
  assert.ok(upCtx.buckets.messages.tokens < 500, `messages inflated to ${upCtx.buckets.messages.tokens}`);
  assert.ok(upCtx.buckets.system.tokens <= 18_200, `system left residue: ${upCtx.buckets.system.tokens}`);
});

test('CHECKPOINT retention, trailing CHECKPOINT at EOF, and implicit compaction preserve dynamic proportions', () => {
  // Retained pre-checkpoint history + non-inflatable checkpoint summary
  const cpRetained = [
    { type: 'USER_INPUT', content: 'u'.repeat(3_850) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 25_000,
      cache_read_tokens: 0,
      output_tokens: 1_000,
      content: 'working',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    },
    { type: 'GENERIC', content: 'c'.repeat(38_500) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 36_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'checkpointing',
    },
    { type: 'CHECKPOINT', output_tokens: 2_000 },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 30_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'resumed',
    },
  ];
  const cpCtx = parseContext(cpRetained.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(cpCtx);
  assertBucketInvariants(cpCtx);
  assert.equal(cpCtx.compactionCount, 1);
  assert.equal(cpCtx.compactionSavedTokens, 6_500);
  assert.ok(cpCtx.buckets.tools.tokens > 0);
  assert.ok(cpCtx.buckets.messages.tokens > 0);

  // Trailing CHECKPOINT at EOF
  const cpEof = cpRetained.slice(0, -1);
  const cpEofCtx = parseContext(cpEof.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(cpEofCtx);
  assertBucketInvariants(cpEofCtx);
  assert.equal(cpEofCtx.compactionCount, 1);
  assert.equal(cpEofCtx.cacheHitRate, 0);

  // Genuine implicit compaction across model switch (240k -> 35k)
  const implicit = [
    { type: 'USER_INPUT', content: 'build feature' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 30_000,
      cache_read_tokens: 0,
      output_tokens: 2_000,
      content: 'ok',
      tool_calls: [{ name: 'edit_file', args: { Path: '/tmp/a.ts' } }],
    },
    { type: 'GENERIC', content: 'z'.repeat(38_500) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 240_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'huge',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 35_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'small',
    },
  ];
  const impCtx = parseContext(implicit.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(impCtx);
  assertBucketInvariants(impCtx);
  assert.equal(impCtx.compactionCount, 1);
  assert.ok(impCtx.buckets.tools.tokens >= 4_500);
  assert.ok(impCtx.buckets.system.tokens <= 30_000);
});

test('prime-number rounding across 100 turns and un-ledgered streaming PLANNER_RESPONSE tool alignment', () => {
  const steps: Array<Record<string, unknown>> = [
    { type: 'USER_INPUT', content: 'tiny user msg 12345' },
  ];
  let prompt = 20_007;
  steps.push({
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-medium',
    input_tokens: prompt,
    cache_read_tokens: 0,
    output_tokens: 131,
    content: 'hi',
  });
  for (let i = 0; i < 100; i += 1) {
    steps.push({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 0,
      output_tokens: 0,
      tool_calls: [{ name: i % 2 === 0 ? 'read_file' : 'grep_search', args: { i } }],
    });
    steps.push({ type: 'GENERIC', content: 'k'.repeat(77) });
    prompt += i % 2 === 0 ? 19 : 23;
    steps.push({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: prompt,
      cache_read_tokens: 0,
      output_tokens: 17,
      content: 'ok',
    });
  }

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.ok(ctx.buckets.messages.tokens > 0, 'small messages bucket decayed to zero');
  assert.ok(ctx.topTools.some((t) => t.name === 'read_file'));
  assert.ok(ctx.topTools.some((t) => t.name === 'grep_search'));
});

test('path-independence: single-model vs 20 round-trip switches produce identical buckets and topTools', () => {
  const build = (oscillate: boolean) => {
    const steps: Array<Record<string, unknown>> = [
      { type: 'USER_INPUT', content: 'start path test' },
    ];
    let dyn = 0;
    steps.push({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    });
    dyn += 200;

    for (let i = 1; i <= 40; i += 1) {
      steps.push({ type: 'GENERIC', content: 'x'.repeat(3850) });
      dyn += 1_000;
      const onNeon = oscillate && i % 2 === 1;
      steps.push({
        type: 'PLANNER_RESPONSE',
        model: onNeon ? 'gemini-4-neon-medium' : 'gemini-4-hydrogen-high',
        input_tokens: (onNeon ? 46_000 : 20_000) + dyn,
        cache_read_tokens: 0,
        output_tokens: 150,
        tool_calls: [{ name: i % 3 === 0 ? 'run_command' : 'read_file', args: { i } }],
      });
      dyn += 150;
    }
    return parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  };

  const single = build(false);
  const switched = build(true);
  assert.ok(single && switched);
  assertBucketInvariants(single);
  assertBucketInvariants(switched);
  assert.equal(single.compactionCount, 0);
  assert.equal(switched.compactionCount, 0);
  assert.deepEqual(switched.buckets, single.buckets);
  assert.deepEqual(switched.topTools, single.topTools);
});

test('consecutive CHECKPOINTs and CHECKPOINT with input_tokens preserve exact savings', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'start' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'turn 1',
    },
    { type: 'CHECKPOINT', input_tokens: 90_000, cache_read_tokens: 0, output_tokens: 2_000 },
    { type: 'CHECKPOINT', output_tokens: 1_500 },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 300,
      content: 'after',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 2);
  // Preserves consecutive-CHECKPOINT savings math using the Turn-1 anchorBase (99_992 + 2_000 = 101_992)
  // before resuming at 20_000 (saved = 101_992 - 20_000 = 81_992).
  assert.equal(ctx.compactionSavedTokens, 81_992);
});

test('sub-100k calibrated model-switch compaction (80k Neon -> 25k Hydrogen) triggers compaction and retains tools', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'init' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 46_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'ok',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_100, // calibrates hydrogen offset = -26,000 cleanly (low uncertainty)
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    },
    { type: 'GENERIC', content: 'd'.repeat(38_500) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 80_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'big',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 25_000, // raw drop 55k < 60k, but dynDrop = (80k-46k)-(25k-20k) = 29k >= 17k
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'compacted',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 1);
  assert.ok(ctx.buckets.tools.tokens > 0);
});

test('narrowest-band R2 offset refinement converges after initial large-tail switch', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'start' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/big.ts' } }],
    },
    // First switch has a huge 20k-token tail (actual 20k, est ~20k) — wide uncertainty band
    { type: 'GENERIC', content: 'a'.repeat(77_000) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 46_000 + 20_100, // true neon base 46k (+26k offset)
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'switched with huge tail',
    },
    // Second switch has a tiny tail — should refine offset right onto +26,000
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_000 + 20_200,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'back',
    },
    // Third turn stays on Neon with known dynamic tools; system should reflect true ~46k base
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 46_000 + 20_300,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'on neon',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 0);
  // True neon system is ~46,000 (within a few tokens)
  assert.ok(
    Math.abs(ctx.buckets.system.tokens - 46_000) < 500,
    `expected system near 46k, got ${ctx.buckets.system.tokens}`,
  );
  assert.ok(ctx.buckets.tools.tokens >= 19_500);
});

test('same-model 20k thought-pruning drop (120k -> 100k) does not trigger false compaction', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'analyze' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'ok',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 120_000,
      cache_read_tokens: 0,
      output_tokens: 20_000,
      thinking: 't'.repeat(60_000),
      content: 'done thinking',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 100_000, // 20k drop on same model
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'next turn',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 0);
});

test('post-CHECKPOINT resume on uncalibrated higher-base model does not inflate retained messages or replies', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'u'.repeat(1_925) }, // ~506 est tokens
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_500,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'before checkpoint',
    },
    { type: 'CHECKPOINT', output_tokens: 1_000 },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium', // uncalibrated higher-base model
      input_tokens: 47_600,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'resumed on neon',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 1);
  assert.ok(ctx.buckets.messages.tokens < 1_000, `messages inflated to ${ctx.buckets.messages.tokens}`);
  assert.equal(ctx.buckets.replies.tokens, 200);
});

test('same-model implicit compaction below Turn-1 anchorBase retains dynamic tools', () => {
  const steps = [
    { type: 'USER_INPUT', content: 'start' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 30_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'reading',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
    },
    { type: 'GENERIC', content: 'x'.repeat(38_500) },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 200,
      content: 'large',
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 25_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      content: 'compacted below turn-1 base',
    },
  ];

  const ctx = parseContext(steps.map((s) => JSON.stringify(s)).join('\n'));
  assert.ok(ctx);
  assertBucketInvariants(ctx);
  assert.equal(ctx.compactionCount, 1);
  assert.ok(ctx.buckets.tools.tokens > 0, 'tools wiped to zero');
  assert.ok(ctx.buckets.system.tokens <= 22_000, `system kept too much: ${ctx.buckets.system.tokens}`);
});
