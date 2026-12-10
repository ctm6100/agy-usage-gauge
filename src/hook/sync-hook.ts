import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchLiveQuotaSummary } from '../core/live-provider.js';
import { UsageStore } from '../core/store.js';

const DEFAULT_DEBOUNCE_MS = 15_000;

export interface SyncHookOptions {
  dataDir: string;
  debounceMs?: number;
  force?: boolean;
  now?: Date;
  address?: string;
  csrfToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SyncHookResult {
  synced: boolean;
  reason?: 'debounced' | 'unavailable';
}

export function resolveHookDataDir(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      const value = arg.slice('--data_dir='.length).trim();
      if (value) return value;
    } else if (arg === '--data_dir' && i + 1 < argv.length) {
      const value = argv[i + 1].trim();
      if (value) return value;
    }
  }
  const envDir = process.env.USAGE_GAUGE_DATA_DIR?.trim();
  if (envDir) return envDir;

  const pluginData = process.env.PLUGIN_DATA?.trim();
  if (pluginData) return pluginData;

  return path.join(os.homedir(), '.gemini/antigravity/plugin_data/agy-usage-gauge');
}

export async function runSyncHook(opts: SyncHookOptions): Promise<SyncHookResult> {
  const now = opts.now ?? new Date();
  const debounceMs = opts.force ? 0 : (opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const stateExists = fs.existsSync(path.join(opts.dataDir, 'state.json'));
  const store = new UsageStore(opts.dataDir);

  if (stateExists && debounceMs > 0) {
    const state = store.getState();
    const geminiTs = Date.parse(state.pools.gemini.capturedAt);
    const claudeTs = Date.parse(state.pools.claude.capturedAt);
    const latestTs = Math.max(
      Number.isFinite(geminiTs) ? geminiTs : 0,
      Number.isFinite(claudeTs) ? claudeTs : 0,
      ...(state.dedicatedPools ?? []).map((pool) => Date.parse(pool.capturedAt) || 0),
    );
    if (latestTs > 0 && now.getTime() - latestTs < debounceMs) {
      return { synced: false, reason: 'debounced' };
    }
  }

  const patch = await fetchLiveQuotaSummary({
    address: opts.address,
    csrfToken: opts.csrfToken,
    timeoutMs: opts.timeoutMs ?? 1500,
    now,
    fetchImpl: opts.fetchImpl,
  });

  if (patch && (patch.gemini || patch.claude || patch.dedicatedPools?.length)) {
    store.updatePools(patch, now, patch.dedicatedPools ?? []);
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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let hookEventName = '';

  try {
    const rawStdin = (await readStdinWithTimeout()).trim();
    if (rawStdin) {
      const parsed = JSON.parse(rawStdin) as { hookEventName?: unknown };
      if (typeof parsed?.hookEventName === 'string') {
        hookEventName = parsed.hookEventName;
      }
    }
  } catch {
    // Fail open on malformed stdin
  }

  try {
    const dataDir = resolveHookDataDir(argv);
    const flags = parseCliFlags(argv);
    await runSyncHook({
      dataDir,
      force: flags.force,
      debounceMs: flags.debounceMs,
    });
  } catch {
    // Fail open: never block agent lifecycle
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
