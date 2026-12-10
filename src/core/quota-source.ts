import { performance } from 'node:perf_hooks';
import { DEFAULT_CLI_TIMEOUT_MS, fetchCliQuotaSummary } from './cli-quota.js';
import { callLs, discoverLsEndpoint, makeEndpoint } from './ls-discovery.js';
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
  daemonDirs?: string[];
  processDiscovery?: boolean;
}

export function parseQuotaSummaryResponse(json: unknown, now = new Date()): QuotaPatch {
  const data = record(record(json)?.response ?? json);
  return parseQuotaGroups(data?.groups ?? (Array.isArray(data?.buckets) ? [data] : undefined), now, 'language-server');
}

export async function fetchLiveQuotaSummary(opts: LiveQuotaOptions = {}): Promise<QuotaPatch | null> {
  const address = (opts.address ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrfToken = (opts.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  const explicit = opts.address !== undefined || opts.csrfToken !== undefined || Boolean(address || csrfToken);
  if (explicit && (!address || !csrfToken)) return null;
  const deadline = performance.now() + (opts.timeoutMs ?? LANGUAGE_SERVER_TIMEOUT_MS);
  const timeLeft = () => Math.floor(deadline - performance.now());

  let json: unknown;
  try {
    const endpoint = explicit ? makeEndpoint(address, csrfToken) : await discoverLsEndpoint({
      daemonDirs: opts.daemonDirs,
      processDiscovery: opts.processDiscovery,
      timeoutMs: Math.min(800, Math.floor(timeLeft() / 3)),
      fetchImpl: opts.fetchImpl,
    });
    const timeoutMs = timeLeft();
    if (!endpoint || timeoutMs < 1) return null;
    json = await callLs(endpoint, 'RetrieveUserQuotaSummary', { forceRefresh: true }, timeoutMs, opts.fetchImpl);
  } catch {
    // Unavailable or malformed live response; never log its credentials or contents.
    return null;
  }
  const patch = parseQuotaSummaryResponse(json, opts.now);
  return hasQuotaMeasurements(patch) ? patch : null;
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
  return patch !== null && [
    ...POOL_IDS.map((pool) => patch[pool]), ...(patch.dedicatedPools ?? []),
  ].some((pool) => QUOTA_WINDOWS.some((window) => quotaPercent(pool?.[BUCKET_FIELDS[window].remaining])));
}
