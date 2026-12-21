import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readHostTheme, sanitizeHostTheme, writeHostTheme } from '../src/core/host-theme.js';

test('sanitizeHostTheme keeps allowlisted CSS variables and rejects unsafe values', () => {
  const sanitized = sanitizeHostTheme({
    theme: 'dark',
    variables: {
      '--color-background-primary': ' #24273A ',
      '--color-text-primary': '#CAD3F5',
      '--color-ring-primary': '#C6A0F6',
      '--font-sans': '"Google Sans", system-ui, sans-serif',
      '--unknown-var': '#ff0000',
      '--color-background-secondary': '#24273A; background: url(https://evil.test)',
      '--color-text-secondary': 'expression(alert(1))',
      '--color-border-primary': '#fff { color: red }',
    },
  });

  assert.deepEqual(sanitized, {
    theme: 'dark',
    variables: {
      '--color-background-primary': '#24273A',
      '--color-text-primary': '#CAD3F5',
      '--color-ring-primary': '#C6A0F6',
      '--font-sans': '"Google Sans", system-ui, sans-serif',
    },
  });

  assert.equal(sanitizeHostTheme({ variables: { '--unknown-var': '#000' } }), null);
  assert.equal(sanitizeHostTheme(null), null);
});

test('writeHostTheme and readHostTheme round-trip and fall back to app_storage.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-theme-'));
  try {
    const appStoragePath = path.join(tmpDir, 'app_storage.json');
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ hubSurfaceBackgroundColor: '#24273A', 'theme-preset-dark': 'Catppuccin' }),
      'utf8',
    );

    const fallbackDark = readHostTheme(tmpDir, { appStoragePath });
    assert.deepEqual(fallbackDark, {
      theme: 'dark',
      variables: {
        '--color-background-primary': '#24273A',
        '--color-background-secondary': '#24273A',
        '--color-ring-primary': '#C6A0F6',
      },
    });

    fs.writeFileSync(appStoragePath, JSON.stringify({ hubSurfaceBackgroundColor: '#F5F6FA' }), 'utf8');
    const fallbackLight = readHostTheme(tmpDir, { appStoragePath });
    assert.equal(fallbackLight?.theme, 'light');

    const written = writeHostTheme(tmpDir, {
      theme: 'dark',
      variables: {
        '--color-background-primary': '#24273A',
        '--color-background-secondary': '#1E2030',
        '--color-text-primary': '#CAD3F5',
        '--color-border-primary': '#363A4F',
      },
    });
    assert.ok(written?.updatedAt);

    const readBack = readHostTheme(tmpDir, { appStoragePath });
    assert.equal(readBack?.theme, 'dark');
    assert.equal(readBack?.variables['--color-background-secondary'], '#1E2030');
    assert.equal(readBack?.variables['--color-text-primary'], '#CAD3F5');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
