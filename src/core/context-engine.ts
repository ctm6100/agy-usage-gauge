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

type HeuristicBucketKey = 'messages' | 'tools' | 'system';

const HEURISTIC_KEYS: readonly HeuristicBucketKey[] = ['messages', 'tools', 'system'];
const MAX_EXTRA_HEURISTIC_RATIO = 0.6;
const MAX_EXTRA_MEDIA_TOKENS = 4_000;
const CALIBRATION_UNCERTAINTY_LIMIT = 4_000;
const MAX_MODEL_OFFSET = 60_000;

interface RawPart {
  est: Record<HeuristicBucketKey, number>;
  media: Record<HeuristicBucketKey, number>;
  ledger: { replies: number; tools: number; system: number };
  toolTokens: Map<string, number>;
}

const emptyRawPart = (): RawPart => ({
  est: { messages: 0, tools: 0, system: 0 },
  media: { messages: 0, tools: 0, system: 0 },
  ledger: { replies: 0, tools: 0, system: 0 },
  toolTokens: new Map(),
});

const cloneRawPart = (part: RawPart): RawPart => ({
  est: { ...part.est },
  media: { ...part.media },
  ledger: { ...part.ledger },
  toolTokens: new Map(part.toolTokens),
});

const rawPartEstSum = (part: RawPart): number =>
  part.est.messages + part.est.tools + part.est.system;

const rawPartMediaSum = (part: RawPart): number =>
  part.media.messages + part.media.tools + part.media.system;

const rawPartLedgerSum = (part: RawPart): number =>
  part.ledger.replies + part.ledger.tools + part.ledger.system;

const rawPartSum = (part: RawPart): number =>
  rawPartEstSum(part) + rawPartLedgerSum(part);

function mergeRawPartInto(dst: RawPart, src: RawPart): void {
  for (const key of HEURISTIC_KEYS) {
    dst.est[key] += src.est[key];
    dst.media[key] += src.media[key];
  }
  dst.ledger.replies += src.ledger.replies;
  dst.ledger.tools += src.ledger.tools;
  dst.ledger.system += src.ledger.system;
  for (const [name, count] of src.toolTokens) {
    if (count > 0) dst.toolTokens.set(name, (dst.toolTokens.get(name) ?? 0) + count);
  }
}

function addToolToPart(
  part: RawPart,
  name: string | undefined,
  count: number,
  kind: 'est' | 'ledger',
  mediaCount = 0,
): void {
  if (kind === 'est') {
    part.est.tools += count;
    if (mediaCount > 0) part.media.tools += mediaCount;
  } else {
    part.ledger.tools += count;
  }
  if (name && count > 0) {
    part.toolTokens.set(name, (part.toolTokens.get(name) ?? 0) + count);
  }
}

function apportion<K extends string>(
  keys: readonly K[],
  weights: Record<K, number>,
  target: number,
): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) out[key] = 0;
  const safeTarget = Math.max(0, Math.floor(target));
  if (!safeTarget || !keys.length) return out;

  let total = 0n;
  const nonNegWeights = keys.map((key) => {
    const w = weights[key] > 0 ? BigInt(Math.floor(weights[key])) : 0n;
    total += w;
    return w;
  });
  if (total === 0n) {
    out[keys[keys.length - 1]] = safeTarget;
    return out;
  }

  const targetBig = BigInt(safeTarget);
  const remainders: Array<{ key: K; index: number; rem: bigint }> = [];
  let assigned = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const num = nonNegWeights[i] * targetBig;
    const quotient = Number(num / total);
    out[keys[i]] = quotient;
    assigned += quotient;
    remainders.push({ key: keys[i], index: i, rem: num % total });
  }
  const leftover = safeTarget - assigned;
  if (leftover > 0) {
    remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.index - b.index));
    for (let i = 0; i < leftover; i += 1) {
      out[remainders[i].key] += 1;
    }
  }
  return out;
}

function scaleToolMap(
  toolTokens: Map<string, number>,
  oldTools: number,
  newTools: number,
): Map<string, number> {
  const scaled = new Map<string, number>();
  if (oldTools <= 0 || newTools <= 0) return scaled;
  const oldBig = BigInt(Math.floor(oldTools));
  const newBig = BigInt(Math.floor(newTools));
  for (const [name, count] of toolTokens) {
    if (count <= 0) continue;
    const value = Number((BigInt(Math.floor(count)) * newBig) / oldBig);
    if (value > 0) scaled.set(name, value);
  }
  return scaled;
}

function scaleRawPartInPlace(
  part: RawPart,
  target: number,
  opts: { clearMedia: boolean },
): void {
  const safeTarget = Math.max(0, Math.floor(target));
  const current = rawPartSum(part);
  const oldTools = part.est.tools + part.ledger.tools;

  if (opts.clearMedia) {
    part.media = { messages: 0, tools: 0, system: 0 };
  } else if (current > 0) {
    const curBig = BigInt(current);
    const tgtBig = BigInt(safeTarget);
    for (const key of HEURISTIC_KEYS) {
      if (part.media[key] > 0) {
        part.media[key] = Number((BigInt(part.media[key]) * tgtBig) / curBig);
      }
    }
  } else {
    part.media = { messages: 0, tools: 0, system: 0 };
  }

  const slots = [
    'estMessages',
    'estTools',
    'estSystem',
    'ledgerReplies',
    'ledgerTools',
    'ledgerSystem',
  ] as const;
  const scaled = apportion(
    slots,
    {
      estMessages: part.est.messages,
      estTools: part.est.tools,
      estSystem: part.est.system,
      ledgerReplies: part.ledger.replies,
      ledgerTools: part.ledger.tools,
      ledgerSystem: part.ledger.system,
    },
    safeTarget,
  );
  part.est.messages = scaled.estMessages;
  part.est.tools = scaled.estTools;
  part.est.system = scaled.estSystem;
  part.ledger.replies = scaled.ledgerReplies;
  part.ledger.tools = scaled.ledgerTools;
  part.ledger.system = scaled.ledgerSystem;
  part.toolTokens = scaleToolMap(part.toolTokens, oldTools, part.est.tools + part.ledger.tools);
}

function projectWindow(
  baseSystem: number,
  win: RawPart,
  target: number,
): { buckets: Record<ContextBucketKey, number>; toolTokens: Map<string, number> } {
  const safeBase = Math.max(0, Math.floor(baseSystem));
  const safeTarget = Math.max(0, Math.floor(target));
  const rawTools = win.est.tools + win.ledger.tools;
  const rawTotal = safeBase + rawPartSum(win);

  let buckets: Record<ContextBucketKey, number>;
  if (safeTarget <= rawTotal) {
    const reserve = Math.min(safeBase, Math.floor(safeTarget * 0.85));
    const budget = safeTarget - reserve;
    buckets = apportion(
      ['messages', 'replies', 'tools', 'system'] as const,
      {
        messages: win.est.messages,
        replies: win.ledger.replies,
        tools: rawTools,
        system: (safeBase - reserve) + win.ledger.system + win.est.system,
      },
      budget,
    );
    buckets.system += reserve;
  } else {
    buckets = {
      messages: win.est.messages,
      replies: win.ledger.replies,
      tools: rawTools,
      system: safeBase + win.ledger.system + win.est.system,
    };
    const surplus = safeTarget - rawTotal;
    const estSum = rawPartEstSum(win);
    const stage1 = estSum > 0 ? Math.min(surplus, Math.floor(estSum * MAX_EXTRA_HEURISTIC_RATIO)) : 0;
    if (stage1 > 0) {
      const add1 = apportion(HEURISTIC_KEYS, win.est, stage1);
      buckets.messages += add1.messages;
      buckets.tools += add1.tools;
      buckets.system += add1.system;
    }
    const mediaSum = rawPartMediaSum(win);
    const remAfter1 = surplus - stage1;
    const stage2 =
      mediaSum > 0 && remAfter1 > 0 ? Math.min(remAfter1, mediaSum * MAX_EXTRA_MEDIA_TOKENS) : 0;
    if (stage2 > 0) {
      const add2 = apportion(HEURISTIC_KEYS, win.media, stage2);
      buckets.messages += add2.messages;
      buckets.tools += add2.tools;
      buckets.system += add2.system;
    }
    buckets.system += remAfter1 - stage2;
  }

  return {
    buckets,
    toolTokens: scaleToolMap(win.toolTokens, rawTools, buckets.tools),
  };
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

  let win = emptyRawPart();
  let tail = emptyRawPart();
  let calls: Array<string | undefined> = [];
  let firstPrompt = 0;
  let anchorBase = 0;
  let activePrompt = 0;
  let latest: TranscriptStep | undefined;
  let lastKnownModel = '';
  let lastVisibleOutEst = 0;
  const modelOffsets = new Map<string, { offset: number; uncertainty: number }>();
  let pendingCheckpoint: number | undefined;
  let preCheckpoint: RawPart | undefined;
  let compactionCount = 0;
  let compactionSavedTokens = 0;
  let sessionInput = 0;
  let sessionCache = 0;

  const baseForModel = (m: string): number => {
    const minBase = Math.min(anchorBase, Math.max(4_000, Math.floor(anchorBase * 0.35)));
    const offset = m ? (modelOffsets.get(m)?.offset ?? 0) : 0;
    return Math.max(minBase, anchorBase + offset);
  };
  const activeBaseSystem = () => baseForModel(lastKnownModel);
  const clampAnchorForCap = (m: string, cap: number) => {
    const safeCap = Math.max(0, Math.floor(cap));
    if (baseForModel(m) <= safeCap) return;
    const offset = m ? (modelOffsets.get(m)?.offset ?? 0) : 0;
    if (offset >= 0) {
      anchorBase = Math.min(anchorBase, Math.max(0, safeCap - offset));
    } else {
      anchorBase = Math.max(0, Math.min(anchorBase, safeCap - offset));
      if (baseForModel(m) > safeCap) {
        anchorBase = Math.min(anchorBase, safeCap < 4_000 ? safeCap : Math.floor(safeCap / 0.35));
      }
    }
  };
  const currentUsed = () =>
    activePrompt > 0
      ? activePrompt + rawPartSum(tail)
      : (firstPrompt > 0 || compactionCount > 0 ? activeBaseSystem() : 0) +
        rawPartSum(win) +
        rawPartSum(tail);

  for (const step of steps) {
    if (step.type === 'CHECKPOINT') {
      const usedBefore = currentUsed();
      if (pendingCheckpoint !== undefined) {
        compactionSavedTokens += Math.max(0, pendingCheckpoint - usedBefore);
      }
      pendingCheckpoint = stepPrompt(step) || usedBefore;
      compactionCount += 1;
      preCheckpoint = cloneRawPart(win);
      mergeRawPartInto(preCheckpoint, tail);
      win = emptyRawPart();
      tail = emptyRawPart();
      activePrompt = 0;
      calls = [];
      if (!firstPrompt) anchorBase = 10_000;
      const exactSummary = positiveTokens(step.output_tokens);
      if (exactSummary > 0) tail.ledger.system = exactSummary;
      else tail.est.system = estimateStep(step);
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const input = stepPrompt(step);
      if (!input) {
        if (toolCalls.length) calls = toolCalls.map((call) => call?.name);
        continue;
      }

      const curModel = modelSlug(step.model);
      if (pendingCheckpoint !== undefined) {
        // Guard 2: skip offset calibration on the first PLANNER_RESPONSE after a CHECKPOINT.
        compactionSavedTokens += Math.max(0, pendingCheckpoint - input);
        pendingCheckpoint = undefined;
        if (!firstPrompt) firstPrompt = input;
        const effectiveModel = curModel || lastKnownModel;
        const tailSum = rawPartSum(tail);
        clampAnchorForCap(
          effectiveModel,
          tailSum <= input ? input - tailSum : Math.floor(input * 0.85),
        );
        const curBase = baseForModel(effectiveModel);
        const retained = Math.max(0, input - curBase - tailSum);
        if (preCheckpoint) {
          const keep = Math.min(retained, rawPartSum(preCheckpoint));
          if (keep > 0) {
            scaleRawPartInPlace(preCheckpoint, keep, { clearMedia: true });
            mergeRawPartInto(win, preCheckpoint);
          }
        }
        preCheckpoint = undefined;
        mergeRawPartInto(win, tail);
        tail = emptyRawPart();
        if (curModel) {
          if (!modelOffsets.size) modelOffsets.set(curModel, { offset: 0, uncertainty: 0 });
          lastKnownModel = curModel;
        }
      } else if (!firstPrompt) {
        firstPrompt = input;
        mergeRawPartInto(win, tail);
        tail = emptyRawPart();
        const cap = Math.floor(input * 0.85);
        if (rawPartSum(win) > cap) scaleRawPartInPlace(win, cap, { clearMedia: false });
        anchorBase = input - rawPartSum(win);
        if (curModel) {
          modelOffsets.set(curModel, { offset: 0, uncertainty: 0 });
          lastKnownModel = curModel;
        }
      } else if (latest) {
        const prevPrompt = stepPrompt(latest);
        const drop = prevPrompt - input;
        const modelChanged = Boolean(lastKnownModel && curModel && lastKnownModel !== curModel);
        const prevEntry = lastKnownModel ? modelOffsets.get(lastKnownModel) : undefined;
        const curEntry = curModel ? modelOffsets.get(curModel) : undefined;
        const bothCalibrated = Boolean(
          prevEntry &&
            prevEntry.uncertainty <= CALIBRATION_UNCERTAINTY_LIMIT &&
            curEntry &&
            curEntry.uncertainty <= CALIBRATION_UNCERTAINTY_LIMIT,
        );

        let isCompaction = false;
        let savedDelta = 0;
        // Guard 1: use dynDrop branch only when modelChanged && bothCalibrated.
        if (modelChanged && bothCalibrated) {
          const prevBase = baseForModel(lastKnownModel);
          const curBase = baseForModel(curModel);
          const prevDyn = Math.max(0, prevPrompt - prevBase);
          const effectivePrevDyn = prevDyn > 0 ? prevDyn : prevPrompt;
          const dynDrop = (prevPrompt - prevBase) - (input - curBase);
          if (dynDrop >= Math.max(15_000, effectivePrevDyn * 0.5)) {
            isCompaction = true;
            savedDelta = dynDrop;
          }
        } else {
          const dropThreshold = modelChanged
            ? Math.max(60_000, prevPrompt * 0.55)
            : Math.max(45_000, prevPrompt * 0.45);
          if (drop >= dropThreshold) {
            isCompaction = true;
            savedDelta = drop;
          }
        }

        if (isCompaction) {
          compactionCount += 1;
          compactionSavedTokens += Math.max(0, savedDelta);
          mergeRawPartInto(win, tail);
          tail = emptyRawPart();
          const effectiveModel = curModel || lastKnownModel;
          const cap = rawPartSum(win) > 0 ? Math.floor(input * 0.85) : input;
          clampAnchorForCap(effectiveModel, cap);
          const curBase = baseForModel(effectiveModel);
          scaleRawPartInPlace(win, Math.max(0, input - curBase), { clearMedia: true });
          if (curModel) lastKnownModel = curModel;
        } else {
          if (curModel && !modelOffsets.size) {
            modelOffsets.set(curModel, { offset: 0, uncertainty: 0 });
          } else if (modelChanged) {
            const tailLedger = rawPartLedgerSum(tail);
            const tailEst = rawPartEstSum(tail);
            const tailMedia = rawPartMediaSum(tail);
            const thoughtUncertainty = Math.max(
              0,
              positiveTokens(latest.output_tokens) - Math.ceil(lastVisibleOutEst * 1.6),
            );
            const diff = input - (prevPrompt + tailLedger + Math.round(tailEst * 1.25));
            const stepUncertainty = Math.max(
              1,
              Math.ceil(tailEst * 0.6) + tailMedia * MAX_EXTRA_MEDIA_TOKENS + thoughtUncertainty,
            );
            const clampOffset = (off: number, modelPrompt: number) =>
              Math.max(
                -MAX_MODEL_OFFSET,
                Math.min(Math.min(MAX_MODEL_OFFSET, modelPrompt - anchorBase), off),
              );

            if (prevEntry && (!curEntry || prevEntry.uncertainty + stepUncertainty < curEntry.uncertainty)) {
              modelOffsets.set(curModel, {
                offset: clampOffset(prevEntry.offset + diff, input),
                uncertainty: prevEntry.uncertainty + stepUncertainty,
              });
            }
            const refreshedCur = modelOffsets.get(curModel);
            const refreshedPrev = modelOffsets.get(lastKnownModel);
            if (
              refreshedCur &&
              (!refreshedPrev || refreshedCur.uncertainty + stepUncertainty < refreshedPrev.uncertainty)
            ) {
              modelOffsets.set(lastKnownModel, {
                offset: clampOffset(refreshedCur.offset - diff, prevPrompt),
                uncertainty: refreshedCur.uncertainty + stepUncertainty,
              });
            }
          }
          mergeRawPartInto(win, tail);
          tail = emptyRawPart();
          if (curModel) lastKnownModel = curModel;
        }
      }

      activePrompt = input;
      latest = step;
      sessionInput += input;
      sessionCache += positiveTokens(step.cache_read_tokens);

      calls = toolCalls.map((call) => call?.name);
      const weights = toolCalls.map((call) => estimateText(JSON.stringify(call)));
      const toolWeightSum = weights.reduce((a, b) => a + b, 0);
      const contentWeight = estimateText(step.content);
      const totalWeight = toolWeightSum + contentWeight + estimateText(step.thinking);
      const output = positiveTokens(step.output_tokens);
      let toolOutput = 0;
      for (const [index, weight] of weights.entries()) {
        const allocation = weight && totalWeight ? Math.floor((output * weight) / totalWeight) : 0;
        addToolToPart(tail, calls[index], allocation, 'ledger');
        toolOutput += allocation;
      }
      tail.ledger.replies += output - toolOutput;
      lastVisibleOutEst = toolWeightSum + contentWeight;
      continue;
    }

    const estimate = estimateStep(step);
    const mediaCount = Array.isArray(step.media) ? step.media.length : 0;
    if (step.type === 'USER_INPUT') {
      tail.est.messages += estimate;
      tail.media.messages += mediaCount;
    } else if (step.source === 'SYSTEM' || step.type === 'SYSTEM_MESSAGE') {
      tail.est.system += estimate;
      tail.media.system += mediaCount;
    } else if (
      step.type === 'GENERIC' ||
      /^TOOL_(?:RESULT|OUTPUT|RESPONSE)$/.test(step.type) ||
      Boolean(step.tool_name)
    ) {
      const pendingTool = calls.shift();
      addToolToPart(tail, step.tool_name ?? pendingTool, estimate, 'est', mediaCount);
    } else {
      tail.est.system += estimate;
      tail.media.system += mediaCount;
    }
  }

  let totals: Record<ContextBucketKey, number>;
  let toolTokens: Map<string, number>;
  if (activePrompt > 0) {
    const projected = projectWindow(activeBaseSystem(), win, activePrompt);
    totals = projected.buckets;
    toolTokens = projected.toolTokens;
    totals.messages += tail.est.messages;
    totals.replies += tail.ledger.replies;
    totals.tools += tail.est.tools + tail.ledger.tools;
    totals.system += tail.est.system + tail.ledger.system;
    for (const [name, count] of tail.toolTokens) {
      if (count > 0) toolTokens.set(name, (toolTokens.get(name) ?? 0) + count);
    }
  } else {
    const combined = cloneRawPart(win);
    mergeRawPartInto(combined, tail);
    totals = {
      messages: combined.est.messages,
      replies: combined.ledger.replies,
      tools: combined.est.tools + combined.ledger.tools,
      system:
        combined.est.system +
        combined.ledger.system +
        (compactionCount > 0 ? activeBaseSystem() : 0),
    };
    toolTokens = combined.toolTokens;
  }

  const sumTotals = () => totals.messages + totals.replies + totals.tools + totals.system;
  if (pendingCheckpoint !== undefined) {
    compactionSavedTokens += Math.max(0, pendingCheckpoint - sumTotals());
  }
  if (!firstPrompt && steps.length && !compactionCount && sumTotals()) {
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
  const usedTokens = sumTotals();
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
