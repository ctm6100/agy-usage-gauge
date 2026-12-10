import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type FloatingAction = 'toggle' | 'open' | 'close' | 'status';

export interface FloatingGaugeOptions {
  dataDir: string;
  repoRoot: string;
  action?: FloatingAction;
  binaryPath?: string;
}

export interface FloatingGaugeResult {
  open: boolean;
  available: boolean;
  pid?: number;
  message?: string;
}

const MISSING_BINARY_MESSAGE =
  'Floating Tauri app is not built yet. Install Rust and run npm run build:floating.';

function pidFilePath(dataDir: string): string {
  return path.join(dataDir, 'floating.pid');
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function readLivePid(dataDir: string): number | null {
  const file = pidFilePath(dataDir);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (isProcessAlive(pid)) {
      return pid;
    }
  } catch {
    // Fall through to remove stale/unreadable PID file.
  }
  try {
    fs.unlinkSync(file);
  } catch {
    // Ignore cleanup errors.
  }
  return null;
}

function removePidFile(dataDir: string): void {
  const file = pidFilePath(dataDir);
  try {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

export function resolveFloatingBinary(repoRoot: string, overridePath?: string): string | null {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const candidates: string[] = [];

  if (overridePath?.trim()) {
    candidates.push(overridePath.trim());
  }
  const envBin = process.env.USAGE_GAUGE_FLOATING_BIN?.trim();
  if (envBin) {
    candidates.push(envBin);
  }

  candidates.push(
    path.join(
      repoRoot,
      'floating/src-tauri/target/release/bundle/macos/Usage Gauge.app/Contents/MacOS/agy-usage-gauge-floating',
    ),
    path.join(repoRoot, `floating/src-tauri/target/release/agy-usage-gauge-floating${ext}`),
    path.join(repoRoot, `floating/src-tauri/target/debug/agy-usage-gauge-floating${ext}`),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function toggleFloatingGauge(
  options: FloatingGaugeOptions,
): Promise<FloatingGaugeResult> {
  const { dataDir, repoRoot, binaryPath } = options;
  const action: FloatingAction = options.action ?? 'toggle';

  const livePid = readLivePid(dataDir);
  const resolvedBin = resolveFloatingBinary(repoRoot, binaryPath);

  if (action === 'status') {
    if (livePid !== null) {
      return { open: true, available: true, pid: livePid };
    }
    if (!resolvedBin) {
      return { open: false, available: false, message: MISSING_BINARY_MESSAGE };
    }
    return { open: false, available: true };
  }

  const shouldClose = action === 'close' || (action === 'toggle' && livePid !== null);
  if (shouldClose) {
    if (livePid !== null) {
      try {
        process.kill(livePid, 'SIGTERM');
      } catch {
        // Process may have already exited.
      }
      removePidFile(dataDir);
    }
    return {
      open: false,
      available: resolvedBin !== null || livePid !== null,
    };
  }

  // Action is 'open' or 'toggle' while currently closed.
  if (livePid !== null) {
    return { open: true, available: true, pid: livePid };
  }

  if (!resolvedBin) {
    return {
      open: false,
      available: false,
      message: MISSING_BINARY_MESSAGE,
    };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(resolvedBin, [`--data_dir=${dataDir}`], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      USAGE_GAUGE_REPO_ROOT: repoRoot,
    },
  });
  child.unref();

  const pid = child.pid;
  if (typeof pid === 'number' && pid > 0) {
    try {
      fs.writeFileSync(pidFilePath(dataDir), `${pid}\n`, 'utf8');
    } catch {
      // Ignore if Tauri app writes its own PID file concurrently.
    }
  }

  return {
    open: true,
    available: true,
    pid,
  };
}
