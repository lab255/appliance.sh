import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isWorkspaceInstall } from './workspace-install.mjs';

describe('isWorkspaceInstall', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-install-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const checkout = path.resolve(import.meta.dirname, '..');

  it('finds this source checkout', () => {
    expect(isWorkspaceInstall(checkout)).toBe(true);
  });

  it('knows a file that the published package does not contain', () => {
    const { files } = JSON.parse(fs.readFileSync(path.join(checkout, 'package.json'), 'utf8'));
    expect(files).not.toContain('src');
  });

  it.each([
    ['a global install of pnpm 10 that allows the build', '.pnpm/cli@1.0.0/node_modules/@appliance.sh/cli'],
    ['a workspace that uses the CLI', 'node_modules/@appliance.sh/cli'],
    ['a workspace with its own folder for packages', 'vendor/@appliance.sh/cli'],
  ])('downloads the program in %s', (_what, folder) => {
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "allowBuilds:\n  '@appliance.sh/cli': true\n");
    fs.writeFileSync(path.join(root, 'package.json'), '{"workspaces":["apps/*"]}');
    const installed = path.join(root, folder);
    fs.mkdirSync(path.join(installed, 'scripts'), { recursive: true });
    expect(isWorkspaceInstall(installed)).toBe(false);
  });
});
