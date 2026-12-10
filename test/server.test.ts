import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { build } from 'esbuild';
import { after, before, describe, it } from 'node:test';
import { CdpSession, parseDebugPort, isSupportedTarget } from '../src/server/usage-overlay.js';
import { computeStructuredPayload, createSnapshotFromCountdown } from '../src/core/pacing.js';
import { DEFAULT_CONFIG } from '../src/core/store.js';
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

  constructor(serverPath: string, dataDir: string, appHtmlPath: string, overrides: NodeJS.ProcessEnv = {}) {
    this.proc = spawn(process.execPath, [serverPath, `--data_dir=${dataDir}`], {
      env: {
        ...process.env,
        USAGE_GAUGE_APP_HTML: appHtmlPath,
        USAGE_GAUGE_QUOTA_SOURCE: 'language-server',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        ANTIGRAVITY_CSRF_TOKEN: '',
        USAGE_GAUGE_VIEW_USAGE_OVERLAY: '0',
        ...overrides,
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

  describe('experimental View Usage overlay', () => {
    it('sends and receives debugger evaluation requests', async () => {
      const server = http.createServer();
      server.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key'];
        assert.ok(key);
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        socket.on('data', (data: Buffer) => {
          if ((data[0] & 15) === 8) { socket.end(); return; }
          const length = data[1] & 127;
          assert.ok(length < 126);
          const mask = data.subarray(2, 6);
          const bytes = data.subarray(6, 6 + length);
          const decoded = Buffer.from(bytes.map((byte, index) => byte ^ mask[index % 4]));
          const request = JSON.parse(decoded.toString()) as { id: number; method: string; params: { expression: string } };
          assert.equal(request.method, 'Runtime.evaluate');
          assert.equal(request.params.expression, '1+1');
          const result = Buffer.from(JSON.stringify({ id: request.id, result: { result: { value: 2 } } }));
          socket.write(Buffer.concat([Buffer.from([0x81, result.length]), result]));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      try {
        const session = await CdpSession.connect(`ws://127.0.0.1:${address.port}/devtools/page/test`);
        assert.equal(await session.evaluate('1+1'), 2);
        session.close();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('accepts only local Antigravity debugger targets', () => {
      assert.equal(parseDebugPort('9222\n/devtools/browser/id'), 9222);
      assert.equal(parseDebugPort('9222garbage'), null);
      assert.equal(parseDebugPort('65536'), null);
      const target = { type: 'page', url: 'https://127.0.0.1:1234/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' };
      assert.equal(isSupportedTarget(target, 9222), true);
      assert.equal(isSupportedTarget({ ...target, webSocketDebuggerUrl: 'ws://example.com:9222/devtools/page/1' }, 9222), false);
      assert.equal(isSupportedTarget({ ...target, webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/1' }, 9222), false);
      assert.equal(isSupportedTarget({ ...target, url: 'https://example.com/' }, 9222), false);
      assert.equal(isSupportedTarget({ ...target, type: 'iframe' }, 9222), false);
    });

    it('opens above the model menu and still supports View Usage', async () => {
      const output = await build({
        entryPoints: ['src/ui/overlay.ts'], bundle: true, format: 'iife', platform: 'browser',
        write: false, define: { __GAUGE_OVERLAY_CSS__: JSON.stringify('') },
      });
      const elements: FakeElement[] = [];
      class FakeElement {
        textContent: string | null = '';
        innerHTML = '';
        className = '';
        type = '';
        style: { top?: string; left?: string; values: Record<string, string>; setProperty(name: string, value: string): void } = {
          values: {},
          setProperty(name, value) { this.values[name] = value; },
        };
        attrs: Record<string, string> = {};
        rect = { left: 700, right: 800, top: 850, height: 300 };
        isConnected = false;
        constructor() { elements.push(this); }
        setAttribute(): void {}
        getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
        closest(): FakeElement { return this; }
        getClientRects() { return [this.rect]; }
        addEventListener(): void {}
        append(...children: FakeElement[]): void {
          for (const child of children) child.isConnected = true;
        }
        remove(): void { this.isConnected = false; }
        attachShadow(): FakeElement { return new FakeElement(); }
        getBoundingClientRect() { return this.rect; }
      }
      const listeners = new Map<string, (event: unknown) => void>();
      const menu = new FakeElement();
      menu.rect = { left: 700, right: 1020, top: 400, height: 280 };
      const document = {
        body: new FakeElement(),
        createElement: () => new FakeElement(),
        getElementById: (id: string) => id === 'model-menu' ? menu : null,
        addEventListener: (name: string, handler: (event: unknown) => void) => listeners.set(name, handler),
        removeEventListener: (name: string) => listeners.delete(name),
      };
      let tick = () => {};
      let clock = new Date(2026, 11, 9, 12, 0).getTime();
      class ClockDate extends Date {
        constructor(...args: [] | [string | number] | [number, number, number]) {
          if (args.length === 0) super(clock);
          else if (args.length === 1) super(args[0]);
          else super(args[0], args[1], args[2]);
        }
        static now() { return clock; }
      }
      const window: { innerWidth: number; innerHeight: number; setInterval: (fn: () => void) => number; clearInterval: () => void; requestAnimationFrame: (fn: () => void) => number; addEventListener: () => void; removeEventListener: () => void; __agyUsageGaugeOverlay?: { heartbeat(): { open: boolean; revision: number }; update(payload: unknown): void; dispose(): void } } = {
        innerWidth: 1200, innerHeight: 900, setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => {},
        requestAnimationFrame: (fn) => { fn(); return 1; }, addEventListener: () => {}, removeEventListener: () => {},
      };
      vm.runInNewContext(output.outputFiles[0].text, { document, window, Element: FakeElement, Date: ClockDate });
      const overlay = window.__agyUsageGaugeOverlay;
      assert.ok(overlay);
      const now = new Date(2026, 11, 9, 12, 0);
      const payload = computeStructuredPayload({
        config: DEFAULT_CONFIG,
        pools: {
          gemini: createSnapshotFromCountdown('gemini', 'Gemini', 67, 3, 0, 52, now),
          claude: createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 0, 100, now),
        },
      }, [], now);
      overlay.update({ ...payload, source: 'partial', freshBuckets: { gemini: ['weekly'] } });
      const opener = new FakeElement();
      opener.textContent = 'View Usage';
      listeners.get('click')?.({ composedPath: () => [opener] });
      assert.equal(overlay.heartbeat().open, true);
      assert.equal(overlay.heartbeat().revision, 1);
      const content = elements.find((element) => element.className === 'overlay-content');
      assert.ok(content);
      assert.ok(content.innerHTML.includes('67%'));
      assert.ok(content.innerHTML.includes('Cached'));
      assert.ok(content.innerHTML.includes('Claude & GPT'));
      overlay.update({ ...payload, source: 'partial', freshBuckets: { gemini: ['weekly'] } });
      assert.ok(content.innerHTML.includes('Live'));
      assert.match(content.innerHTML, /52% · Cached/);
      assert.ok(content.innerHTML.includes('<span class="tl-dot today"></span>Now</span>'));
      assert.ok(content.innerHTML.includes('title="Now 12:00"'));
      const before = content.innerHTML.match(/class="time-tick today" style="left: ([\d.]+)%/);
      clock += 60_000;
      overlay.heartbeat();
      tick();
      assert.ok(content.innerHTML.includes('title="Now 12:01"'));
      assert.ok(content.innerHTML.includes('Live'));
      const after = content.innerHTML.match(/class="time-tick today" style="left: ([\d.]+)%/);
      assert.ok(before && after && Number(after[1]) < Number(before[1]));
      const host = elements.find((element) => element.style.top !== undefined);
      assert.equal(host?.style.top, '592px');
      listeners.get('keydown')?.({ key: 'Escape' });
      assert.equal(overlay.heartbeat().open, false);

      const model = new FakeElement();
      model.isConnected = true;
      model.attrs = { 'aria-label': 'Select model, current: Gemini', 'aria-haspopup': 'menu', 'aria-expanded': 'true', 'aria-controls': 'model-menu' };
      listeners.get('click')?.({ composedPath: () => [model] });
      assert.equal(overlay.heartbeat().open, true);
      overlay.update(payload);
      const modelHost = elements.filter((element) => element.style.top !== undefined).at(-1);
      assert.equal(modelHost?.style.top, '92px');
      assert.equal(modelHost?.style.left, '700px');
      assert.equal(modelHost?.style.values['--overlay-max-height'], '384px');
      model.attrs['aria-expanded'] = 'false';
      listeners.get('click')?.({ composedPath: () => [model] });
      assert.equal(overlay.heartbeat().open, false);
      overlay.dispose();
      assert.equal(listeners.size, 0);
    });
  });

  after(() => {
    client?.close();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns cached UI data while a live refresh is still pending', async () => {
    let response: http.ServerResponse | undefined;
    let requestCount = 0;
    let receivedRequest: (() => void) | undefined;
    const received = new Promise<void>((resolve) => { receivedRequest = resolve; });
    const upstream = http.createServer((_req, res) => {
      requestCount += 1;
      response = res;
      receivedRequest?.();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    assert.ok(address && typeof address !== 'string');
    const uiClient = new StdioMcpClient(
      path.resolve(process.cwd(), 'dist/src/server/index.js'),
      path.join(tmpDir, 'cached-ui'),
      htmlPath,
      { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}`, ANTIGRAVITY_CSRF_TOKEN: 'test-token', USAGE_GAUGE_VIEW_USAGE_OVERLAY: '0' },
    );
    try {
      await uiClient.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      uiClient.notify('notifications/initialized');
      const first = await uiClient.request('tools/call', { name: 'open_usage_gauge', arguments: {} });
      assert.equal((first.result?.structuredContent as { source: string }).source, 'unavailable');
      assert.equal(requestCount, 0);

      const live = uiClient.request('tools/call', { name: 'get_usage_state', arguments: {} });
      await Promise.race([received, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Live request did not start')), 2000))]);
      const cached = await uiClient.request('tools/call', { name: 'get_usage_state', arguments: { refresh: false } });
      assert.equal((cached.result?.structuredContent as { source: string }).source, 'unavailable');
      assert.equal(requestCount, 1);
      assert.ok(response);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ groups: [{ displayName: 'Gemini', buckets: [
        { bucketId: 'gemini-weekly', remainingFraction: 0.6, resetTime: '2027-01-01T00:00:00Z' },
      ] }] }));
      const refreshed = await live;
      assert.equal((refreshed.result?.structuredContent as { source: string }).source, 'partial');

      const receivedAgain = new Promise<void>((resolve) => { receivedRequest = resolve; });
      const secondRefresh = uiClient.request('tools/call', { name: 'get_usage_state', arguments: {} });
      await Promise.race([receivedAgain, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Second live request did not start')), 2000))]);
      const reopened = await uiClient.request('tools/call', { name: 'open_usage_gauge', arguments: {} });
      const cachedPayload = reopened.result?.structuredContent as { source: string; pools: { gemini: { weeklyLeft: number } } };
      assert.equal(cachedPayload.source, 'cached');
      assert.equal(cachedPayload.pools.gemini.weeklyLeft, 60);
      assert.equal(requestCount, 2);
      assert.ok(response);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ groups: [{ displayName: 'Gemini', buckets: [
        { bucketId: 'gemini-weekly', remainingFraction: 0.5, resetTime: '2027-01-01T00:00:00Z' },
      ] }] }));
      const updated = await secondRefresh;
      assert.equal((updated.result?.structuredContent as { pools: { gemini: { weeklyLeft: number } } }).pools.gemini.weeklyLeft, 50);
    } finally {
      if (response && !response.writableEnded) response.end();
      uiClient.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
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

    const saveRes = await client.request('tools/call', {
      name: 'save_config',
      arguments: {
        reservePct: 15,
        colorMode: 'used',
        gemini: { weeklyLeft: 72, resetDays: 2, resetHours: 5, fiveHourLeft: 95 },
      },
    });
    const saveSc = saveRes.result?.structuredContent as {
      timelines: { gemini: { pool: { weeklyLeft: number; fiveHourLeft: number } } };
    };
    assert.equal(saveSc.timelines.gemini.pool.weeklyLeft, 72);
    assert.equal(saveSc.timelines.gemini.pool.fiveHourLeft, 95);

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
