import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseQuotaGroups, record, type QuotaPatch } from './quota-buckets.js';

const MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_CLI_TIMEOUT_MS = 5000;

export interface CliQuotaOptions {
  now?: Date;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

function resolveAgy(env: NodeJS.ProcessEnv): string | undefined {
  const windows = process.platform === 'win32';
  const pathKey = Object.keys(env).find((key) => windows ? key.toUpperCase() === 'PATH' : key === 'PATH');
  const directories = (pathKey ? (env[pathKey] ?? '') : '').split(path.delimiter);
  if (!windows) directories.push(path.join(env.HOME || homedir(), '.local', 'bin'));

  for (const dir of directories) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, windows ? 'agy.exe' : 'agy');
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, windows ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {
      // Not an executable candidate; continue searching PATH.
    }
  }
  return undefined;
}

export function parseCliQuotaResponse(json: unknown, now = new Date()): QuotaPatch {
  const response = record(json);
  const command = record(response?.command);
  if (command?.name !== 'usage' ||
    (response?.status !== undefined && response.status !== 'SUCCESS')) return {};
  return parseQuotaGroups(record(command.data)?.groups, now, 'cli');
}

function isUnsupportedUsageCommand(output: string): boolean {
  return /^(?:error:\s*)?(?:(?:unknown|unrecognized|unsupported|invalid|no such)\s+(?:sub)?command(?:\s+|:\s*)['"`]?usage['"`]?(?=$|[\s:.,])|['"`]?usage['"`]?\s+is\s+(?:not\s+a\s+(?:valid|recognized|supported)|an?\s+(?:unknown|unsupported))\s+(?:sub)?command\b)/im.test(output);
}

type CommandResult = { output: string } | { unsupported: boolean };

async function run(
  executable: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  if (timeoutMs < 1) return { unsupported: false };
  return new Promise((resolve) => {
    execFile(executable, args, {
      env,
      shell: false,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (!error) resolve({ output: stdout });
      else resolve({
        unsupported: !error.killed && typeof error.code === 'number' &&
          (isUnsupportedUsageCommand(stderr) || isUnsupportedUsageCommand(stdout)),
      });
    }).stdin?.end();
  });
}

export async function fetchCliQuotaSummary(opts: CliQuotaOptions = {}): Promise<QuotaPatch | null> {
  const deadline = performance.now() + (opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS);
  const timeLeft = () => Math.floor(deadline - performance.now());
  const env = opts.env ?? process.env;
  const executable = resolveAgy(env);
  if (!executable) return null;

  let result = await run(executable, ['usage', '--json'], timeLeft(), env);
  if ('unsupported' in result && result.unsupported) {
    result = await run(executable, ['-p', '/usage', '--output-format', 'json'], timeLeft(), env);
  }
  if (!('output' in result)) return null;

  try {
    return parseCliQuotaResponse(JSON.parse(result.output), opts.now);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
