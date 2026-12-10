import { performance } from 'node:perf_hooks';
import { DEFAULT_CLI_TIMEOUT_MS, fetchCliQuotaSummary } from './cli-quota.js';
import {
  BUCKET_FIELDS, parseQuotaGroups, POOL_IDS, QUOTA_WINDOWS, quotaPercent, record, type QuotaPatch,
} from './quota-buckets.js';

const LANGUAGE_SERVER_TIMEOUT_MS = 2500;
export type QuotaSource = 'auto' | 'cli' | 'language-server';

export class QuotaSourceConfigError extends Error {}

export function resolveQuotaSource(value = process.env.USAGE_GAUGE_QUOTA_SOURCE): QuotaSource {
  if (value === undefined) return 'auto';
  if (value === 'auto' || value === 'cli' || value === 'language-server') return value;
  throw new QuotaSourceConfigError('Invalid USAGE_GAUGE_QUOTA_SOURCE: set it to auto, cli, or language-server.');
}

export interface LiveQuotaOptions {
  address?: string;
  csrfToken?: string;
  timeoutMs?: number;
  now?: Date;
  fetchImpl?: typeof fetch;
}

export function parseQuotaSummaryResponse(json: unknown, now = new Date()): QuotaPatch {
  return parseQuotaGroups(record(record(json)?.response)?.groups, now, 'language-server');
}

export async function fetchLiveQuotaSummary(opts: LiveQuotaOptions = {}): Promise<QuotaPatch | null> {
  const address = (opts.address ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrfToken = (opts.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!address || !csrfToken) return null;

  let json: unknown;
  try {
    const fetchFn = opts.fetchImpl ?? fetch;
    const res = await fetchFn(
      `http://${address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrfToken,
        },
        body: '{}',
        redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? LANGUAGE_SERVER_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    json = await res.json();
  } catch {
    // Unavailable or malformed live response; never log its credentials or contents.
    return null;
  }
  return parseQuotaSummaryResponse(json, opts.now);
}

export interface QuotaRefreshOptions extends LiveQuotaOptions {
  source?: QuotaSource;
  cliTimeoutMs?: number;
  totalTimeoutMs?: number;
  fetchCli?: typeof fetchCliQuotaSummary;
}

export async function fetchQuota(options: QuotaRefreshOptions = {}): Promise<QuotaPatch | null> {
  const source = options.source ?? resolveQuotaSource();
  const cliTimeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const lsTimeoutMs = options.timeoutMs ?? LANGUAGE_SERVER_TIMEOUT_MS;
  const deadline = performance.now() + (options.totalTimeoutMs ?? cliTimeoutMs + lsTimeoutMs);
  const timeLeft = (limit: number) => Math.max(0, Math.min(limit, Math.floor(deadline - performance.now())));
  const now = options.now ?? new Date();

  if (source !== 'language-server') {
    const timeoutMs = timeLeft(cliTimeoutMs);
    if (timeoutMs > 0) {
      const patch = await (options.fetchCli ?? fetchCliQuotaSummary)({ now, timeoutMs });
      if (hasQuotaMeasurements(patch)) return patch;
    }
  }
  if (source !== 'cli') {
    const timeoutMs = timeLeft(lsTimeoutMs);
    if (timeoutMs > 0) {
      const patch = await fetchLiveQuotaSummary({ ...options, now, timeoutMs });
      if (hasQuotaMeasurements(patch)) return patch;
    }
  }
  return null;
}

function hasQuotaMeasurements(patch: QuotaPatch | null): patch is QuotaPatch {
  return patch !== null && POOL_IDS.some((pool) => QUOTA_WINDOWS.some((window) =>
    quotaPercent(patch[pool]?.[BUCKET_FIELDS[window].remaining])));
}
