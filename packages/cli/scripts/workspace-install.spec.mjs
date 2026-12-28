import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isWorkspaceInstall } from './workspace-install.mjs';

describe('isWorkspaceInstall', () => {
  let root;
  const folder = (...parts) => {
    const directory = path.join(root, ...parts);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-install-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('finds a source checkout', () => {
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), '');
    expect(isWorkspaceInstall(folder('packages', 'cli'))).toBe(true);
  });

  it('finds an npm or yarn workspace', () => {
    fs.writeFileSync(path.join(root, 'package.json'), '{"workspaces":["packages/*"]}');
    expect(isWorkspaceInstall(folder('packages', 'cli'))).toBe(true);
  });

  it('downloads the program in a global install of pnpm 10 that allows the build', () => {
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "allowBuilds:\n  '@appliance.sh/cli': true\n");
    expect(isWorkspaceInstall(folder('.pnpm', 'cli@1.0.0', 'node_modules', '@appliance.sh', 'cli'))).toBe(false);
  });

  it('downloads the program when the project that uses the CLI is a workspace', () => {
    fs.writeFileSync(path.join(root, 'package.json'), '{"workspaces":["apps/*"]}');
    expect(isWorkspaceInstall(folder('node_modules', '@appliance.sh', 'cli'))).toBe(false);
  });
});
