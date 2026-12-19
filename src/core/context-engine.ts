import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ContextBucketKey, ContextSummary } from './types.js';

const FALLBACK_LIMIT = 512_000;
const ACTIVE_EXPIRY_MS = 30 * 60_000;
const CACHE_LIMIT = 12;
const COUNTS_TTL_MS = 10_000;
const DEFAULT_POLL_MS = 750;
const BUCKET_NAMES: ContextBucketKey[] = ['messages', 'replies', 'tools', 'system'];

const isValidId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[^\w-]/.test(id);

const positiveTokens = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;

export interface TranscriptStep {
  type: string;
  step_index?: number;
  created_at?: string;
  content?: string;
  thinking?: string;
  source?: string;
  media?: unknown[];
  tool_name?: string;
  tool_calls?: Array<{ name?: string; [key: string]: unknown }>;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  model?: string;
  context_limit?: number;
  context_window?: number;
  max_context_tokens?: number;
  [key: string]: unknown;
}

export interface TranscriptFileInfo {
  path: string;
  info: fs.Stats;
}

export interface ActiveConversationRecord {
  conversationId: string;
  appDataDir?: string;
  modelName?: string;
  updatedAt: number;
}

export interface HookPayloadLike {
  hookEventName?: unknown;
  conversationId?: unknown;
  conversation_id?: unknown;
  parentConversationId?: unknown;
  parent_conversation_id?: unknown;
  rootConversationId?: unknown;
  root_conversation_id?: unknown;
  isSubagent?: unknown;
  modelName?: unknown;
  transcriptPath?: unknown;
  artifactDirectoryPath?: unknown;
}

interface SqliteStatementLike {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface DatabaseSyncLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface DatabaseConstructorLike {
  new (filename: string, options?: { readOnly?: boolean }): DatabaseSyncLike;
}

interface SqliteModuleLike {
  DatabaseSync?: DatabaseConstructorLike;
  Database?: DatabaseConstructorLike;
}

interface DatabaseMetadata {
  model?: string;
  limit?: number;
  retry?: boolean;
}

interface CustomizationCounts {
  skillsCount: number;
  mcpCount: number;
}

const stepPrompt = (step: TranscriptStep): number =>
  positiveTokens(step.input_tokens) + positiveTokens(step.cache_read_tokens);

const ratio = (part: number, total: number): number => (total ? (part / total) * 100 : 0);

const emptyBuckets = (): Record<ContextBucketKey, number> => ({
  messages: 0,
  replies: 0,
  tools: 0,
  system: 0,
});

function safeStat(targetPath: string): fs.Stats | undefined {
  try {
    return fs.statSync(targetPath, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function safeReaddir(targetPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function fingerprint(info: fs.Stats | null | undefined): string {
  return info ? `${info.mtimeMs}:${info.size}` : '';
}

export function compactTokens(value: number, precise = false): string {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value < 1_000) return String(Math.round(value));
  const thousands = value / 1000;
  return `${Number(thousands.toFixed(precise || thousands < 99.95 ? 1 : 0))}k`;
}

export function findHostAppDataDir(
  dataDir: string | undefined = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
): string | undefined {
  if (typeof dataDir !== 'string' || !dataDir) return undefined;
  for (let current = path.resolve(dataDir); ; current = path.dirname(current)) {
    if (safeStat(path.join(current, 'brain'))?.isDirectory()) return current;
    const base = path.basename(current);
    if (base === 'sidecar_data' || base === 'brain') return path.dirname(current);
    const parent = path.dirname(current);
    if (current === parent) return undefined;
  }
}

export function resolveHookAppDataDir(
  payload: HookPayloadLike | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const candidate of [payload?.transcriptPath, payload?.artifactDirectoryPath]) {
    if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
      const found = findHostAppDataDir(candidate);
      if (found) return found;
    }
  }
  const id = payload?.conversationId ?? payload?.conversation_id;
  if (env?.ANTIGRAVITY_CONVERSATION_ID && id && env.ANTIGRAVITY_CONVERSATION_ID !== id) {
    return null;
  }
  for (const candidate of [env?.ANTIGRAVITY_APP_DATA_DIR, env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR]) {
    if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
      const found = findHostAppDataDir(candidate);
      if (found) return found;
    }
  }
  return typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && path.isAbsolute(env.ANTIGRAVITY_APP_DATA_DIR)
    ? path.resolve(env.ANTIGRAVITY_APP_DATA_DIR)
    : null;
}

export function findAppDataDirs(opts: { dataDir?: string; home?: string } = {}): string[] {
  const dataDir = opts.dataDir ?? process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const home = opts.home ?? os.homedir();
  const host = findHostAppDataDir(dataDir);
  if (host && safeStat(path.join(host, 'brain'))?.isDirectory()) return [host];
  const root = path.join(home, '.gemini');
  return safeReaddir(root)
    .map((entry) => path.join(root, entry.name))
    .filter((candidate) => safeStat(path.join(candidate, 'brain'))?.isDirectory())
    .sort();
}

export function transcriptFiles(
  brainDir: string,
  conversationId: string,
): [TranscriptFileInfo | null, TranscriptFileInfo | null] {
  const logsDir = path.join(brainDir, conversationId, '.system_generated', 'logs');
  const read = (name: string): TranscriptFileInfo | null => {
    const filePath = path.join(logsDir, name);
    const info = safeStat(filePath);
    return info?.isFile() ? { path: filePath, info } : null;
  };
  return [read('transcript_full.jsonl'), read('transcript.jsonl')];
}

function stepKey(step: TranscriptStep): string {
  if (typeof step.step_index === 'number' && Number.isSafeInteger(step.step_index)) {
    return `index:${step.step_index}`;
  }
  return `row:${step.type}:${step.created_at ?? ''}:${JSON.stringify(step)}`;
}

export function mergeSteps(
  full: TranscriptStep[],
  compact: TranscriptStep[],
  compactIsOlder: boolean,
): TranscriptStep[] {
  if (!full.length) return compact;
  if (!compact.length) return full;

  const positions = new Map(full.map((step, index) => [stepKey(step), index]));
  let anchor = compact.length - 1;
  while (anchor >= 0 && !positions.has(stepKey(compact[anchor]))) anchor -= 1;
  const last = full[full.length - 1];
  const tail = compact.slice(anchor + 1).filter((step) => {
    if (
      typeof last.step_index === 'number' &&
      Number.isSafeInteger(last.step_index) &&
      typeof step.step_index === 'number' &&
      Number.isSafeInteger(step.step_index)
    ) {
      return step.step_index > last.step_index;
    }
    if (last.created_at && step.created_at) return step.created_at > last.created_at;
    return !compactIsOlder;
  });
  if (anchor >= 0 && positions.get(stepKey(compact[anchor])) === full.length - 1 && !compactIsOlder) {
    return [...full.slice(0, -1), { ...last, ...compact[anchor] }, ...tail];
  }
  return tail.length ? [...full, ...tail] : full;
}

function estimateText(text: unknown): number {
  if (typeof text !== 'string' || !text.length) return 0;
  const sample = text.slice(0, 2000);
  const punctuation = sample.match(/[{}\[\]:"<>\\]/g)?.length ?? 0;
  return Math.ceil(text.length / (punctuation / sample.length > 0.08 ? 3.45 : 3.85));
}

function estimateStep(step: TranscriptStep): number {
  const mediaTokens = Array.isArray(step.media) ? step.media.length * 258 : 0;
  return 6 + estimateText(step.content) + mediaTokens;
}

export function parseSteps(text: string): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line) as unknown;
      if (step && typeof step === 'object' && typeof (step as TranscriptStep).type === 'string') {
        steps.push(step as TranscriptStep);
      }
    } catch {
      // The last line may be incomplete while the host is writing.
    }
  }
  return steps;
}

export function modelSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)$/, '-$1')
    .replace(/\s+/g, '-')
    .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1')
    .replace(/^(claude-\w+-\d+)\./, '$1-');
}

export function modelLabel(model: string): string {
  if (!model) return 'Default model';
  if (model === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)';
  if (model === 'gemini-pro-orchestrator-argon') return 'Orchestrator (Argon)';
  return model
    .replace(/-(?:minimal|(?:extra-|x)?(?:low|high)|medium|max|tiered|none)$/, '')
    .replace(/^(claude-\w+-\d+)-(\d+)/, '$1.$2')
    .split('-')
    .map((part) => {
      if (part === 'gpt') return 'GPT';
      if (part === 'oss') return 'OSS';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

// Model enumeration and protobuf field numbers follow the reference Context Panel.
const modelIds: Record<number, string> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1016: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1047: 'gemini-3-flash-preview',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1084: 'gemini-3-flash-preview',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1400: 'claude-opus-5-5-low',
  1401: 'claude-opus-5-5-medium',
  1402: 'claude-opus-5-5-high',
  1403: 'claude-sonnet-5-5-low',
  1404: 'claude-sonnet-5-5-medium',
  1405: 'claude-sonnet-5-5-high',
  1417: 'gemini-4-argon-high',
  1418: 'gemini-4-argon-medium',
  1419: 'gemini-4-argon-low',
  1427: 'gemini-4-carbon-high',
  1437: 'gemini-4-carbon-medium',
  1438: 'gemini-4-carbon-low',
  1525: 'gemini-4-hydrogen-high',
  1526: 'gemini-4-hydrogen-medium',
  1527: 'gemini-4-hydrogen-low',
  1528: 'gemini-4-hydrogen-xhigh',
  1533: 'gemini-4-neon-medium',
  1537: 'gemini-4-neon-high',
  1667: 'gemini-pro-orchestrator',
  1669: 'gemini-flash-worker-agy',
  1681: 'gemini-pro-orchestrator-argon',
};

function selectedModel(text: string): string {
  const selected = text.match(/last_selected_agent_model\s*:\s*"?([\w.-]+)/)?.[1] ?? '';
  const placeholder = selected.match(/^MODEL_PLACEHOLDER_M(\d+)$/);
  if (placeholder) return modelIds[1000 + Number(placeholder[1])] ?? '';
  const legacy = selected.match(
    /^MODEL_(?:GOOGLE|OPENAI)?_?(GEMINI_2_5_(?:FLASH|PRO)|GPT_OSS_120B_MEDIUM|CLAUDE_4_5_HAIKU)$/,
  );
  if (legacy) {
    return modelSlug(
      legacy[1].toLowerCase().replace('2_5', '2.5').replace('4_5', '4.5').replaceAll('_', '-'),
    );
  }
  return /^(?:gemini|claude|gpt)-/i.test(selected) ? modelSlug(selected) : '';
}

// Decode only the varint and length-delimited fields used by host metadata.
function protoFields(bytes: unknown): Map<number, number | Uint8Array> {
  const fields = new Map<number, number | Uint8Array>();
  if (!(bytes instanceof Uint8Array)) return fields;
  const buf = bytes;
  let offset = 0;
  function varint(): number {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < buf.length; shift += 7n) {
      const byte = buf[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return Number(value);
    }
    throw new Error('Invalid protobuf varint');
  }
  try {
    while (offset < buf.length) {
      const tag = varint();
      const field = Math.floor(tag / 8);
      const wire = tag % 8;
      if (!field) break;
      if (wire === 0) {
        const value = varint();
        if (!fields.has(field)) fields.set(field, value);
        continue;
      }
      const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || size > buf.length - offset) break;
      if (wire === 2 && !fields.has(field)) fields.set(field, buf.subarray(offset, offset + size));
      offset += size;
    }
  } catch {
    // A malformed row may still contain usable fields decoded earlier.
  }
  return fields;
}

const nested = (fields: Map<number, number | Uint8Array>, field: number) =>
  protoFields(fields.get(field));

const decoder = new TextDecoder();

const decodeModelField = (fields: Map<number, number | Uint8Array>, field: number): string => {
  const value = fields.get(field);
  return value instanceof Uint8Array ? modelSlug(decoder.decode(value)) : '';
};

const lookupModelId = (value: number | Uint8Array | undefined): string =>
  typeof value === 'number' ? (modelIds[value] ?? '') : '';

function metadataModel(bytes: unknown, isStep: boolean): string {
  const root = protoFields(bytes);
  const data = isStep ? root : nested(root, 1);
  const model = isStep ? nested(data, 24) : data;
  const names = [decodeModelField(model, isStep ? 12 : 19), decodeModelField(model, isStep ? 8 : 21)];
  return (
    names.find(
      (name) =>
        /^(?:gemini-|claude-|gpt-)/.test(name) &&
        !/^gemini-(?:3-flash-(?:agent(?:-[ab])?|[ab])|4-argon-[bf]|3\.8-flash-n)$/.test(name),
    ) ||
    lookupModelId(model.get(isStep ? 1 : 3)) ||
    lookupModelId(nested(data, isStep ? 9 : 4).get(1)) ||
    names.find((name) => /^(?:gemini-|claude-|gpt-)/.test(name)) ||
    ''
  );
}

function loadSqliteModule(): SqliteModuleLike | undefined {
  try {
    const getBuiltinModule = (
      process as unknown as { getBuiltinModule?: (name: string) => unknown }
    ).getBuiltinModule;
    return getBuiltinModule?.('node:sqlite') as SqliteModuleLike | undefined;
  } catch {
    return undefined;
  }
}

export function readDatabase(dbPath: string): DatabaseMetadata {
  let db: DatabaseSyncLike | undefined;
  try {
    const sqlite = loadSqliteModule();
    const Database = sqlite?.DatabaseSync ?? sqlite?.Database;
    if (!Database) return {};
    db = new Database(dbPath, { readOnly: true });
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name ?? '')),
    );
    const models: string[] = [];
    if (tables.has('steps')) {
      const rows = db
        .prepare('SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx DESC LIMIT 8')
        .all();
      models.push(...rows.map((row) => metadataModel(row.metadata, true)));
    }
    if (tables.has('gen_metadata')) {
      const rows = db
        .prepare('SELECT data FROM gen_metadata ORDER BY rowid DESC LIMIT 5')
        .all();
      models.push(...rows.map((row) => metadataModel(row.data, false)));
    }
    let limit = 0;
    if (tables.has('executor_metadata')) {
      const row = db
        .prepare('SELECT data FROM executor_metadata ORDER BY rowid DESC LIMIT 1')
        .get();
      limit = positiveTokens(nested(nested(protoFields(row?.data), 10), 2).get(5));
    }
    return {
      model: models.find((name) => name && name !== 'gemini-flash-worker-agy') || models.find(Boolean) || '',
      limit,
    };
  } catch {
    return { retry: true };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only handle.
    }
  }
}

function customizationCounts(appDataDir: string, home: string): CustomizationCounts {
  const configDir = path.join(home, '.gemini', 'config');
  const skills = new Set<string>();
  const pluginsDir = path.join(configDir, 'plugins');
  const pluginRoots = safeReaddir(pluginsDir).map((entry) =>
    path.join(pluginsDir, entry.name, 'skills'),
  );
  for (const root of [
    path.join(configDir, 'skills'),
    path.join(appDataDir, 'builtin', 'skills'),
    ...pluginRoots,
  ]) {
    for (const entry of safeReaddir(root)) {
      if (safeStat(path.join(root, entry.name, 'SKILL.md'))?.isFile()) skills.add(entry.name);
    }
  }
  let configured: Record<string, { disabled?: boolean }> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(configDir, 'mcp_config.json'), 'utf8')) as {
      mcpServers?: Record<string, { disabled?: boolean }>;
    };
    configured = raw?.mcpServers ?? {};
  } catch {
    // Missing or unreadable mcp_config.json.
  }
  const mcp = new Set([
    ...safeReaddir(path.join(appDataDir, 'mcp'))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
    ...Object.keys(configured),
  ]);
  return {
    skillsCount: skills.size,
    mcpCount: [...mcp].filter((name) => configured[name]?.disabled !== true).length,
  };
}

export function readActiveConversationRecord(
  filePath: string,
  now = Date.now(),
): ActiveConversationRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ActiveConversationRecord>;
    if (!isValidId(raw?.conversationId)) return null;
    if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return null;
    if (now - raw.updatedAt >= ACTIVE_EXPIRY_MS) return null;
    return {
      conversationId: raw.conversationId,
      ...(typeof raw.appDataDir === 'string' && path.isAbsolute(raw.appDataDir)
        ? { appDataDir: path.resolve(raw.appDataDir) }
        : {}),
      ...(typeof raw.modelName === 'string' && raw.modelName.trim()
        ? { modelName: raw.modelName.trim() }
        : {}),
      updatedAt: raw.updatedAt,
    };
  } catch {
    return null;
  }
}

export function writeActiveConversationRecord(
  filePath: string,
  record: ActiveConversationRecord,
): void {
  if (!isValidId(record.conversationId)) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({
    conversationId: record.conversationId,
    ...(record.appDataDir && path.isAbsolute(record.appDataDir)
      ? { appDataDir: path.resolve(record.appDataDir) }
      : {}),
    ...(record.modelName ? { modelName: record.modelName } : {}),
    updatedAt: record.updatedAt,
  });
  try {
    fs.writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Rename already removed tempPath.
    }
  }
}

interface SummarizeOptions {
  id?: string | null;
  known?: boolean;
  database?: DatabaseMetadata;
  selected?: string;
  hookModel?: string;
  updatedAt?: number;
  counts?: Partial<CustomizationCounts>;
}

function summarize(steps: TranscriptStep[], options: SummarizeOptions = {}): Omit<ContextSummary, 'etag'> {
  const {
    id = null,
    known = true,
    database = {},
    selected = '',
    hookModel = '',
    updatedAt = 0,
    counts = {},
  } = options;

  let totals = emptyBuckets();
  let toolTokens = new Map<string, number>();
  let calls: Array<string | undefined> = [];
  let firstPrompt = 0;
  let fixedSystem = 0;
  let latest: TranscriptStep | undefined;
  let pendingCheckpoint: number | undefined;
  let compactionCount = 0;
  let compactionSavedTokens = 0;
  let sessionInput = 0;
  let sessionCache = 0;

  const sum = () => totals.messages + totals.replies + totals.tools + totals.system;
  const addTool = (name: string | undefined, count: number) => {
    totals.tools += count;
    if (name && count) toolTokens.set(name, (toolTokens.get(name) ?? 0) + count);
  };

  function reconcile(target: number) {
    const current = sum();
    if (current <= target) {
      totals.system += target - current;
      return;
    }
    const reserve = Math.min(totals.system, fixedSystem, target);
    totals.system -= reserve;
    const budget = target - reserve;
    const flexible = current - reserve;
    let assigned = 0;
    if (flexible > 0) {
      for (const name of BUCKET_NAMES) {
        totals[name] = Math.floor((totals[name] * budget) / flexible);
        assigned += totals[name];
      }
    }
    const oldTools = [...toolTokens.values()].reduce((total, value) => total + value, 0);
    if (oldTools > totals.tools) {
      for (const [name, value] of toolTokens) {
        toolTokens.set(name, Math.floor((value * totals.tools) / oldTools));
      }
    }
    totals.system += reserve + budget - assigned;
  }

  function resetWindow(summaryTokens: number) {
    totals = emptyBuckets();
    totals.system = (firstPrompt ? fixedSystem : 10_000) + summaryTokens;
    toolTokens = new Map();
    calls = [];
  }

  for (const step of steps) {
    if (step.type === 'CHECKPOINT') {
      const summary = positiveTokens(step.output_tokens) || estimateStep(step);
      if (pendingCheckpoint !== undefined) {
        compactionSavedTokens += Math.max(0, pendingCheckpoint - sum());
      }
      pendingCheckpoint = stepPrompt(step) || sum();
      compactionCount += 1;
      resetWindow(summary);
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const input = stepPrompt(step);
      if (!input) continue;
      if (!firstPrompt) {
        firstPrompt = input;
        if (sum() > Math.floor(input * 0.85)) reconcile(Math.floor(input * 0.85));
        fixedSystem = input - sum();
      }
      if (pendingCheckpoint !== undefined) {
        compactionSavedTokens += Math.max(0, pendingCheckpoint - input);
        pendingCheckpoint = undefined;
      } else if (latest && stepPrompt(latest) - input > Math.max(5000, stepPrompt(latest) * 0.12)) {
        compactionCount += 1;
        compactionSavedTokens += stepPrompt(latest) - input;
        resetWindow(0);
      }
      reconcile(input);
      latest = step;
      sessionInput += input;
      sessionCache += positiveTokens(step.cache_read_tokens);

      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      calls = toolCalls.map((call) => call?.name);
      const weights = toolCalls.map((call) => estimateText(JSON.stringify(call)));
      const totalWeight =
        weights.reduce((a, b) => a + b, 0) +
        estimateText(step.content) +
        estimateText(step.thinking);
      const output = positiveTokens(step.output_tokens);
      let toolOutput = 0;
      for (const [index, weight] of weights.entries()) {
        const allocation = weight && totalWeight ? Math.floor((output * weight) / totalWeight) : 0;
        addTool(calls[index], allocation);
        toolOutput += allocation;
      }
      totals.replies += output - toolOutput;
      continue;
    }

    const estimate = estimateStep(step);
    if (step.type === 'USER_INPUT') totals.messages += estimate;
    else if (step.source === 'SYSTEM' || step.type === 'SYSTEM_MESSAGE') totals.system += estimate;
    else if (step.type === 'GENERIC' || /^TOOL_(?:RESULT|OUTPUT|RESPONSE)$/.test(step.type)) {
      const pendingTool = calls.shift();
      addTool(step.tool_name ?? pendingTool, estimate);
    } else {
      totals.system += estimate;
    }
  }

  if (pendingCheckpoint !== undefined) {
    compactionSavedTokens += Math.max(0, pendingCheckpoint - sum());
  }
  if (!firstPrompt && steps.length && !compactionCount && sum()) {
    totals.system += 10_000;
  }

  const cacheReadTokens = pendingCheckpoint === undefined ? positiveTokens(latest?.cache_read_tokens) : 0;
  const cacheHitRate =
    latest && pendingCheckpoint === undefined ? ratio(cacheReadTokens, stepPrompt(latest)) : 0;
  const model =
    database.model || modelSlug(latest?.model) || selected || modelSlug(hookModel);
  const label = modelLabel(model);
  const ledgerLimit =
    positiveTokens(latest?.context_limit) ||
    positiveTokens(latest?.context_window) ||
    positiveTokens(latest?.max_context_tokens);
  const contextLimit =
    database.limit ||
    ledgerLimit ||
    (/^(?:gemini|claude|gpt)-/.test(model) && !model.includes('orchestrator')
      ? 256_000
      : FALLBACK_LIMIT);
  const usedTokens = sum();
  const usedPct = ratio(usedTokens, contextLimit);

  return {
    conversationId: id,
    available: usedTokens > 0,
    isEmpty: known && usedTokens === 0,
    updatedAt,
    usedTokens,
    contextLimit,
    usedPct,
    freeTokens: Math.max(0, contextLimit - usedTokens),
    model,
    modelLabel: label,
    cacheHitRate,
    cacheReadTokens,
    sessionCacheRate: ratio(sessionCache, sessionInput),
    compactionCount,
    compactionSavedTokens,
    buckets: {
      messages: { tokens: totals.messages, pct: ratio(totals.messages, usedTokens) },
      replies: { tokens: totals.replies, pct: ratio(totals.replies, usedTokens) },
      tools: { tokens: totals.tools, pct: ratio(totals.tools, usedTokens) },
      system: { tokens: totals.system, pct: ratio(totals.system, usedTokens) },
    },
    topTools: [...toolTokens]
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => ({ name, tokens: count })),
    skillsCount: counts.skillsCount ?? 0,
    mcpCount: counts.mcpCount ?? 0,
  };
}

export function parseContext(text: string): Omit<ContextSummary, 'etag'> | null {
  const steps = parseSteps(text);
  return steps.length ? summarize(steps) : null;
}

export interface ContextEngineOptions {
  directory?: string;
  home?: string;
  activeConversationPath?: string;
  clock?: () => number;
  pollMs?: number;
}

interface ConversationTarget {
  id: string | null | undefined;
  brain?: string;
  appDataDir: string | null;
  hookModel?: string;
}

export function createContextEngine(options: ContextEngineOptions = {}) {
  const {
    directory,
    home = os.homedir(),
    activeConversationPath,
    clock = Date.now,
    pollMs = DEFAULT_POLL_MS,
  } = options;

  const fileCache = new Map<string, { key: string; steps: TranscriptStep[] }>();
  const modelCache = new Map<string, { key: string; database: DatabaseMetadata; selected: string }>();
  const summaries = new Map<string, { key: string; summary: ContextSummary }>();
  const countsCache = new Map<string, { at: number; value: CustomizationCounts }>();
  let latestScan: { at: number; target: ConversationTarget } | undefined;
  let lastRead: { scope: string; at: number; result: ContextSummary } | undefined;

  function remember<V>(cache: Map<string, V>, key: string, value: V): V {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return value;
  }

  function readSteps(file: TranscriptFileInfo | null): TranscriptStep[] {
    if (!file) return [];
    const key = fingerprint(file.info);
    const cached = fileCache.get(file.path);
    if (cached?.key === key) return cached.steps;
    const steps = parseSteps(fs.readFileSync(file.path, 'utf8'));
    return remember(fileCache, file.path, { key, steps }).steps;
  }

  function readCounts(appDataDir: string, now: number): CustomizationCounts {
    const cached = countsCache.get(appDataDir);
    if (cached && now >= cached.at && now - cached.at < COUNTS_TTL_MS) return cached.value;
    return remember(countsCache, appDataDir, {
      at: now,
      value: customizationCounts(appDataDir, home),
    }).value;
  }

  function resolveBrains(preferredAppDataDir?: string) {
    if (directory) {
      return [{ brain: directory, appDataDir: path.dirname(directory) }];
    }
    const dirs = new Set<string>();
    if (preferredAppDataDir && safeStat(path.join(preferredAppDataDir, 'brain'))?.isDirectory()) {
      dirs.add(path.resolve(preferredAppDataDir));
    }
    for (const dir of findAppDataDirs({ home })) {
      dirs.add(path.resolve(dir));
    }
    return [...dirs].map((appDataDir) => ({ brain: path.join(appDataDir, 'brain'), appDataDir }));
  }

  function selectCurrent(now = clock()): ConversationTarget {
    if (latestScan && now >= latestScan.at && now - latestScan.at < pollMs) {
      return latestScan.target;
    }

    const activeRecord = activeConversationPath
      ? readActiveConversationRecord(activeConversationPath, now)
      : null;
    const brains = resolveBrains(activeRecord?.appDataDir);

    let newest: ConversationTarget = { id: undefined, appDataDir: brains[0]?.appDataDir ?? null };
    let newestMtime = -Infinity;
    for (const source of brains) {
      for (const entry of safeReaddir(source.brain)) {
        if (!entry.isDirectory() || !isValidId(entry.name)) continue;
        const files = transcriptFiles(source.brain, entry.name);
        const mtime = Math.max(-Infinity, ...files.map((file) => file?.info.mtimeMs ?? -Infinity));
        if (mtime > newestMtime) {
          newestMtime = mtime;
          newest = { ...source, id: entry.name };
        }
      }
    }

    let target = newest;
    if (
      activeRecord &&
      (newestMtime === -Infinity || activeRecord.updatedAt >= newestMtime - 2000)
    ) {
      const matchedBrain =
        brains.find((source) => safeStat(path.join(source.brain, activeRecord.conversationId))?.isDirectory()) ??
        (activeRecord.appDataDir
          ? { brain: path.join(activeRecord.appDataDir, 'brain'), appDataDir: activeRecord.appDataDir }
          : brains[0]);
      if (matchedBrain) {
        target = {
          id: activeRecord.conversationId,
          brain: matchedBrain.brain,
          appDataDir: matchedBrain.appDataDir,
          hookModel: activeRecord.modelName,
        };
      }
    }

    latestScan = { at: now, target };
    return target;
  }

  function readTarget(target: ConversationTarget, { force = false } = {}): ContextSummary {
    const { id, brain, appDataDir, hookModel = '' } = target;
    const now = clock();
    const scope = JSON.stringify([id, brain, appDataDir, hookModel]);
    if (!force && lastRead?.scope === scope && now >= lastRead.at && now - lastRead.at < pollMs) {
      return lastRead.result;
    }

    const [full, compact] = id && brain ? transcriptFiles(brain, id) : [null, null];
    const dbPath = id && appDataDir ? path.join(appDataDir, 'conversations', `${id}.db`) : null;
    const statePath = id && appDataDir ? path.join(appDataDir, 'antigravity_state.pbtxt') : null;
    const dbStat = dbPath ? safeStat(dbPath) : null;
    const walStat = dbPath ? safeStat(`${dbPath}-wal`) : null;
    const stateStat = statePath ? safeStat(statePath) : null;
    const modelKey = JSON.stringify([
      fingerprint(dbStat),
      fingerprint(walStat),
      fingerprint(stateStat),
    ]);

    try {
      let metadata = modelCache.get(scope);
      if (metadata?.key !== modelKey) {
        const database = dbStat?.size && dbPath ? readDatabase(dbPath) : {};
        let selected = '';
        if (stateStat?.isFile() && statePath && !database.model) {
          try {
            selected = selectedModel(fs.readFileSync(statePath, 'utf8'));
          } catch {
            database.retry = true;
          }
        }
        metadata = { key: modelKey, database, selected };
        if (!database.retry) remember(modelCache, scope, metadata);
      }

      const counts = appDataDir && id ? readCounts(appDataDir, now) : {};
      const key = JSON.stringify([
        fingerprint(full?.info),
        fingerprint(compact?.info),
        modelKey,
        metadata.database.model,
        metadata.database.limit,
        metadata.selected,
        hookModel,
        counts,
      ]);

      let cached = summaries.get(scope)?.key === key ? summaries.get(scope) : undefined;
      if (!cached) {
        const compactOlder = (compact?.info.mtimeMs ?? 0) < (full?.info.mtimeMs ?? 0);
        const steps = mergeSteps(readSteps(full), readSteps(compact), compactOlder);
        const summary = summarize(steps, {
          id: id ?? null,
          known: id !== undefined,
          database: metadata.database,
          selected: metadata.selected,
          hookModel,
          counts,
          updatedAt: Math.max(
            full?.info.mtimeMs ?? 0,
            compact?.info.mtimeMs ?? 0,
            dbStat?.mtimeMs ?? 0,
            walStat?.mtimeMs ?? 0,
            stateStat?.mtimeMs ?? 0,
          ),
        });
        const etag = createHash('sha256')
          .update(JSON.stringify([scope, key, summary]))
          .digest('hex');
        cached = remember(summaries, scope, { key, summary: { ...summary, etag } });
      }

      lastRead = { scope, at: now, result: cached.summary };
      return cached.summary;
    } catch {
      const fallback = summaries.get(scope)?.summary;
      if (fallback) return fallback;
      const empty = summarize([], { id: id ?? null, known: false });
      return { ...empty, etag: '' };
    }
  }

  function readCurrent(): ContextSummary | null {
    try {
      const target = selectCurrent();
      if (!target.id) return null;
      return readTarget(target);
    } catch {
      return null;
    }
  }

  return { selectCurrent, readTarget, readCurrent };
}

/* Reference Context Panel model enumeration
MIT License

Copyright (c) 2026 Ahmet Sahin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
