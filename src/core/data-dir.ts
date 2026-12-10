import os from 'node:os';
import path from 'node:path';

export function resolveDataDir(argv: string[], hook = false): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = arg.startsWith('--data_dir=')
      ? arg.slice('--data_dir='.length)
      : arg === '--data_dir' ? argv[i + 1] : undefined;
    if (value?.trim()) return value.trim();
  }
  const pluginData = hook ? process.env.PLUGIN_DATA?.trim() : undefined;
  if (pluginData) return pluginData;
  const envDir = process.env.USAGE_GAUGE_DATA_DIR?.trim();
  if (envDir) return envDir;
  return path.join(os.homedir(), hook
    ? '.gemini/antigravity/plugin_data/agy-usage-gauge'
    : '.gemini/config/plugins/agy-usage-gauge-data');
}
