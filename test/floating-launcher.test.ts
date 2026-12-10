import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveFloatingBinary, toggleFloatingGauge } from '../src/server/floating-launcher.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockBinary(dir: string, name = 'mock-floating'): string {
  const binPath = path.join(dir, name);
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const arg = process.argv.find((a) => a.startsWith('--data_dir='));
const dataDir = arg ? arg.slice('--data_dir='.length) : process.cwd();
const pidFile = path.join(dataDir, 'floating.pid');
fs.writeFileSync(pidFile, String(process.pid));
process.on('SIGTERM', () => {
  try { fs.unlinkSync(pidFile); } catch {}
  process.exit(0);
});
setInterval(() => {}, 1000);
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    const pidFile = path.join(dir, 'floating.pid');
    if (fs.existsSync(pidFile)) {
      const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore if already exited.
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('floating-launcher', () => {
  it('resolves binary in priority order (env override, release macos, release, debug)', () => {
    const repoRoot = makeTempDir('floating-repo-');
    const debugBin = path.join(repoRoot, 'floating/src-tauri/target/debug/agy-usage-gauge-floating');
    const releaseBin = path.join(repoRoot, 'floating/src-tauri/target/release/agy-usage-gauge-floating');
    const macosBin = path.join(
      repoRoot,
      'floating/src-tauri/target/release/bundle/macos/Usage Gauge.app/Contents/MacOS/agy-usage-gauge-floating',
    );
    const envBin = path.join(repoRoot, 'custom-bin');

    assert.equal(resolveFloatingBinary(repoRoot), null);

    fs.mkdirSync(path.dirname(debugBin), { recursive: true });
    fs.writeFileSync(debugBin, '');
    assert.equal(resolveFloatingBinary(repoRoot), debugBin);

    fs.mkdirSync(path.dirname(releaseBin), { recursive: true });
    fs.writeFileSync(releaseBin, '');
    assert.equal(resolveFloatingBinary(repoRoot), releaseBin);

    fs.mkdirSync(path.dirname(macosBin), { recursive: true });
    fs.writeFileSync(macosBin, '');
    assert.equal(resolveFloatingBinary(repoRoot), macosBin);

    fs.writeFileSync(envBin, '');
    const prevEnv = process.env.USAGE_GAUGE_FLOATING_BIN;
    process.env.USAGE_GAUGE_FLOATING_BIN = envBin;
    try {
      assert.equal(resolveFloatingBinary(repoRoot), envBin);
    } finally {
      if (prevEnv === undefined) delete process.env.USAGE_GAUGE_FLOATING_BIN;
      else process.env.USAGE_GAUGE_FLOATING_BIN = prevEnv;
    }
  });

  it('returns missing binary message when not built', async () => {
    const repoRoot = makeTempDir('floating-missing-');
    const dataDir = makeTempDir('floating-data-');

    const statusRes = await toggleFloatingGauge({ dataDir, repoRoot, action: 'status' });
    assert.equal(statusRes.open, false);
    assert.equal(statusRes.available, false);
    assert.match(statusRes.message ?? '', /npm run build:floating/);

    const openRes = await toggleFloatingGauge({ dataDir, repoRoot, action: 'open' });
    assert.equal(openRes.open, false);
    assert.equal(openRes.available, false);
    assert.match(openRes.message ?? '', /npm run build:floating/);
  });

  it('cleans up stale PID files on status check', async () => {
    const repoRoot = makeTempDir('floating-stale-');
    const dataDir = makeTempDir('floating-data-');
    const pidFile = path.join(dataDir, 'floating.pid');
    fs.writeFileSync(pidFile, '999999\n');

    const res = await toggleFloatingGauge({ dataDir, repoRoot, action: 'status' });
    assert.equal(res.open, false);
    assert.equal(fs.existsSync(pidFile), false);
  });

  it('supports open, status, close, and toggle with a mock executable', async () => {
    const repoRoot = makeTempDir('floating-mock-repo-');
    const dataDir = makeTempDir('floating-mock-data-');
    const mockBin = makeMockBinary(repoRoot);

    const openRes = await toggleFloatingGauge({
      dataDir,
      repoRoot,
      action: 'open',
      binaryPath: mockBin,
    });
    assert.equal(openRes.open, true);
    assert.equal(openRes.available, true);
    assert.ok(typeof openRes.pid === 'number' && openRes.pid > 0);

    const statusOpen = await toggleFloatingGauge({
      dataDir,
      repoRoot,
      action: 'status',
      binaryPath: mockBin,
    });
    assert.equal(statusOpen.open, true);
    assert.equal(statusOpen.pid, openRes.pid);

    const closeRes = await toggleFloatingGauge({
      dataDir,
      repoRoot,
      action: 'close',
      binaryPath: mockBin,
    });
    assert.equal(closeRes.open, false);
    assert.equal(closeRes.available, true);
    assert.equal(fs.existsSync(path.join(dataDir, 'floating.pid')), false);

    const toggleOpen = await toggleFloatingGauge({
      dataDir,
      repoRoot,
      action: 'toggle',
      binaryPath: mockBin,
    });
    assert.equal(toggleOpen.open, true);

    const toggleClose = await toggleFloatingGauge({
      dataDir,
      repoRoot,
      action: 'toggle',
      binaryPath: mockBin,
    });
    assert.equal(toggleClose.open, false);
    assert.equal(fs.existsSync(path.join(dataDir, 'floating.pid')), false);
  });
});
