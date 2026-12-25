import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { restrictWindowsAcl } from './fs-acl.js';

const directories: string[] = [];

function secretFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-fs-acl-'));
  directories.push(directory);
  const file = path.join(directory, 'secret');
  fs.writeFileSync(file, 'secret');
  return file;
}

function entries(file: string): string[] {
  const listing = execFileSync('icacls', [file], { encoding: 'utf8', windowsHide: true });
  return listing
    .replace(file, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(':('));
}

afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe.skipIf(process.platform !== 'win32')('restrictWindowsAcl', () => {
  it('leaves full access for the three accepted accounts and nothing else', () => {
    const file = secretFile();
    // A new file inherits its entries. Later ones are explicit.
    for (const extra of [[], ['/grant', '*S-1-1-0:(R)'], ['/deny', '*S-1-5-32-546:(R)']]) {
      if (extra.length) execFileSync('icacls', [file, ...extra], { windowsHide: true });
      restrictWindowsAcl(file);
      const left = entries(file);
      expect(left).toHaveLength(3);
      for (const entry of left) expect(entry).toMatch(/:\(F\)$/);
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('secret');
  }, 20_000);

  it('never takes the file away from a process that reads it meanwhile', async () => {
    const file = secretFile();
    restrictWindowsAcl(file);
    const moduleUrl = new URL('../../dist/utils/fs-acl.js', import.meta.url).href;
    // Every other time there is a foreign entry to remove as well.
    const script = `import { execFileSync } from 'node:child_process';
import { restrictWindowsAcl } from ${JSON.stringify(moduleUrl)};
const file = ${JSON.stringify(file)};
for (let i = 0; i < 10; i++) {
  if (i % 2) execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
  restrictWindowsAcl(file);
}`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    let code: number | null | undefined;
    child.on('close', (value) => (code = value));

    const refused = new Set<string>();
    let reads = 0;
    while (code === undefined) {
      for (let i = 0; i < 20; i++, reads++) {
        try {
          fs.readFileSync(file);
        } catch (cause) {
          refused.add(String((cause as NodeJS.ErrnoException).code));
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(reads).toBeGreaterThan(100);
    expect([...refused]).toEqual([]);
  }, 60_000);
});
