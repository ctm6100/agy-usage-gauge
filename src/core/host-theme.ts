import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostThemeSnapshot } from './types.js';

export const HOST_THEME_FILE = 'host-theme.json';

export const HOST_THEME_VARIABLE_ALLOWLIST = [
  '--color-background-primary',
  '--color-background-secondary',
  '--color-background-tertiary',
  '--color-background-info',
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-info',
  '--color-border-primary',
  '--color-border-info',
  '--color-ring-primary',
  '--color-text-success',
  '--color-text-warning',
  '--color-text-danger',
  '--font-sans',
] as const;

const ALLOWED_KEYS = new Set<string>(HOST_THEME_VARIABLE_ALLOWLIST);
const UNSAFE_CSS_VALUE = /[;{}]|url\s*\(|expression\s*\(/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function isSafeCssValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return false;
  return !UNSAFE_CSS_VALUE.test(trimmed);
}

export function sanitizeHostTheme(raw: unknown): HostThemeSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const theme =
    record.theme === 'dark' || record.theme === 'light' ? record.theme : undefined;
  const variables: Record<string, string> = {};
  if (record.variables && typeof record.variables === 'object') {
    for (const [key, value] of Object.entries(record.variables as Record<string, unknown>)) {
      if (ALLOWED_KEYS.has(key) && isSafeCssValue(value)) {
        variables[key] = value.trim();
      }
    }
  }
  if (!theme && Object.keys(variables).length === 0) return null;
  const updatedAt =
    typeof record.updatedAt === 'string' && record.updatedAt.trim()
      ? record.updatedAt.trim()
      : undefined;
  return {
    ...(theme ? { theme } : {}),
    variables,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

let hostThemeWriteSeq = 0;

export function writeHostTheme(dataDir: string, raw: unknown): HostThemeSnapshot | null {
  const sanitized = sanitizeHostTheme(raw);
  if (!sanitized) return null;
  const snapshot: HostThemeSnapshot = {
    ...sanitized,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = path.join(dataDir, HOST_THEME_FILE);
  const tmp = `${target}.${process.pid}.${Date.now()}.${++hostThemeWriteSeq}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmp, target);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Rename already removed tmp.
    }
  }
  return snapshot;
}

function defaultAppStoragePath(): string {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json');
  }
  return path.join(home, '.config', 'Antigravity', 'app_storage.json');
}

function inferThemeFromHex(hex: string): 'dark' | 'light' {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b >= 0.55 ? 'light' : 'dark';
}

function readAppStorageFallback(appStoragePath: string): HostThemeSnapshot | null {
  try {
    const raw = JSON.parse(fs.readFileSync(appStoragePath, 'utf8')) as Record<string, unknown>;
    const surface =
      typeof raw?.hubSurfaceBackgroundColor === 'string'
        ? raw.hubSurfaceBackgroundColor.trim()
        : '';
    if (!HEX_COLOR_RE.test(surface)) return null;
    const theme = inferThemeFromHex(surface);
    const variables: Record<string, string> = {
      '--color-background-primary': surface,
      '--color-background-secondary': surface,
    };
    if (theme === 'dark' && raw['theme-preset-dark'] === 'Catppuccin') {
      variables['--color-ring-primary'] = '#C6A0F6';
    }
    return {
      theme,
      variables,
    };
  } catch {
    return null;
  }
}

export function readHostTheme(
  dataDir: string,
  opts: { appStoragePath?: string } = {},
): HostThemeSnapshot | null {
  const target = path.join(dataDir, HOST_THEME_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as unknown;
    const sanitized = sanitizeHostTheme(parsed);
    if (sanitized) return sanitized;
  } catch {
    // Missing or unreadable host-theme.json; fall back to Antigravity app_storage.json.
  }
  return readAppStorageFallback(opts.appStoragePath ?? defaultAppStoragePath());
}
