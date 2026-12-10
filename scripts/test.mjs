import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const testDir = new URL('../test/', import.meta.url);
const files = readdirSync(testDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
  .map((entry) => `test/${entry.name}`)
  .sort();

if (files.length === 0) {
  console.error('No .test.ts files found in test/.');
  process.exitCode = 1;
} else {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: 'inherit',
  });
  if (result.error || result.signal) {
    console.error(result.error ?? `Test runner terminated by ${result.signal}.`);
  }
  process.exitCode = result.status ?? 1;
}
