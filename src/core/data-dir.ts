import os from 'node:os';
import path from 'node:path';

export function resolveDataDir(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    const value = arg.startsWith('--data_dir=')
      ? arg.slice('--data_dir='.length)
      : arg === '--data_dir' && next && !next.startsWith('-') ? next : undefined;
    if (value?.trim()) return value.trim();
  }
  const envDir = process.env.USAGE_GAUGE_DATA_DIR?.trim();
  if (envDir) return envDir;
  const pluginData = process.env.PLUGIN_DATA?.trim();
  if (pluginData) return pluginData;
  return path.join(os.homedir(), '.gemini/antigravity/plugin_data/agy-usage-gauge');
}
