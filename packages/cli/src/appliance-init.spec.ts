import * as childProcess from 'node:child_process';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import * as prompts from '@inquirer/prompts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The last words of `appliance init`. The checks and the VM are replaced.

vi.mock('@inquirer/prompts');
vi.mock('node:child_process', async (original) => ({ ...(await original<object>()), spawnSync: vi.fn() }));
vi.mock('./utils/preflight.js', () => ({ runPreflight: async () => ({ ok: true, results: [] }), runFixes: () => [] }));
vi.mock('./utils/microvm-up.js', async (original) => ({
  ...(await original<object>()),
  runUp: async () => {},
  resolveVmBinary: () => null,
}));

const before = { cwd: process.cwd(), argv: process.argv };
const terminal = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
let dir: string;
let output: string[];

beforeEach(() => {
  output = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => void output.push(stripVTControlCharacters(line)));
  vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
  vi.mocked(prompts.confirm).mockReset().mockResolvedValue(true);
  vi.mocked(childProcess.spawnSync)
    .mockReset()
    .mockReturnValue({ status: 0 } as never);
  dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'init-'))), 'folder');
  fs.mkdirSync(path.join(dir, '.appliance'), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.removeAllListeners('SIGINT');
  process.stdin.isTTY = terminal.stdin;
  process.stdout.isTTY = terminal.stdout;
  process.chdir(before.cwd);
  process.argv = before.argv;
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const write = (file: string, content: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(content));

async function init(isTTY: boolean, ...args: string[]): Promise<void> {
  process.stdin.isTTY = process.stdout.isTTY = isTTY;
  process.chdir(dir);
  process.argv = ['node', 'appliance-init', ...args];
  vi.resetModules();
  await import('./appliance-init.js');
  const ended = () => vi.mocked(process.exit).mock.calls.length > 0 || output.some((line) => line.includes('→'));
  await vi.waitFor(() => expect(ended()).toBe(true));
}

const asked = () => vi.mocked(prompts.confirm).mock.calls.map(([question]) => question.message);
const started = () => vi.mocked(childProcess.spawnSync).mock.calls.map(([, args]) => args!.slice(1).join(' '));

it('names `appliance dev` in a folder without an app', async () => {
  await init(true);
  expect(output.at(-1)).toContain("from your app's folder, run appliance dev");
  expect(asked()).toEqual([]);
});

it.each([
  ['appliance.json', { name: 'shop' }, 'shop'],
  ['appliance.stack.json', { name: 'shop-stack' }, 'shop-stack'],
  ['Dockerfile', '', 'folder'],
])('offers to run the app of %s', async (file, content, name) => {
  write(file, content);
  await init(true);
  expect(asked()).toEqual([`Run ${name} now?`]);
  expect(started()).toEqual(['dev --profile local']);
});

it('names `appliance dev` after a no', async () => {
  vi.mocked(prompts.confirm).mockResolvedValue(false);
  write('appliance.json', {});
  await init(true);
  expect(output.at(-1)).toContain('appliance dev');
  expect(started()).toEqual([]);
});

it.each([[false], [true, '--no-deploy'], [true, '--yes']])('only names it: terminal %s %s', async (isTTY, ...args) => {
  write('appliance.json', {});
  await init(isTTY, ...args);
  expect(output.at(-1)).toContain('appliance dev');
  expect(asked()).toEqual([]);
  expect(started()).toEqual([]);
});

it('stays until the app has ended, also with Ctrl+C', async () => {
  let listeners = 0;
  vi.mocked(childProcess.spawnSync).mockImplementation((() => {
    listeners = process.listenerCount('SIGINT');
    return { status: 3 };
  }) as never);
  write('appliance.json', {});
  await init(true);
  expect(listeners).toBe(1);
  expect(process.exit).toHaveBeenCalledWith(3);
});

// `dev` would deploy a second copy next to it.
it.each([
  ['another environment', { name: 'shop' }, 'shop', 'production'],
  ['another project', { name: 'shop' }, 'original', 'dev'],
  ['a project, with a manifest without a name', {}, 'shop', 'dev'],
])('stays with `deploy` when the folder is linked to %s', async (_, manifest, projectName, environmentName) => {
  write('appliance.json', manifest);
  write('.appliance/link.json', { projectName, environmentName });
  await init(true);
  expect(started()).toEqual(['deploy --profile local']);
});

it('stays with `deploy` when the name of a linked project is only known to code', async () => {
  write('appliance.json', { name: 'shop' });
  write('appliance.js', '');
  write('.appliance/link.json', { projectName: 'shop', environmentName: 'dev' });
  await init(true);
  expect(started()).toEqual(['deploy --profile local']);
});

it.each([['appliance.json'], ['appliance.stack.json']])('runs what `dev` deployed before again: %s', async (file) => {
  write(file, { name: 'shop' });
  write('.appliance/link.json', { projectName: 'shop', environmentName: 'dev' });
  await init(true);
  expect(started()).toEqual(['dev --profile local']);
});

const stack = (project: string) => ({ manifest: 'v1', type: 'stack', name: 'shop', apps: [{ dir: 'web', project }] });
it.each<[string, string, string, unknown]>([
  ['a link', '', '.appliance/link.json', { projectName: 'original', environmentName: 'dev' }],
  ['another link', 'link', '.appliance/link.json', { projectName: 'original', environmentName: 'dev' }],
  ['a link to another environment', 'link', '.appliance/link.json', { projectName: 'old', environmentName: 'qa' }],
  ['another app', '', 'appliance.json', { name: 'other' }],
  ['a manifest in code', '', 'appliance.ts', ''],
  ['a stack of the same name', '', 'appliance.stack.json', stack('other')],
  ['another project in its stack', 'stack', 'appliance.stack.json', stack('other')],
  ['another name of a member of its stack', 'stack', 'web/appliance.json', { name: 'other' }],
])('starts nothing when the folder gets %s during the question', async (_, had, file, content) => {
  fs.mkdirSync(path.join(dir, 'web'));
  write('web/appliance.json', { name: 'web' });
  write('appliance.json', { name: 'shop' });
  if (had === 'link') write('.appliance/link.json', { projectName: 'old', environmentName: 'dev' });
  if (had === 'stack') write('appliance.stack.json', stack('web'));
  vi.mocked(prompts.confirm).mockImplementation((async () => {
    write(file, content);
    return true;
  }) as never);
  await init(true);
  expect(asked()).toEqual([had === 'link' ? 'Deploy shop now?' : 'Run shop now?']);
  expect(started()).toEqual([]);
  expect(output.join('\n')).toContain('Nothing was started.');
  expect(process.exit).toHaveBeenCalledWith(1);
});

// Another deploy writes the link again in place, so it can be read while it is empty.
it.each([[1], [2], [3]])(
  'does not start `dev` in a linked folder when read %i of the link finds it empty',
  async (at) => {
    write('appliance.json', { name: 'shop' });
    write('.appliance/link.json', { projectName: 'shop', environmentName: 'production' });
    const read = fs.readFileSync;
    let reads = 0;
    const spy = vi
      .spyOn(nodeFs, 'readFileSync')
      .mockImplementation(((file: string, ...rest: []) =>
        String(file).endsWith('link.json') && ++reads === at ? '' : read(file, ...rest)) as never);
    syncBuiltinESMExports();
    try {
      await init(true);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(reads).toBe(2);
    expect(started()).toEqual(at > 2 ? ['deploy --profile local'] : []);
  }
);

// `dev` starts only the default VM.
it('stays with `deploy` for another VM, and names its profile', async () => {
  write('appliance.json', {});
  await init(false, '--name', 'second');
  expect(output.at(-1)).toContain('appliance deploy --profile microvm-second');
});
