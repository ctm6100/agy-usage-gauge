import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAppDataDirs, mergeSteps, parseSteps, transcriptFiles, type TranscriptStep } from './context-engine.js';
import type { NanoBananaState, NanoBananaStatus } from './types.js';

const FIVE_HOURS_MS = 5 * 3_600_000;
const DEFAULT_LOOKBACK_MS = 6 * 3_600_000;
const DEFAULT_BUSY_TTL_MS = 15 * 60_000;
const DEFAULT_ERROR_TTL_MS = 10 * 60_000;
const DEFAULT_SCAN_THROTTLE_MS = 5_000;
const FILE_CACHE_LIMIT = 64;

const IMAGE_QUOTA_429_RE =
  /image generation quota exceeded[\s\S]*?(?:ResourceExhausted,\s*HTTP\s*429|RESOURCE_EXHAUSTED\s*\(code\s*429\))[\s\S]*?reset(?:s)?\s+(?:after|in)\s+((?:\d+h)?(?:\d+m)?(?:\d+s)?)/i;

const BASELINE_QUOTA_429_RE =
  /^(?:\s*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\s*)?(?:<SYSTEM_MESSAGE>\s*)?\[Message\]\s+timestamp=([0-9T:+\-.Z]+)\s+sender=system\b[^\n]*\bcontent=The subagent [^\n]*\(image-generator\)[^\n]*encountered an error[^\n]*RESOURCE_EXHAUSTED\s*\(code\s*429\):[^\n]*Resets?\s+in\s+((?:\d+h)?(?:\d+m)?(?:\d+s)?)/i;

const SERVER_BUSY_503_RE =
  /image failed to generate:[\s\S]*?(?:Unavailable,\s*HTTP\s*503|UNAVAILABLE\s*\(code\s*503\))[\s\S]*?(?:No capacity available for model\s+([\w.-]+))?/i;

const SERVER_ERROR_5XX_RE =
  /image failed to generate:[\s\S]*?(?:HTTP\s*(500|504)|code\s*(500|504)|\b(INTERNAL|DEADLINE_EXCEEDED)\b)/i;

const IMAGE_BLOCK_RE =
  /\b(IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION|IMAGE_OTHER|NO_IMAGE)\b/i;

const IMAGE_STEP_ERROR_PREFIX_RE =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?(?:Encountered error in (?:step|tool) execution:\s*)?image (?:generation quota exceeded|failed to generate)/i;
const SHELL_OUTPUT_PREFIX_RE =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?Command exited with code\b/i;
const STEP_ERROR_MARKER_RE = /Encountered error in step execution:|image failed to generate:|image generation quota exceeded/i;
const IMAGE_CONTEXT_RE = /image failed to generate:|generate_image/i;
const HEADER_COMPLETED_AT_RE = /^(?:Created At:\s*[0-9T:+\-.Z]+\r?\n)?Completed At:\s*([0-9T:+\-.Z]+)/i;
const HEADER_CREATED_AT_RE = /^Created At:\s*([0-9T:+\-.Z]+)/i;

const isValidId = (id: string): boolean =>
  id.length > 0 && id.length <= 128 && !/[^\w-]/.test(id);

function safeReaddir(targetPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function parseDurationMs(text: string | undefined): number | null {
  if (!text) return null;
  const trimmed = text.trim();
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(trimmed);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = (hours * 3600 + minutes * 60 + seconds) * 1000;
  return Number.isFinite(total) && total > 0 ? total : null;
}

type EventKind = 'quota_reached' | 'server_busy' | 'error' | 'blocked' | 'success';

interface ParsedEvent {
  kind: EventKind;
  at: number;
  seq: number;
  model?: string;
  resetAt?: string;
  quotaScope?: 'image_bucket' | 'baseline';
  httpStatus?: number;
  errorCode?: string;
  detail?: string;
}

interface FileSummary {
  key: string;
  events: Omit<ParsedEvent, 'seq'>[];
  callTimestamps: number[];
}

function stepText(step: TranscriptStep): string {
  const parts: string[] = [];
  if (typeof step.content === 'string' && step.content) parts.push(step.content);
  if (typeof step.error === 'string' && step.error) parts.push(step.error);
  if (typeof step.message === 'string' && step.message) parts.push(step.message);
  return parts.join('\n');
}

function isToolResultStep(step: TranscriptStep): boolean {
  const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
  return type === 'GENERIC' || type === 'TOOL_RESULT' || type === 'FUNCTION_RESPONSE';
}

function parseStepTimestamp(step: TranscriptStep, text: string, fallbackMs: number): number {
  const completedHeader = HEADER_COMPLETED_AT_RE.exec(text)?.[1];
  if (isToolResultStep(step) && completedHeader) {
    const ms = Date.parse(completedHeader);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof step.created_at === 'string') {
    const ms = Date.parse(step.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  if (completedHeader) {
    const ms = Date.parse(completedHeader);
    if (Number.isFinite(ms)) return ms;
  }
  const createdHeader = HEADER_CREATED_AT_RE.exec(text)?.[1];
  if (createdHeader) {
    const ms = Date.parse(createdHeader);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function isErrorStep(step: TranscriptStep): boolean {
  const status = typeof step.status === 'string' ? step.status.toUpperCase() : '';
  if (status === 'ERROR') return true;
  if (typeof step.error === 'string' && step.error.trim().length > 0) return true;
  return false;
}

function isSystemMessage(step: TranscriptStep): boolean {
  const source = typeof step.source === 'string' ? step.source.toUpperCase() : '';
  const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
  return source === 'SYSTEM' || type === 'SYSTEM_MESSAGE';
}

function classifySystemStep(step: TranscriptStep, text: string, at: number): Omit<ParsedEvent, 'seq'> | null {
  if (!isSystemMessage(step)) return null;
  const baseMatch = BASELINE_QUOTA_429_RE.exec(text);
  if (!baseMatch) return null;
  const msgMs = Date.parse(baseMatch[1]);
  const eventAt = Number.isFinite(msgMs) ? msgMs : at;
  const durMs = parseDurationMs(baseMatch[2]);
  if (durMs === null) return null;
  return {
    kind: 'quota_reached',
    at: eventAt,
    quotaScope: 'baseline',
    httpStatus: 429,
    errorCode: 'RESOURCE_EXHAUSTED',
    resetAt: new Date(eventAt + durMs).toISOString(),
    detail: 'Baseline quota reached (HTTP 429 RESOURCE_EXHAUSTED)',
  };
}

function classifyToolErrorStep(
  step: TranscriptStep,
  text: string,
  at: number,
  isKnownImageTool: boolean,
): Omit<ParsedEvent, 'seq'> | null {
  if (!isErrorStep(step)) return null;
  if (typeof step.exit_code === 'number' || SHELL_OUTPUT_PREFIX_RE.test(text)) return null;
  if (typeof step.tool_name === 'string' && step.tool_name !== 'generate_image') return null;

  const errorText = typeof step.error === 'string' && step.error.trim().length > 0
    ? step.error
    : text;

  if (!isKnownImageTool && !IMAGE_STEP_ERROR_PREFIX_RE.test(errorText)) {
    return null;
  }

  const imgQuotaMatch = IMAGE_QUOTA_429_RE.exec(errorText);
  if (imgQuotaMatch) {
    const durMs = parseDurationMs(imgQuotaMatch[1]);
    if (durMs !== null) {
      return {
        kind: 'quota_reached',
        at,
        quotaScope: 'image_bucket',
        httpStatus: 429,
        errorCode: 'RESOURCE_EXHAUSTED',
        resetAt: new Date(at + durMs).toISOString(),
        detail: 'Image quota exhausted (HTTP 429 RESOURCE_EXHAUSTED)',
      };
    }
  }

  const busyMatch = SERVER_BUSY_503_RE.exec(errorText);
  if (busyMatch) {
    const model = busyMatch[1] || 'gemini-nano-banana-3';
    return {
      kind: 'server_busy',
      at,
      model,
      httpStatus: 503,
      errorCode: 'UNAVAILABLE',
      detail: `Google server out of capacity for ${model} (not your quota)`,
    };
  }

  const serverErrMatch = SERVER_ERROR_5XX_RE.exec(errorText);
  if (serverErrMatch) {
    const codeStr = serverErrMatch[1] || serverErrMatch[2];
    const errToken = (serverErrMatch[3] || '').toUpperCase();
    const httpStatus = codeStr ? Number(codeStr) : errToken === 'DEADLINE_EXCEEDED' ? 504 : 500;
    const errorCode = errToken || (httpStatus === 504 ? 'DEADLINE_EXCEEDED' : 'INTERNAL');
    return {
      kind: 'error',
      at,
      httpStatus,
      errorCode,
      detail: `Transient image generation error (HTTP ${httpStatus} ${errorCode})`,
    };
  }

  if (isKnownImageTool || IMAGE_CONTEXT_RE.test(errorText)) {
    const blockMatch = IMAGE_BLOCK_RE.exec(errorText);
    if (blockMatch) {
      const errorCode = blockMatch[1].toUpperCase();
      return {
        kind: 'blocked',
        at,
        errorCode,
        detail: `Last image blocked (${errorCode})`,
      };
    }
  }

  return null;
}

function extractFileEvents(steps: TranscriptStep[], fallbackMs: number): { events: Omit<ParsedEvent, 'seq'>[]; callTimestamps: number[] } {
  const events: Omit<ParsedEvent, 'seq'>[] = [];
  const callTimestamps: number[] = [];
  const mappedTools = new Map<number, string>();
  const countedResultSteps = new Set<number>();

  // First pass: positionally map PLANNER_RESPONSE tool_calls to consecutive tool result steps
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!Array.isArray(step.tool_calls) || step.tool_calls.length === 0) continue;
    const text = stepText(step);
    const callAt = parseStepTimestamp(step, text, fallbackMs);

    for (let k = 0; k < step.tool_calls.length; k += 1) {
      const resultIdx = i + 1 + k;
      if (resultIdx >= steps.length) break;
      const next = steps[resultIdx];
      if (!isToolResultStep(next) || Array.isArray(next.tool_calls) || isSystemMessage(next)) break;
      const tc = step.tool_calls[k];
      if (tc && typeof tc.name === 'string') {
        mappedTools.set(resultIdx, tc.name);
      }
    }

    for (let k = 0; k < step.tool_calls.length; k += 1) {
      const tc = step.tool_calls[k];
      if (tc && tc.name === 'generate_image') {
        callTimestamps.push(callAt);
        const resultIdx = i + 1 + k;
        if (mappedTools.get(resultIdx) === 'generate_image') {
          countedResultSteps.add(resultIdx);
        }
      }
    }
  }

  // Second pass: classify system messages and image-tool results
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const text = stepText(step);
    const at = parseStepTimestamp(step, text, fallbackMs);

    const sysEvent = classifySystemStep(step, text, at);
    if (sysEvent) {
      events.push(sysEvent);
      continue;
    }

    const mappedTool = mappedTools.get(i) ?? (typeof step.tool_name === 'string' ? step.tool_name : undefined);
    if (mappedTool && mappedTool !== 'generate_image') continue;

    const errEvent = classifyToolErrorStep(step, text, at, mappedTool === 'generate_image');
    if (errEvent) {
      events.push(errEvent);
      if (!countedResultSteps.has(i)) {
        callTimestamps.push(at);
      }
      continue;
    }

    if (
      mappedTool === 'generate_image' &&
      isToolResultStep(step) &&
      !isErrorStep(step) &&
      !STEP_ERROR_MARKER_RE.test(text)
    ) {
      events.push({ kind: 'success', at, detail: 'Image generated successfully' });
      if (!countedResultSteps.has(i)) {
        callTimestamps.push(at);
      }
    }
  }

  return { events, callTimestamps };
}

function buildStatus(
  events: ParsedEvent[],
  callTimestamps: number[],
  now: number,
  busyTtlMs: number,
  errorTtlMs: number,
): NanoBananaStatus {
  const cutoff5h = now - FIVE_HOURS_MS;
  const recentCalls5h = callTimestamps.filter((ts) => ts >= cutoff5h && ts <= now + 60_000).length;

  let latest: ParsedEvent | undefined;
  for (const ev of events) {
    if (!latest || ev.at > latest.at || (ev.at === latest.at && ev.seq >= latest.seq)) {
      latest = ev;
    }
  }

  let state: NanoBananaState = 'ready';
  let model: string | undefined;
  let resetAt: string | undefined;
  let lastEventAt: string | undefined;
  let quotaScope: NanoBananaStatus['quotaScope'];
  let httpStatus: number | undefined;
  let errorCode: string | undefined;
  let detail: string | undefined;

  if (latest) {
    lastEventAt = new Date(latest.at).toISOString();
    const ageMs = Math.max(0, now - latest.at);
    if (latest.kind === 'quota_reached') {
      const resetMs = latest.resetAt ? Date.parse(latest.resetAt) : NaN;
      if (Number.isFinite(resetMs) && resetMs > now) {
        state = 'quota_reached';
        resetAt = latest.resetAt;
        quotaScope = latest.quotaScope;
        httpStatus = latest.httpStatus;
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    } else if (latest.kind === 'server_busy') {
      if (ageMs < busyTtlMs) {
        state = 'server_busy';
        model = latest.model;
        httpStatus = latest.httpStatus;
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    } else if (latest.kind === 'error') {
      if (ageMs < errorTtlMs) {
        state = 'error';
        httpStatus = latest.httpStatus;
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    } else if (latest.kind === 'blocked') {
      if (ageMs < errorTtlMs) {
        state = 'blocked';
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    }
  }

  if (state === 'ready') {
    detail = recentCalls5h > 0
      ? `Nano Banana ready · ${recentCalls5h} image ${recentCalls5h === 1 ? 'call' : 'calls'} in last 5h`
      : 'Nano Banana ready';
  }

  const etag = createHash('sha256')
    .update(JSON.stringify([state, model ?? '', resetAt ?? '', lastEventAt ?? '', recentCalls5h, httpStatus ?? '', errorCode ?? '']))
    .digest('hex')
    .slice(0, 16);

  return {
    state,
    ...(model ? { model } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(lastEventAt ? { lastEventAt } : {}),
    ...(quotaScope ? { quotaScope } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(detail ? { detail } : {}),
    recentCalls5h,
    etag,
  };
}

export interface NanoBananaTrackerOptions {
  directory?: string;
  home?: string;
  clock?: () => number;
  lookbackMs?: number;
  busyTtlMs?: number;
  errorTtlMs?: number;
  scanThrottleMs?: number;
}

export function createNanoBananaTracker(options: NanoBananaTrackerOptions = {}) {
  const {
    directory,
    home = os.homedir(),
    clock = Date.now,
    lookbackMs = DEFAULT_LOOKBACK_MS,
    busyTtlMs = DEFAULT_BUSY_TTL_MS,
    errorTtlMs = DEFAULT_ERROR_TTL_MS,
    scanThrottleMs = DEFAULT_SCAN_THROTTLE_MS,
  } = options;

  const fileCache = new Map<string, FileSummary>();
  let lastScan: { at: number; events: ParsedEvent[]; callTimestamps: number[] } | undefined;

  function rememberFile(filePath: string, summary: FileSummary): FileSummary {
    fileCache.delete(filePath);
    fileCache.set(filePath, summary);
    if (fileCache.size > FILE_CACHE_LIMIT) {
      const oldest = fileCache.keys().next().value;
      if (oldest !== undefined) fileCache.delete(oldest);
    }
    return summary;
  }

  function resolveBrains(): string[] {
    if (directory) return [directory];
    return findAppDataDirs({ home }).map((appDataDir) => path.join(appDataDir, 'brain'));
  }

  function scan(now: number): { events: ParsedEvent[]; callTimestamps: number[] } {
    if (lastScan && now >= lastScan.at && now - lastScan.at < scanThrottleMs) {
      return lastScan;
    }

    const cutoff = now - lookbackMs;
    const events: ParsedEvent[] = [];
    const callTimestamps: number[] = [];
    const candidates: Array<{
      full: ReturnType<typeof transcriptFiles>[0];
      compact: ReturnType<typeof transcriptFiles>[1];
      latestMtimeMs: number;
    }> = [];

    for (const brainDir of resolveBrains()) {
      for (const entry of safeReaddir(brainDir)) {
        if (!entry.isDirectory() || !isValidId(entry.name)) continue;
        const [full, compact] = transcriptFiles(brainDir, entry.name);
        if (!full && !compact) continue;
        const latestMtimeMs = Math.max(full?.info.mtimeMs ?? 0, compact?.info.mtimeMs ?? 0);
        if (latestMtimeMs < cutoff) continue;
        candidates.push({ full, compact, latestMtimeMs });
      }
    }

    candidates.sort((a, b) => a.latestMtimeMs - b.latestMtimeMs);

    let seq = 0;
    for (const { full, compact, latestMtimeMs } of candidates) {
      const shouldMerge = Boolean(full && compact && compact.info.mtimeMs > full.info.mtimeMs);
      const cacheId = shouldMerge ? `${full!.path}+compact` : (full ?? compact)!.path;
      const key = shouldMerge
        ? `${full!.info.mtimeMs}:${full!.info.size}|${compact!.info.mtimeMs}:${compact!.info.size}`
        : `${(full ?? compact)!.info.mtimeMs}:${(full ?? compact)!.info.size}`;

      let cached = fileCache.get(cacheId);
      if (cached?.key !== key) {
        try {
          const steps = shouldMerge
            ? mergeSteps(
                parseSteps(fs.readFileSync(full!.path, 'utf8')),
                parseSteps(fs.readFileSync(compact!.path, 'utf8')),
                false,
              )
            : parseSteps(fs.readFileSync((full ?? compact)!.path, 'utf8'));
          const extracted = extractFileEvents(steps, latestMtimeMs);
          cached = rememberFile(cacheId, { key, ...extracted });
        } catch {
          continue;
        }
      }
      for (const ev of cached.events) {
        events.push({ ...ev, seq });
        seq += 1;
      }
      callTimestamps.push(...cached.callTimestamps);
    }

    lastScan = { at: now, events, callTimestamps };
    return lastScan;
  }

  function readCurrent(nowArg?: Date | number): NanoBananaStatus {
    const now = nowArg instanceof Date ? nowArg.getTime() : typeof nowArg === 'number' ? nowArg : clock();
    try {
      const snapshot = scan(now);
      return buildStatus(snapshot.events, snapshot.callTimestamps, now, busyTtlMs, errorTtlMs);
    } catch {
      return buildStatus([], [], now, busyTtlMs, errorTtlMs);
    }
  }

  return { readCurrent };
}
