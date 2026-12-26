import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// `appliance build` and `appliance deploy` with --directory / --file, called
// from a folder that has an app, a stack and a zip of its own.

const cli = path.resolve('src/appliance.ts');
let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-folder-')));
  for (const [dir, name] of [
    ['.', 'root'],
    ['web', 'web'],
  ]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    const manifest = { manifest: 'v1', type: 'container', name, port: 80, scripts: { build: 'node script.js' } };
    fs.writeFileSync(path.join(root, dir, 'appliance.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, dir, 'Dockerfile'), 'FROM scratch\n');
    fs.writeFileSync(path.join(root, dir, 'script.js'), "require('fs').writeFileSync('built', '')");
  }
  const stack = { manifest: 'v1', type: 'stack', name: 'all', apps: [{ dir: 'web' }] };
  fs.writeFileSync(path.join(root, 'appliance.stack.json'), JSON.stringify(stack));
  fs.writeFileSync(path.join(root, 'appliance.zip'), 'old');
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function appliance(...args: string[]) {
  return spawnSync('bun', [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    // A profile that does not exist: nothing here may reach a server.
    env: { ...process.env, NO_COLOR: '1', APPLIANCE_PROFILE: 'none-of-these' },
  });
}

describe('build', () => {
  it.each([
    ['-d', 'web'],
    ['-f', 'web/appliance.json'],
  ])('builds in the folder that %s %s chooses', (...option) => {
    const result = appliance('build', ...option, '-o', 'out.zip');
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, 'web/built'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'built'))).toBe(false);
    // The zip's own path is still from here.
    expect(fs.existsSync(path.join(root, 'out.zip'))).toBe(true);
  });

  it.each([
    ['.', ['-f', 'appliance.json']],
    ['web', ['-f', 'appliance.json', '-d', 'web']],
  ])('uses an appliance.json that is named, also next to a manifest in code: in %s, %j', (dir, option) => {
    fs.writeFileSync(path.join(root, dir, 'appliance.js'), 'export default {}');
    fs.rmSync(path.join(root, dir === '.' ? 'web' : '.', 'appliance.json'));
    const result = appliance('build', ...option, '-o', 'out.zip');
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, dir, 'built'))).toBe(true);
  });

  it('refuses a folder that does not exist', () => {
    const result = appliance('build', '-d', 'typo');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Folder not found: ${path.join(root, 'typo')}`);
  });
});

describe('deploy', () => {
  it('refuses a folder that does not exist', () => {
    const result = appliance('deploy', 'demo', 'dev', '-d', 'typo');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Folder not found: ${path.join(root, 'typo')}`);
  });

  it('looks for a stack in the chosen folder', () => {
    expect(appliance('deploy').stdout).toContain('deploying the whole stack');
    const result = appliance('deploy', '-d', 'web');
    expect(result.stdout).not.toContain('stack');
    expect(result.stderr).toContain('Not logged in');
  });

  it('deploys the manifest that --file names, not the stack next to it', () => {
    const result = appliance('deploy', '--file', 'appliance.json');
    expect(result.stdout).not.toContain('stack');
    expect(result.stderr).toContain('Not logged in');
  });

  it('takes --build from where it was called', () => {
    const result = appliance('deploy', 'demo', 'dev', '-d', 'web', '--build', 'missing.zip');
    expect(result.stderr).toContain(`Build not found: ${path.join(root, 'missing.zip')}`);
  });
});
