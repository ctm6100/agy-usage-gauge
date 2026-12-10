import { resolveDataDir } from '../core/data-dir.js';
import { HybridLiveProvider } from '../core/live-provider.js';
import { QuotaSourceConfigError, resolveQuotaSource } from '../core/quota-source.js';
import { formatQuotaSummary } from '../core/quota-summary.js';
import { UsageStore } from '../core/store.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const jsonOutput = argv.includes('--json');
  const cachedOnly = argv.includes('--cached');
  const source = resolveQuotaSource();
  const dataDir = resolveDataDir(argv);
  const provider = new HybridLiveProvider(new UsageStore(dataDir), { source });
  const payload = cachedOnly ? provider.getCachedPayload() : await provider.refreshFromLive();
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  const summary = formatQuotaSummary(payload);
  if (!summary.hasMeasurements) {
    process.stderr.write('Quota unavailable: no live data or measured snapshot. Check agy sign-in or the language-server environment.\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${summary.text}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof QuotaSourceConfigError
    ? error.message
    : 'Unable to refresh the quota snapshot. Check that the data directory is readable and writable.';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
