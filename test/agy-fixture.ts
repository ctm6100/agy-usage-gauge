import fs from 'node:fs';
import path from 'node:path';

export function usageResponse(...buckets: Array<Record<string, unknown>>) {
  return { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets }] } } };
}

export function installFakeAgy(dir: string): NodeJS.ProcessEnv {
  const bin = path.join(dir, 'fake bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
const fs = require('node:fs');
fs.appendFileSync(process.env.AGY_TEST_LOG, args + '\\n');
const mode = process.env.AGY_TEST_MODE;
const primary = args === 'usage --json';
if (!primary && args !== '-p /usage --output-format json') process.exit(90);
const output = () => process.stdout.write(process.env.AGY_TEST_OUTPUT || '{}');
const unsupported = () => {
  console.error('Error: unknown command "usage" for "agy"');
  process.exitCode = 1;
};
if (primary && (mode === 'legacy' || mode === 'legacy-hang')) unsupported();
else if (primary && mode === 'slow-legacy') setTimeout(unsupported, 400);
else if (mode === 'slow-legacy') setTimeout(output, 500);
else if (mode === 'hang' || mode === 'legacy-hang') setTimeout(output, 10_000);
else if (mode === 'large') process.stdout.write('x'.repeat(2 * 1024 * 1024));
else if (mode === 'auth') {
  console.error('Sign-in required to use the usage command: secret-test-detail');
  process.exitCode = 1;
}
else if (mode === 'invalid') process.stdout.write('out: secret-test-detail');
else if (mode === 'flag') {
  console.error('Error: unknown flag --json');
  process.exitCode = 1;
}
else output();
`, { mode: 0o755 });
  return {
    ...process.env,
    HOME: dir,
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    AGY_TEST_LOG: path.join(dir, 'agy.log'),
    AGY_TEST_MODE: '',
    AGY_TEST_OUTPUT: '',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
    ANTIGRAVITY_CSRF_TOKEN: '',
    USAGE_GAUGE_QUOTA_SOURCE: 'auto',
    USAGE_GAUGE_DATA_DIR: '',
    PLUGIN_DATA: '',
  };
}
