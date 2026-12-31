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

/** What is created for this answer to the offer of `dev`, when `production` is there from that read on. */
async function created(answer: string, appearsAt: number): Promise<{ names: unknown[]; message: string }> {
  setActiveProfileOverride('local');
  let reads = 0;
  const createEnvironment = vi.fn(async (_: { name: string }) => failure);
  const client = {
    listProjects: async () => list('demo'),
    listEnvironments: async () => (++reads < appearsAt ? list() : list('production')),
    createEnvironment,
  } as never;
  vi.mocked(input).mockResolvedValue(answer);
  const program = registerManifestOptions(new Command());
  const run = runDeploy({ client, apiUrl: '', program, opts: { yes: false } });
  const message = await run.then(
    () => '',
    (error: Error) => error.message
  );
  expect(vi.mocked(input).mock.calls.map(([question]) => question.default)).toEqual(['dev']);
  return { names: createEnvironment.mock.calls.map(([{ name }]) => name), message };
}

it('creates nothing next to a production that appeared after the offer', async () => {
  const { names, message } = await created('dev', 2);
  expect(names).toEqual([]);
  expect(message).toContain('Nothing was deployed');
  expect(message).toContain('Next: run `appliance deploy` again');
});

it('creates what was offered when nothing changed, and any name that was typed', async () => {
  expect((await created('dev', 9)).names).toEqual(['dev']);
  vi.mocked(input).mockClear();
  expect((await created('staging', 2)).names).toEqual(['staging']);
});

it('stays with production on another server', async () => {
  expect(await offered('cloud', list(), list())).toBe('production');
});
