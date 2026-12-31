import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { input } from '@inquirer/prompts';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerManifestOptions } from './common.js';
import { setActiveProfileOverride } from './credentials.js';
import { runDeploy } from './deploy-core.js';

// Which environment Enter chooses, in a folder that is not linked.

vi.mock('@inquirer/prompts');

const before = { cwd: process.cwd(), stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
let dir: string;

const setTerminal = (stdin: boolean, stdout: boolean) => {
  Object.assign(process.stdin, { isTTY: stdin });
  Object.assign(process.stdout, { isTTY: stdout });
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(input).mockReset().mockRejectedValue(new Error('asked'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-environment-'));
  process.chdir(dir);
  fs.writeFileSync('appliance.json', JSON.stringify({ manifest: 'v1', type: 'container', name: 'demo', port: 80 }));
  setTerminal(true, true);
});

afterEach(() => {
  vi.restoreAllMocks();
  setActiveProfileOverride(undefined);
  setTerminal(before.stdin, before.stdout);
  process.chdir(before.cwd);
  fs.rmSync(dir, { recursive: true, force: true });
});

const list = (...names: string[]) => ({ success: true, data: names.map((name) => ({ id: name, name })) });
const failure = { success: false, error: new Error('unreachable') };

async function offered(profile: string, projects: object, environments: object): Promise<unknown> {
  setActiveProfileOverride(profile);
  const client = { listProjects: async () => projects, listEnvironments: async () => environments } as never;
  const program = registerManifestOptions(new Command());
  await expect(runDeploy({ client, apiUrl: '', program, opts: { yes: false } })).rejects.toThrow('asked');
  return vi.mocked(input).mock.calls[0][0].default;
}

it.each([
  ['the project is new', list('other'), list(), 'dev'],
  ['it runs in `appliance dev`', list('demo'), list('dev'), 'dev'],
  ['it is in production', list('demo'), list('dev', 'production'), 'production'],
  ['the projects are not known', failure, list(), 'production'],
  ['the environments are not known', list('demo'), failure, 'production'],
])('on the local runtime when %s', async (_, projects, environments, name) => {
  expect(await offered('local', projects, environments)).toBe(name);
});

it('asks again when production appeared while the question waited', async () => {
  setActiveProfileOverride('local');
  let environments = list();
  const createEnvironment = vi.fn(async () => failure);
  const client = {
    listProjects: async () => list('demo'),
    listEnvironments: async () => environments,
    createEnvironment,
  } as never;
  vi.mocked(input).mockImplementation((async ({ default: offered }: { default: string }) => {
    environments = list('production');
    return offered;
  }) as never);
  const program = registerManifestOptions(new Command());
  await runDeploy({ client, apiUrl: '', program, opts: { yes: false } }).catch(() => {});
  expect(vi.mocked(input).mock.calls.map(([question]) => question.default)).toEqual(['dev', 'production']);
  expect(createEnvironment).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'dev' }));
});

it('takes a name that was typed, whatever changed meanwhile', async () => {
  setActiveProfileOverride('local');
  let environments = list();
  const client = { listProjects: async () => list('demo'), listEnvironments: async () => environments } as never;
  vi.mocked(input).mockImplementation((async () => {
    environments = list('production');
    return 'staging';
  }) as never);
  const program = registerManifestOptions(new Command());
  await runDeploy({ client, apiUrl: '', program, opts: { yes: false } }).catch(() => {});
  expect(input).toHaveBeenCalledTimes(1);
});

it('stays with production on another server', async () => {
  expect(await offered('cloud', list(), list())).toBe('production');
});
