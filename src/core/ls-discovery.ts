import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SERVICE = '/exa.language_server_pb.LanguageServerService/';

export interface LsEndpoint {
  baseUrl: string;
  csrfToken: string;
}

export interface DiscoveryOptions {
  daemonDirs?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  processDiscovery?: boolean;
}

function loopbackUrl(address: string): URL {
  const url = new URL(address.includes('://') ? address : `http://${address}`);
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Language server address must be a loopback HTTP(S) URL');
  }
  return url;
}

export function makeEndpoint(address: string, csrfToken: string): LsEndpoint {
  const url = loopbackUrl(address);
  if (!csrfToken.trim()) throw new Error('Language server CSRF token is missing');
  return { baseUrl: url.origin, csrfToken: csrfToken.trim() };
}

export async function callLs(
  endpoint: LsEndpoint,
  method: 'GetUserStatus' | 'RetrieveUserQuotaSummary',
  body: object,
  timeoutMs: number,
  fetchImpl?: typeof fetch,
): Promise<unknown> {
  const url = new URL(SERVICE + method, loopbackUrl(endpoint.baseUrl));
  const headers = { 'content-type': 'application/json', 'x-codeium-csrf-token': endpoint.csrfToken };
  if (fetchImpl || url.protocol === 'http:') {
    const response = await (fetchImpl ?? fetch)(url.toString(), {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    if (!response.ok) throw new Error(`Language server ${method} returned HTTP ${response.status}`);
    return response.json();
  }
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'POST', headers, rejectUnauthorized: false, signal: AbortSignal.timeout(timeoutMs),
    }, (response: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) request.destroy(new Error('Language server response too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`Language server ${method} returned HTTP ${response.statusCode}`));
          return;
        }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error(`Language server ${method} returned invalid JSON`)); }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

function validPort(value: unknown): number | null {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return pid === 0;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function daemonCandidates(dirs: string[], deadline: number): Promise<LsEndpoint[]> {
  const entries: Array<{ endpoint: LsEndpoint; mtime: number }> = [];
  for (const dir of dirs) {
    if (Date.now() >= deadline) break;
    let names: string[];
    try { names = await fs.readdir(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`[agy-usage-gauge] Cannot read daemon directory: ${(error as Error).message}`);
      }
      continue;
    }
    for (const name of names.filter((n) => /^hub_.*\.json$/i.test(n))) {
      if (Date.now() >= deadline) break;
      try {
        const file = path.join(dir, name);
        const [text, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
        const data = JSON.parse(text) as Record<string, unknown>;
        const token = typeof data.csrfToken === 'string' ? data.csrfToken : data.csrf_token;
        if (typeof token !== 'string' || !token.trim() || !isAlive(Number(data.pid) || 0)) continue;
        const httpPort = validPort(data.httpPort ?? data.port);
        const httpsPort = validPort(data.httpsPort);
        if (httpPort) entries.push({ endpoint: makeEndpoint(`http://127.0.0.1:${httpPort}`, token), mtime: stat.mtimeMs });
        if (httpsPort) entries.push({ endpoint: makeEndpoint(`https://127.0.0.1:${httpsPort}`, token), mtime: stat.mtimeMs });
      } catch {
        console.error('[agy-usage-gauge] Ignoring unreadable or invalid daemon descriptor');
      }
    }
  }
  return entries.sort((a, b) => b.mtime - a.mtime).map((entry) => entry.endpoint);
}

async function processCandidates(deadline: number): Promise<LsEndpoint[]> {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return [];
  const result: LsEndpoint[] = [];
  try {
    const { stdout } = await execFileAsync('ps', ['-u', String(process.getuid()), '-o', 'pid=,ppid=,command='], { timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 });
    for (const line of stdout.split('\n')) {
      if (Date.now() >= deadline || result.length >= 16) break;
      const match = line.trim().match(/^(\d+)\s+\d+\s+(.+)$/);
      if (!match || !/(?:language_server|(?:^|[\s/])(?:agy|antigravity-cli)(?:\s|$))/i.test(match[2])) continue;
      const token = match[2].match(/--csrf[-_]token(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i);
      if (!token) continue;
      const csrf = token[1] || token[2] || token[3];
      const portArg = match[2].match(/--(?:hub[-_]port|http[-_]port|https[-_]server[-_]port|server[-_]port)(?:=|\s+)["']?(\d+)/i);
      const ports: number[] = [];
      const explicitPort = validPort(portArg?.[1]);
      if (explicitPort) ports.push(explicitPort);
      else {
        try {
          const output = await execFileAsync('lsof', ['-Pan', '-p', match[1], '-iTCP', '-sTCP:LISTEN'], { timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL' });
          for (const portMatch of output.stdout.matchAll(/:(\d{1,5})\s+\(LISTEN\)/gi)) {
            const port = validPort(portMatch[1]);
            if (port) ports.push(port);
          }
        } catch { /* No accessible listening sockets for this process. */ }
      }
      for (const port of ports) {
        result.push(makeEndpoint(`http://127.0.0.1:${port}`, csrf), makeEndpoint(`https://127.0.0.1:${port}`, csrf));
      }
    }
  } catch (error) {
    console.error(`[agy-usage-gauge] Process discovery failed: ${(error as Error).message}`);
  }
  return result;
}

export async function discoverLsEndpoint(options: DiscoveryOptions = {}): Promise<LsEndpoint | null> {
  const base = process.env.ANTIGRAVITY_GEMINI_DIR?.trim() || path.join(os.homedir(), '.gemini');
  const dirs = options.daemonDirs ?? [
    path.join(base, 'antigravity', 'daemon'),
    path.join(base, 'antigravity-cli', 'daemon'),
  ];
  const timeout = options.timeoutMs ?? 800;
  if (timeout < 1) return null;
  const deadline = Date.now() + Math.min(timeout * 2, 1600);
  const probe = async (candidates: LsEndpoint[]) => {
    for (const candidate of candidates) {
      if (Date.now() >= deadline) break;
      try {
        const response = await callLs(candidate, 'GetUserStatus', {}, Math.min(timeout, deadline - Date.now()), options.fetchImpl);
        if (response && typeof response === 'object' && 'userStatus' in response &&
            response.userStatus && typeof response.userStatus === 'object') return candidate;
      } catch { /* Candidate is stale or unreachable. */ }
    }
    return null;
  };
  let cancelTimer: (() => void) | undefined;
  const search = async () => {
    const daemon = await probe(await daemonCandidates(dirs, deadline));
    if (daemon || options.processDiscovery === false || Date.now() >= deadline) return daemon;
    return probe(await processCandidates(deadline));
  };
  try {
    return await Promise.race([
      search(),
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
        cancelTimer = () => clearTimeout(timer);
      }),
    ]);
  } finally {
    cancelTimer?.();
  }
}
