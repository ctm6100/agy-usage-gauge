import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAppDataDirs, parseSteps, transcriptFiles, type TranscriptStep } from './context-engine.js';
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
  /^\[Message\]\s+timestamp=([0-9T:+\-.Z]+)\s+sender=system\b[^\n]*\bcontent=The subagent [^\n]*\(image-generator\)[^\n]*encountered an error[^\n]*RESOURCE_EXHAUSTED\s*\(code\s*429\):[^\n]*Resets?\s+in\s+((?:\d+h)?(?:\d+m)?(?:\d+s)?)/im;

const SERVER_BUSY_503_RE =
  /image failed to generate:[\s\S]*?(?:Unavailable,\s*HTTP\s*503|UNAVAILABLE\s*\(code\s*503\))[\s\S]*?(?:No capacity available for model\s+([\w.-]+))?/i;

const SERVER_ERROR_5XX_RE =
  /image failed to generate:[\s\S]*?(?:HTTP\s*(500|504)|code\s*(500|504)|\b(INTERNAL|DEADLINE_EXCEEDED)\b)/i;

const IMAGE_BLOCK_RE =
  /\b(IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION|IMAGE_OTHER|NO_IMAGE)\b/i;

const STEP_ERROR_MARKER_RE = /Encountered error in step execution:|image failed to generate:|image generation quota exceeded/i;
const IMAGE_CONTEXT_RE = /image failed to generate:|generate_image/i;
const COMPLETED_AT_RE = /Completed At:\s*([0-9T:+\-.Z]+)/i;
const CREATED_AT_RE = /Created At:\s*([0-9T:+\-.Z]+)/i;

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
  model?: string;
  resetAt?: string;
  quotaScope?: 'image_bucket' | 'baseline';
  httpStatus?: number;
  errorCode?: string;
  detail?: string;
}

interface FileSummary {
  key: string;
  events: ParsedEvent[];
  callTimestamps: number[];
}

function stepText(step: TranscriptStep): string {
  const parts: string[] = [];
  if (typeof step.content === 'string' && step.content) parts.push(step.content);
  if (typeof step.error === 'string' && step.error) parts.push(step.error);
  if (typeof step.message === 'string' && step.message) parts.push(step.message);
  return parts.join('\n');
}

function parseStepTimestamp(step: TranscriptStep, text: string, fallbackMs: number): number {
  if (typeof step.created_at === 'string') {
    const ms = Date.parse(step.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  const completed = COMPLETED_AT_RE.exec(text)?.[1];
  if (completed) {
    const ms = Date.parse(completed);
    if (Number.isFinite(ms)) return ms;
  }
  const created = CREATED_AT_RE.exec(text)?.[1];
  if (created) {
    const ms = Date.parse(created);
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

function hasGenerateImageCall(step: TranscriptStep): boolean {
  if (step.tool_name === 'generate_image') return true;
  if (Array.isArray(step.tool_calls)) {
    return step.tool_calls.some((tc) => tc && tc.name === 'generate_image');
  }
  return false;
}

function classifyErrorStep(step: TranscriptStep, text: string, at: number): ParsedEvent | null {
  if (isSystemMessage(step)) {
    const baseMatch = BASELINE_QUOTA_429_RE.exec(text);
    if (baseMatch) {
      const msgMs = Date.parse(baseMatch[1]);
      const eventAt = Number.isFinite(msgMs) ? msgMs : at;
      const durMs = parseDurationMs(baseMatch[2]);
      if (durMs !== null) {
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
    }
  }

  if (!isErrorStep(step)) return null;

  const errorText = typeof step.error === 'string' && step.error.trim().length > 0
    ? step.error
    : text;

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

  if (IMAGE_CONTEXT_RE.test(errorText) || step.tool_name === 'generate_image') {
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

function extractFileEvents(steps: TranscriptStep[], fallbackMs: number): { events: ParsedEvent[]; callTimestamps: number[] } {
  const events: ParsedEvent[] = [];
  const callTimestamps: number[] = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const text = stepText(step);
    const at = parseStepTimestamp(step, text, fallbackMs);

    const errEvent = classifyErrorStep(step, text, at);
    if (errEvent) {
      events.push(errEvent);
      if (errEvent.quotaScope !== 'baseline') {
        // Count the failed image attempt if it wasn't already recorded by its preceding tool_calls step
        const prev = callTimestamps.at(-1);
        if (prev === undefined || Math.abs(at - prev) > 60_000) {
          callTimestamps.push(at);
        }
      }
      continue;
    }

    if (step.tool_name === 'generate_image' && !isErrorStep(step) && !STEP_ERROR_MARKER_RE.test(text)) {
      const prev = callTimestamps.at(-1);
      if (prev === undefined || Math.abs(at - prev) > 60_000) {
        callTimestamps.push(at);
      }
      events.push({ kind: 'success', at, detail: 'Image generated successfully' });
      continue;
    }

    if (Array.isArray(step.tool_calls) && step.tool_calls.some((tc) => tc && tc.name === 'generate_image')) {
      callTimestamps.push(at);
      // Pair this call with its immediately following result/error steps (within 3 steps)
      let foundError = false;
      let resultAt: number | null = null;
      const limit = Math.min(steps.length, i + 4);
      for (let j = i + 1; j < limit; j += 1) {
        const next = steps[j];
        const nextText = stepText(next);
        const nextAt = parseStepTimestamp(next, nextText, at);
        if (hasGenerateImageCall(next)) break;
        const nextErr = classifyErrorStep(next, nextText, nextAt);
        if (nextErr) {
          foundError = true;
          break;
        }
        if (isErrorStep(next)) {
          foundError = true;
          break;
        }
        const nextType = typeof next.type === 'string' ? next.type.toUpperCase() : '';
        if (nextType === 'GENERIC' || nextType === 'TOOL_RESULT' || nextType === 'FUNCTION_RESPONSE') {
          resultAt = nextAt;
          break;
        }
      }
      if (!foundError && resultAt !== null) {
        events.push({ kind: 'success', at: resultAt, detail: 'Image generated successfully' });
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
    if (!latest || ev.at > latest.at) {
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

    for (const brainDir of resolveBrains()) {
      for (const entry of safeReaddir(brainDir)) {
        if (!entry.isDirectory() || !isValidId(entry.name)) continue;
        const [full, compact] = transcriptFiles(brainDir, entry.name);
        const chosen = full ?? compact;
        if (!chosen) continue;
        if (chosen.info.mtimeMs < cutoff) continue;

        const key = `${chosen.info.mtimeMs}:${chosen.info.size}`;
        let cached = fileCache.get(chosen.path);
        if (cached?.key !== key) {
          try {
            const steps = parseSteps(fs.readFileSync(chosen.path, 'utf8'));
            const extracted = extractFileEvents(steps, chosen.info.mtimeMs);
            cached = rememberFile(chosen.path, { key, ...extracted });
          } catch {
            continue;
          }
        }
        events.push(...cached.events);
        callTimestamps.push(...cached.callTimestamps);
      }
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
