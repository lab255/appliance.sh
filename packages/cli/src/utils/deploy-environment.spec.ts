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

type Environments = { id: string; name: string; stackName?: string }[];

/** What `deploy` does after this answer to the offer of `dev`, when the environments are others by then. */
async function after(answer: string, first: Environments, then: Environments) {
  setActiveProfileOverride('local');
  let reads = 0;
  const calls: string[] = [];
  const client = {
    listProjects: async () => list('demo'),
    listEnvironments: async () => ({ success: true, data: reads++ === 0 ? first : then }),
    createEnvironment: async ({ name }: { name: string }) => (calls.push(`create ${name}`), failure),
    deleteEnvironment: async (_: string, id: string) => void calls.push(`delete ${id}`),
    getClusterInfo: async () => (calls.push('go on'), Promise.reject(new Error('stop here'))),
  } as never;
  vi.mocked(input).mockReset().mockResolvedValue(answer);
  const program = registerManifestOptions(new Command());
  const message = await runDeploy({ client, apiUrl: '', program, opts: { yes: false } }).then(
    () => '',
    (error: Error) => error.message
  );
  expect(vi.mocked(input).mock.calls.map(([question]) => question.default)).toEqual(['dev']);
  return { calls, message };
}

const production = { id: 'p', name: 'production', stackName: 'demo-production' };
const dev = { id: 'd', name: 'dev', stackName: 'demo-dev' };
const stale = { ...dev, stackName: 'old' };

it.each<[string, Environments, Environments]>([
  ['no other one', [], [production]],
  ['a `dev`', [dev], [dev, production]],
  ['a `dev` that came with it', [], [dev, production]],
  ['an outdated `dev`', [stale], [stale, production]],
])('changes nothing when production appeared after the offer, next to %s', async (_, first, then) => {
  const { calls, message } = await after('dev', first, then);
  expect(calls).toEqual([]);
  expect(message).toContain('Nothing was deployed');
  expect(message).toContain('Next: run `appliance deploy` again');
});

it('takes the offer when production did not appear, and any name that was typed', async () => {
  expect((await after('dev', [], [])).calls).toEqual(['create dev']);
  expect((await after('dev', [dev], [dev])).calls).toEqual(['go on']);
  expect((await after('staging', [], [production])).calls).toEqual(['create staging']);
});

it('stays with production on another server', async () => {
  expect(await offered('cloud', list(), list())).toBe('production');
});
