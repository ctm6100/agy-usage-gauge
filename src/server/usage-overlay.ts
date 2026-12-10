import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HybridLiveProvider } from '../core/live-provider.js';

interface Target {
  type?: unknown;
  url?: unknown;
  webSocketDebuggerUrl?: unknown;
}

export function isSupportedTarget(target: Target, port: number): target is Target & { webSocketDebuggerUrl: string } {
  if (target.type !== 'page' || typeof target.url !== 'string' || typeof target.webSocketDebuggerUrl !== 'string') return false;
  let page: URL;
  let socket: URL;
  try {
    page = new URL(target.url);
    socket = new URL(target.webSocketDebuggerUrl);
  } catch {
    return false;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'];
  const isDesktop = page.protocol === 'https:' && loopback.includes(page.hostname);
  const isIde = page.protocol === 'vscode-file:' && page.hostname === 'vscode-app' &&
    /\/workbench(?:\.esm|-jetski-agent)?\.html$/i.test(page.pathname);
  return (isDesktop || isIde) && socket.protocol === 'ws:' && loopback.includes(socket.hostname) &&
    Number(socket.port) === port && !socket.username && !socket.password;
}

export function parseDebugPort(value: string): number | null {
  const firstLine = value.split(/\r?\n/, 1)[0].trim();
  if (!/^\d{1,5}$/.test(firstLine)) return null;
  const port = Number(firstLine);
  return port > 0 && port <= 65535 ? port : null;
}

function portFiles(): string[] {
  const explicit = process.env.ANTIGRAVITY_DEVTOOLS_PORT_FILE?.trim();
  if (explicit) return [explicit];
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') :
    process.platform === 'win32' ? process.env.APPDATA :
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  if (!base) return [];
  return ['Antigravity', 'Antigravity IDE'].map((name) => path.join(base, name, 'DevToolsActivePort'));
}

async function findDebugPort(): Promise<number | null> {
  for (const file of portFiles()) {
    try {
      const port = parseDebugPort(await fs.readFile(file, 'utf8'));
      if (port) return port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`[agy-usage-gauge] Cannot read debugger port file: ${(error as Error).message}`);
      }
    }
  }
  return null;
}

export class CdpSession {
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { result?: { value?: unknown }; exceptionDetails?: unknown }; error?: { message?: string } };
        if (typeof message.id !== 'number') return;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error || message.result?.exceptionDetails) pending.reject(new Error('Debugger evaluation failed'));
        else pending.resolve(message.result?.result?.value);
      } catch {
        console.error('[agy-usage-gauge] Invalid debugger response');
      }
    });
    socket.addEventListener('close', () => this.failPending());
    socket.addEventListener('error', () => this.failPending());
  }

  static async connect(url: string): Promise<CdpSession> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error('Debugger connection timed out')); }, 2000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Debugger connection failed')); }, { once: true });
    });
    return new CdpSession(socket);
  }

  get connected(): boolean { return this.socket.readyState === WebSocket.OPEN; }

  evaluate(expression: string): Promise<unknown> {
    if (!this.connected) return Promise.reject(new Error('Debugger disconnected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Debugger evaluation timed out'));
      }, 2000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Debugger request failed'));
      }
    });
  }

  close(): void {
    this.failPending();
    this.socket.close();
  }

  private failPending(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Debugger disconnected'));
    }
    this.pending.clear();
  }
}

interface ConnectedTarget {
  session: CdpSession;
  revision: number;
  lastRefresh: number;
}

export async function startUsageOverlay(provider: HybridLiveProvider, overlayPath: string): Promise<() => void> {
  if (typeof WebSocket !== 'function') throw new Error('View Usage overlay requires Node.js 22 or newer');
  const script = await fs.readFile(overlayPath, 'utf8');
  const sessions = new Map<string, ConnectedTarget>();
  let busy = false;
  let stopped = false;
  let reported = '';

  const report = (message: string) => {
    if (message !== reported) {
      console.error(`[agy-usage-gauge] ${message}`);
      reported = message;
    }
  };
  const closeSessions = () => {
    for (const connection of sessions.values()) connection.session.close();
    sessions.clear();
  };

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const port = await findDebugPort();
      if (!port) {
        closeSessions();
        report('View Usage overlay waiting for Antigravity debugging to be enabled');
        return;
      }
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
      if (!response.ok) throw new Error(`Debugger target list returned HTTP ${response.status}`);
      const raw: unknown = await response.json();
      if (!Array.isArray(raw)) throw new Error('Invalid debugger target list');
      const targets = raw.filter((target): target is Target & { webSocketDebuggerUrl: string } =>
        !!target && typeof target === 'object' && isSupportedTarget(target as Target, port));
      const active = new Set(targets.map((target) => target.webSocketDebuggerUrl));
      for (const [url, connection] of sessions) {
        if (!active.has(url) || !connection.session.connected) {
          connection.session.close();
          sessions.delete(url);
        }
      }
      if (!targets.length) report('View Usage overlay waiting for an Antigravity window');
      for (const target of targets) {
        if (stopped) break;
        const url = target.webSocketDebuggerUrl;
        try {
          let connection = sessions.get(url);
          let initializeCache = false;
          if (!connection) {
            const session = await CdpSession.connect(url);
            if (stopped) { session.close(); break; }
            connection = { session, revision: -1, lastRefresh: 0 };
            sessions.set(url, connection);
            initializeCache = true;
          }
          let state = await connection.session.evaluate('window.__agyUsageGaugeOverlay?.heartbeat() ?? null') as { open?: unknown; revision?: unknown } | null;
          if (!state) {
            await connection.session.evaluate(script);
            state = await connection.session.evaluate('window.__agyUsageGaugeOverlay?.heartbeat() ?? null') as typeof state;
            initializeCache = true;
          }
          if (!state || typeof state.revision !== 'number' || !Number.isSafeInteger(state.revision)) throw new Error('Overlay did not initialize');
          if (initializeCache || (state.open === true && state.revision !== connection.revision)) {
            const cached = provider.getCachedPayload();
            await connection.session.evaluate(`window.__agyUsageGaugeOverlay?.update(${JSON.stringify(cached)})`);
          }
          report('View Usage overlay connected');
          if (state.open === true && (state.revision !== connection.revision || Date.now() - connection.lastRefresh >= 60_000)) {
            const payload = await provider.refreshFromLive();
            await connection.session.evaluate(`(()=>{const overlay=window.__agyUsageGaugeOverlay;const state=overlay?.heartbeat();if(state?.open&&state.revision===${state.revision})overlay.update(${JSON.stringify(payload)});})()`);
            connection.revision = state.revision;
            connection.lastRefresh = Date.now();
          }
        } catch (error) {
          report(`View Usage overlay connection failed: ${(error as Error).message}`);
          sessions.get(url)?.session.close();
          sessions.delete(url);
        }
      }
    } catch (error) {
      closeSessions();
      report(`View Usage overlay unavailable: ${(error as Error).message}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, 2000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const connection of sessions.values()) {
      void connection.session.evaluate('window.__agyUsageGaugeOverlay?.dispose()').catch(() => {}).finally(() => connection.session.close());
    }
    sessions.clear();
  };
}
