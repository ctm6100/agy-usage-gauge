import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveHookAppDataDir,
  writeActiveConversationRecord,
  type HookPayloadLike,
} from '../core/context-engine.js';
import { resolveDataDir } from '../core/data-dir.js';
import { POOL_IDS, QUOTA_WINDOWS } from '../core/quota-buckets.js';
import {
  fetchQuota, QuotaSourceConfigError, resolveQuotaSource, type QuotaRefreshOptions,
} from '../core/quota-source.js';
import { UsageStore } from '../core/store.js';

const DEFAULT_DEBOUNCE_MS = 15_000;

export interface SyncHookOptions extends QuotaRefreshOptions {
  dataDir: string;
  debounceMs?: number;
  force?: boolean;
}

export interface SyncHookResult {
  synced: boolean;
  reason?: 'debounced' | 'unavailable';
}

export function resolveHookDataDir(argv: string[]): string {
  return resolveDataDir(argv);
}

export async function runSyncHook(opts: SyncHookOptions): Promise<SyncHookResult> {
  const source = opts.source ?? resolveQuotaSource();
  const now = opts.now ?? new Date();
  const debounceMs = opts.force ? 0 : (opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const stateExists = fs.existsSync(path.join(opts.dataDir, 'state.json'));
  const store = new UsageStore(opts.dataDir);

  if (stateExists && debounceMs > 0) {
    const state = store.getState();
    const pools = [...POOL_IDS.map((id) => state.pools[id]), ...(state.dedicatedPools ?? [])];
    const latestTs = Math.max(0, ...pools.flatMap((pool) => QUOTA_WINDOWS.map((window) =>
      Date.parse(pool.bucketCapturedAt?.[window] ?? '') || 0)));
    if (latestTs > 0 && now.getTime() - latestTs < debounceMs) {
      return { synced: false, reason: 'debounced' };
    }
  }

  const patch = await fetchQuota({
    ...opts,
    source,
    now,
    cliTimeoutMs: Math.min(opts.cliTimeoutMs ?? 2500, 2500),
    timeoutMs: Math.min(opts.timeoutMs ?? 1500, 1500),
    totalTimeoutMs: Math.min(opts.totalTimeoutMs ?? 4000, 4000),
  });

  if (patch) {
    store.updatePools(patch, now);
    return { synced: true };
  }

  return { synced: false, reason: 'unavailable' };
}

function readStdinWithTimeout(timeoutMs = 250): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onEnd);
        process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };

    const onEnd = () => finish();

    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onEnd);
  });
}

function parseCliFlags(argv: string[]): { force: boolean; debounceMs?: number } {
  let force = false;
  let debounceMs: number | undefined;
  for (const arg of argv) {
    if (arg === '--force') {
      force = true;
    } else if (arg.startsWith('--debounce_ms=')) {
      const parsed = Number(arg.slice('--debounce_ms='.length));
      if (Number.isFinite(parsed) && parsed >= 0) {
        debounceMs = parsed;
      }
    }
  }
  return { force, debounceMs };
}

function recordActiveConversationFromHook(dataDir: string, parsed: HookPayloadLike): void {
  const rawId = parsed.conversationId ?? parsed.conversation_id;
  if (typeof rawId !== 'string' || !rawId.trim()) return;
  const conversationId = rawId.trim();
  const rootId = parsed.rootConversationId ?? parsed.root_conversation_id;
  const parentId = parsed.parentConversationId ?? parsed.parent_conversation_id;
  const isChild = Boolean(
    parentId ||
    parsed.isSubagent === true ||
    (typeof rootId === 'string' && rootId && rootId !== conversationId),
  );
  if (isChild) return;

  const appDataDir = resolveHookAppDataDir(parsed) ?? undefined;
  const modelName =
    typeof parsed.modelName === 'string' && parsed.modelName.trim()
      ? parsed.modelName.trim()
      : undefined;

  writeActiveConversationRecord(path.join(dataDir, 'active-conversation.json'), {
    conversationId,
    ...(appDataDir ? { appDataDir } : {}),
    ...(modelName ? { modelName } : {}),
    updatedAt: Date.now(),
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let hookEventName = '';
  let parsedPayload: HookPayloadLike | null = null;

  try {
    const rawStdin = (await readStdinWithTimeout()).trim();
    if (rawStdin) {
      const parsed = JSON.parse(rawStdin) as HookPayloadLike;
      if (parsed && typeof parsed === 'object') {
        parsedPayload = parsed;
        if (typeof parsed.hookEventName === 'string') {
          hookEventName = parsed.hookEventName;
        }
      }
    }
  } catch {
    // Fail open on malformed stdin
  }

  const dataDir = resolveHookDataDir(argv);

  if (parsedPayload) {
    try {
      recordActiveConversationFromHook(dataDir, parsedPayload);
    } catch {
      // Fail open: never block agent lifecycle.
    }
  }

  if (hookEventName !== 'PreInvocation') {
    try {
      const flags = parseCliFlags(argv);
      await runSyncHook({
        dataDir,
        force: flags.force,
        debounceMs: flags.debounceMs,
      });
    } catch (error) {
      // Fail open: never block agent lifecycle.
      const message = error instanceof QuotaSourceConfigError ? error.message : 'Quota sync failed.';
      process.stderr.write(`[agy-usage-gauge] ${message}\n`);
    }
  }

  if (hookEventName === 'Stop') {
    process.stdout.write('{"decision":"stop"}\n');
  } else {
    process.stdout.write('{}\n');
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntrypoint) {
  void main();
}
