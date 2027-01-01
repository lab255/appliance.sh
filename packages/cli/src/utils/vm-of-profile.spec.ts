import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CredentialStore from './credential-store.js';
import type { Profile } from './profile-store.js';

// `appliance init --name shop` makes a VM without a cluster, and names
// `appliance deploy --profile microvm-shop` as the next command.

const { home, runUp, runDeploy, states } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-vm-of-profile-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return {
    home,
    runUp: vi.fn(async (..._args: unknown[]) => {}),
    runDeploy: vi.fn((_to: { apiUrl: string }) => new Promise(() => {})),
    states: new Map<string, boolean>(),
  };
});
vi.mock('./microvm-up.js', async (importOriginal) => ({ ...(await importOriginal<object>()), runUp }));
vi.mock('./cluster-registry.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  localVmStates: () => states,
}));
vi.mock('./deploy-core.js', async (importOriginal) => ({ ...(await importOriginal<object>()), runDeploy }));
// Secrets stay in the file on every system: no credential store is used here.
vi.mock('./credential-store.js', async (importOriginal) => {
  const store = await importOriginal<typeof CredentialStore>();
  return {
    ...store,
    migrateWindowsCredentialFiles: () => {},
    resolveProfileSecret: (name: string, profile: Profile) =>
      store.resolveProfileSecret(name, profile, { platform: 'linux' }),
  };
});
const { PROFILES_FILE } = await import('./profile-store.js');

const OWN = 'http://api.appliance.localhost:8110';
const vm = (name: string, more: object = {}) => {
  fs.mkdirSync(path.join(home, '.appliance/vm', name), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.appliance/vm', name, 'vm.json'),
    JSON.stringify({ name, hostPort: 8110, ...more })
  );
};
const save = (profiles: Record<string, Partial<Profile>>, activeProfile: string | null = null) =>
  fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, activeProfile, profiles }));
const login = (apiUrl: string) => ({ apiUrl, keyId: 'k', secret: 's' });

/** Runs a command until it starts a VM, or goes on to the deploy. It gets no further. */
async function run(
  name: 'deploy' | 'dev',
  whileStarting: () => void | Promise<void>,
  ...args: string[]
): Promise<void> {
  const project = path.join(home, 'project');
  fs.mkdirSync(project, { recursive: true });
  const manifest = { manifest: 'v1', type: 'container', name: 'shop', port: 3000 };
  fs.writeFileSync(path.join(project, 'appliance.json'), JSON.stringify(manifest));
  const { argv } = process;
  const cwd = process.cwd();
  runUp.mockImplementationOnce(async () => whileStarting());
  try {
    process.chdir(project);
    process.argv = ['node', `appliance-${name}`, ...args];
    vi.resetModules();
    await (name === 'dev' ? import('../appliance-dev.js') : import('../appliance-deploy.js'));
    await vi.waitFor(() => expect(runUp).toHaveBeenCalled());
  } finally {
    process.argv = argv;
    process.chdir(cwd);
  }
}

beforeEach(() => {
  runUp.mockClear();
  states.clear();
  runDeploy.mockClear();
  delete process.env.APPLIANCE_PROFILE;
  delete process.env.APPLIANCE_API_URL;
  fs.rmSync(path.join(home, '.appliance'), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, '.appliance'), { recursive: true });
  for (const level of ['log', 'error', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const { startVmOfProfile } = await import('./vm-of-profile.js');
const started = () => runUp.mock.calls.map(([name, , , , options]) => [name, options]);
const WITH_CLUSTER = { showDeployHint: false, cluster: true, keepActive: true };

describe('the VM that a profile is named after', () => {
  it('gets its cluster when it has no login yet, and the active profile stays', async () => {
    vm('shop');
    save({ prod: login('https://example.test') }, 'prod');
    await startVmOfProfile('microvm-shop');
    expect(started()).toEqual([['shop', WITH_CLUSTER]]);
  });

  it('is started when it is stopped, and left alone when it runs', async () => {
    vm('shop');
    save({ 'microvm-shop': login(OWN) });
    states.set('shop', true);
    await startVmOfProfile('microvm-shop');
    expect(started()).toEqual([]);
    states.set('shop', false);
    await startVmOfProfile('microvm-shop');
    expect(started()).toEqual([['shop', WITH_CLUSTER]]);
  });

  it('is not started when nothing says whether it runs, and the command to start it is named', async () => {
    vm('shop');
    save({ 'microvm-shop': login(OWN) });
    await startVmOfProfile('microvm-shop');
    expect(started()).toEqual([]);
    expect(vi.mocked(console.error).mock.calls.join()).toContain('appliance vm up --name shop --cluster');
  });

  it('is started to put the address of its login right', async () => {
    vm('shop');
    save({ 'microvm-shop': login('http://api.appliance.localhost:8111') });
    states.set('shop', true);
    await startVmOfProfile('microvm-shop');
    expect(started()).toEqual([['shop', WITH_CLUSTER]]);
  });

  it('is not started when APPLIANCE_API_URL names the server', async () => {
    vm('shop');
    process.env.APPLIANCE_API_URL = 'https://example.test';
    await startVmOfProfile('microvm-shop');
    expect(started()).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    [
      'a login to another server',
      () => (vm('shop'), save({ 'microvm-shop': login('https://example.test') })),
      'microvm-shop',
    ],
    ['a VM that is not there', () => {}, 'microvm-shop'],
    ['the VM of installed apps', () => vm('appliance-runtime', { runtime: true }), 'microvm-appliance-runtime'],
    ['a VM for agents only', () => vm('shop', { agentOnly: true }), 'microvm-shop'],
    ['a server with the name of a VM', () => vm('shop'), 'shop'],
  ])('is not started for %s', async (_what, prepare, profile) => {
    prepare();
    states.set('shop', false);
    await startVmOfProfile(profile);
    expect(started()).toEqual([]);
  });
});

describe('the command that `init --name` names', () => {
  it.each(['deploy', 'dev'] as const)('%s starts the cluster itself', async (command) => {
    vm('shop');
    await run(command, () => new Promise(() => {}), '--profile', 'microvm-shop');
    expect(started()).toEqual([['shop', WITH_CLUSTER]]);
  });
});

it('a deploy stays with the profile that it began with, also when another one becomes active', async () => {
  vm('shop');
  const prod = login('https://example.test');
  save({ prod }, 'microvm-shop');
  await run('deploy', () => save({ prod, 'microvm-shop': login(OWN) }, 'prod'));
  await vi.waitFor(() => expect(runDeploy).toHaveBeenCalled());
  expect(started()).toEqual([['shop', WITH_CLUSTER]]);
  expect(runDeploy.mock.calls[0]![0].apiUrl).toBe(OWN);
});
