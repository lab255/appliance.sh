import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PINNED_RELEASE_TRUST } from '@appliance.sh/sdk';

// A VM with a cluster from a release that did not yet keep the release key
// with the VM. Its folder and the api-server beside it are as they were left.

const { home, calls, staging, engine } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-older-machine-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPLIANCE_VM = 'engine';
  return { home, calls: [] as string[][], staging: { run: () => {} }, engine: { up: 0 } };
});
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawnSync: (program: string, args: string[]) => {
    if (program !== 'engine') return { status: 1, stdout: '', stderr: '' };
    calls.push(args);
    return { status: args[0] === 'up' ? engine.up : 0, stdout: '{}', stderr: '' };
  },
}));
vi.mock('./api-server-artifact.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureApiServerArtifacts: async () => staging.run(),
}));
vi.mock('./preflight.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runPreflight: async () => ({ ok: true, results: [] }),
  runFixes: async () => [],
}));
const { ensureLocalRuntime, runUp } = await import('./microvm-up.js');
const { ensureSandboxVm } = await import('./sandbox.js');

const KEY = Object.keys(PINNED_RELEASE_TRUST.keys)[0]!;
const OLD_KEY = `ed25519:sha256:${'0'.repeat(64)}`;
const machine = path.join(home, '.appliance/vm/appliance');
const assets = path.join(home, '.appliance/vm/images/guest-assets');
const stage = (version: string, key: string | null = KEY) => {
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, 'appliance-api-server'), version);
  const properties = path.join(assets, 'control-plane-release.properties');
  if (key) fs.writeFileSync(properties, `keyId=${key}\nversion=${version}\ngeneration=1\narch=arm64\n`);
  else fs.rmSync(properties, { force: true });
};
const staged = () => fs.readFileSync(path.join(assets, 'appliance-api-server'), 'utf8');
const pinned = (key: string) => fs.writeFileSync(path.join(machine, 'release-key-id'), `${key}\n`);
/** As `appliance vm dev up` does, which both desktops run to start a project. */
const devUp = async () => {
  await runUp('appliance', undefined, 900, { dev: true });
  return calls.find(([command]) => command === 'up')!;
};
const renewed = vi.fn(() => stage('new'));

beforeEach(() => {
  engine.up = 0;
  calls.length = 0;
  renewed.mockClear();
  staging.run = renewed;
  fs.rmSync(path.join(home, '.appliance'), { recursive: true, force: true });
  fs.mkdirSync(machine, { recursive: true });
  fs.writeFileSync(path.join(machine, 'vm.json'), JSON.stringify({ name: 'appliance', hostPort: 8081, cluster: true }));
  stage('1.64.3');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('a VM with a cluster from before the release key was kept with it', () => {
  it('gets the api-server of this release, and the key for it', async () => {
    expect(await devUp()).toEqual(['up', 'appliance', '--timeout', '900', '--release-key-id', KEY, '--dev']);
    expect(staged()).toBe('new');
  });

  // The engine refuses, so that each command ends right after its start.
  it.each<[string, () => Promise<unknown>, string[]]>([
    ['init', () => import('../appliance-init.js'), ['--yes', '--no-deploy']],
    ['vm up', () => import('../appliance-vm.js'), ['up']],
    ['vm dev up', () => import('../appliance-vm.js'), ['dev', 'up']],
  ])('gets them with `appliance %s`', async (_command, load, args) => {
    engine.up = 1;
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const argv = process.argv;
    vi.resetModules();
    try {
      process.argv = ['node', 'appliance', ...args];
      await load();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    } finally {
      process.argv = argv;
      exit.mockRestore();
    }
    const up = calls.find(([command]) => command === 'up')!;
    expect(up.slice(0, 2)).toEqual(['up', 'appliance']);
    expect(up[up.indexOf('--release-key-id') + 1]).toBe(KEY);
    expect(staged()).toBe('new');
  });

  it('gets them with what `dev`, `deploy` and `server start` use', async () => {
    engine.up = 1;
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    await expect(ensureLocalRuntime()).rejects.toThrow('exit 1');
    exit.mockRestore();
    const up = calls.find(([command]) => command === 'up')!;
    expect(up).toContain('--cluster');
    expect(up[up.indexOf('--release-key-id') + 1]).toBe(KEY);
    expect(staged()).toBe('new');
  });

  it('gets them for `appliance up` and agents, too', async () => {
    const shared = path.join(home, 'project');
    await ensureSandboxVm('appliance', shared);
    expect(calls.find(([command]) => command === 'up')).toEqual([
      'up',
      'appliance',
      '--dev',
      '--mount',
      shared,
      '--release-key-id',
      KEY,
    ]);
  });

  it('gets the key of today when it has one of before, or the api-server does', async () => {
    pinned(OLD_KEY);
    expect(await devUp()).toContain(KEY);
    calls.length = 0;
    pinned(KEY);
    stage('1.64.3', OLD_KEY);
    expect(await devUp()).toContain(KEY);
    expect(renewed).toHaveBeenCalledTimes(2);
  });

  it('is left to the engine without the key when the api-server cannot be renewed', async () => {
    staging.run = () => {
      throw new Error('no connection');
    };
    expect(await devUp()).not.toContain('--release-key-id');
    expect(staged()).toBe('1.64.3');
    expect(vi.mocked(console.error).mock.calls.join()).toContain('no connection');
  });
});

describe('nothing is renewed', () => {
  it.each<[string, () => void]>([
    ['for a VM that has the key', () => pinned(KEY)],
    ['for an api-server from source', () => (pinned(KEY), stage('source', null))],
    ['for a VM without a cluster', () => fs.writeFileSync(path.join(machine, 'vm.json'), '{"name":"appliance"}')],
    ['for a new VM', () => fs.rmSync(machine, { recursive: true })],
  ])('%s', async (_what, prepare) => {
    prepare();
    expect(await devUp()).toEqual(['up', 'appliance', '--timeout', '900', '--dev']);
    expect(renewed).not.toHaveBeenCalled();
  });
});
