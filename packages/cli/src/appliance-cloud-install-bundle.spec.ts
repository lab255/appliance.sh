import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('standalone cloud installer bundle', () => {
  it('loads the embedded CloudFormation YAML outside the workspace', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'appliance-cloud-bundle-'));
    const binary = join(directory, process.platform === 'win32' ? 'appliance.exe' : 'appliance');
    try {
      execFileSync('bun', ['build', 'src/appliance.ts', '--compile', `--outfile=${binary}`], {
        cwd: process.cwd(),
        stdio: 'pipe',
      });
      const help = execFileSync(binary, ['cloud', 'install', '--help'], {
        cwd: directory,
        encoding: 'utf8',
      });
      expect(help).toContain('install the Appliance control plane in AWS with CloudFormation');
      expect(help).toContain('--arch <architecture>');
    } finally {
      // Windows can hold the program's file for a moment after it exits. Not
      // rmSync: on Windows it does not retry when access is denied.
      await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }, 120_000);
});
