import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

class StdioMcpClient {
  private proc: ReturnType<typeof spawn>;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, (msg: JsonRpcResponse) => void>();

  constructor(serverPath: string, dataDir: string, appHtmlPath: string) {
    this.proc = spawn(process.execPath, [serverPath, `--data_dir=${dataDir}`], {
      env: {
        ...process.env,
        USAGE_GAUGE_APP_HTML: appHtmlPath,
        USAGE_GAUGE_QUOTA_SOURCE: 'language-server',
        ANTIGRAVITY_LS_ADDRESS: '',
        ANTIGRAVITY_CSRF_TOKEN: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newlineIdx = this.buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (line) {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const resolve = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            resolve(msg);
          }
        }
        newlineIdx = this.buffer.indexOf('\n');
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin?.write(`${payload}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.proc.stdin?.write(`${payload}\n`);
  }

  close(): void {
    this.proc.kill();
  }
}

describe('agy-usage-gauge MCP server', () => {
  let tmpDir: string;
  let dataDir: string;
  let htmlPath: string;
  let client: StdioMcpClient;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-gauge-test-'));
    dataDir = path.join(tmpDir, 'data');
    htmlPath = path.join(tmpDir, 'app.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Usage Gauge Test</body></html>', 'utf8');

    const serverPath = path.resolve(process.cwd(), 'dist/src/server/index.js');
    client = new StdioMcpClient(serverPath, dataDir, htmlPath);
  });

  after(() => {
    client?.close();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('initializes, lists tools with UI metadata, reads app resource, and calls tools', async () => {
    const initRes = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.ok(initRes.result, 'initialize should return result');
    client.notify('notifications/initialized');

    const listRes = await client.request('tools/list');
    const tools = (listRes.result?.tools ?? []) as Array<{
      name: string;
      _meta?: Record<string, unknown>;
    }>;
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.deepEqual(
      [...byName.keys()].sort(),
      ['get_usage_state', 'open_usage_gauge', 'save_config', 'update_usage_snapshot'],
    );

    const openTool = byName.get('open_usage_gauge')!;
    assert.equal(
      (openTool._meta?.ui as { resourceUri?: string })?.resourceUri,
      'ui://usage-gauge/app.html',
    );
    assert.deepEqual(
      (openTool._meta?.['com.google.antigravity/ui'] as { entrypoints?: unknown[] })?.entrypoints,
      [
        { type: 'aux_pane', title: 'Usage Gauge' },
        { type: 'global', title: 'Usage Gauge' },
      ],
    );

    const saveTool = byName.get('save_config')!;
    assert.deepEqual((saveTool._meta?.ui as { visibility?: string[] })?.visibility, ['app']);

    const getTool = byName.get('get_usage_state')!;
    assert.deepEqual((getTool._meta?.ui as { visibility?: string[] })?.visibility, ['app']);

    const readRes = await client.request('resources/read', { uri: 'ui://usage-gauge/app.html' });
    const contents = (readRes.result?.contents ?? []) as Array<{
      uri: string;
      mimeType: string;
      text: string;
    }>;
    assert.equal(contents.length, 1);
    assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(contents[0].text.includes('Usage Gauge Test'));

    const openRes = await client.request('tools/call', {
      name: 'open_usage_gauge',
      arguments: {},
    });
    assert.ok(openRes.result?.structuredContent, 'open_usage_gauge should return structuredContent');
    assert.match(JSON.stringify(openRes.result?.content), /Weekly: unavailable/);

    const updateRes = await client.request('tools/call', {
      name: 'update_usage_snapshot',
      arguments: {
        gemini: { weeklyLeft: 72, resetDays: 2, resetHours: 5, fiveHourLeft: 95 },
      },
    });
    const updateSc = updateRes.result?.structuredContent as {
      timelines: { gemini: { pool: { weeklyLeft: number; fiveHourLeft: number } } };
    };
    assert.equal(updateSc.timelines.gemini.pool.weeklyLeft, 72);
    assert.equal(updateSc.timelines.gemini.pool.fiveHourLeft, 95);
    assert.match(JSON.stringify(updateRes.result?.content), /72% left \(cached, captured/);

    await client.request('tools/call', {
      name: 'save_config',
      arguments: {
        reservePct: 15,
        colorMode: 'used',
      },
    });

    const stateRes = await client.request('tools/call', {
      name: 'get_usage_state',
      arguments: {},
    });
    const stateSc = stateRes.result?.structuredContent as {
      config: { reservePct: number; colorMode: string };
    };
    assert.equal(stateSc.config.reservePct, 15);
    assert.equal(stateSc.config.colorMode, 'used');
  });

  it('rejects an invalid quota source on stderr without emitting protocol output', async () => {
    const serverPath = path.resolve(process.cwd(), 'dist/src/server/index.js');
    await assert.rejects(promisify(execFile)(process.execPath, [serverPath, `--data_dir=${dataDir}`], {
      env: { ...process.env, USAGE_GAUGE_QUOTA_SOURCE: 'private-value' },
    }), {
      code: 1,
      stdout: '',
      stderr: /Invalid USAGE_GAUGE_QUOTA_SOURCE: set it to auto, cli, or language-server\./,
    });
  });
});
