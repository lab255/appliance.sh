import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunDeployParams } from './utils/deploy-core.js';

// Which link `appliance deploy` follows in a repository that is linked and
// holds another project in `web/`, which is not.

const runDeploy = vi.hoisted(() => vi.fn());
vi.mock('./utils/deploy-core.js', async (original) => ({ ...(await original<object>()), runDeploy }));
vi.mock('./utils/credentials.js', async (original) => ({
  ...(await original<object>()),
  loadCredentials: () => ({ apiUrl: 'http://localhost', keyId: 'k', secret: 's' }),
}));

const { runDeploy: deploy } = await vi.importActual<typeof import('./utils/deploy-core.js')>('./utils/deploy-core.js');
const before = { cwd: process.cwd(), argv: process.argv };
let root: string;
let output: string[];

beforeEach(() => {
  output = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => void output.push(stripVTControlCharacters(line)));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('APPLIANCE_PROFILE', 'cloud');
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-link-')));
  for (const [folder, name] of [
    ['.', 'demo'],
    ['web', 'web'],
  ]) {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
    const manifest = { manifest: 'v1', type: 'container', name, port: 80 };
    fs.writeFileSync(path.join(root, folder, 'appliance.json'), JSON.stringify(manifest));
  }
  link('.', 'demo');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(before.cwd);
  process.argv = before.argv;
  fs.rmSync(root, { recursive: true, force: true });
});

function link(folder: string, projectName: string): void {
  fs.mkdirSync(path.join(root, folder, '.appliance'));
  const file = path.join(root, folder, '.appliance/link.json');
  fs.writeFileSync(file, JSON.stringify({ projectName, environmentName: 'dev' }));
}

/** The project that `appliance deploy <args>`, called in `folder`, would deploy to, or the error. */
async function target(folder: string, ...args: string[]): Promise<string> {
  process.chdir(path.join(root, folder));
  process.argv = ['node', 'appliance-deploy', ...args];
  vi.resetModules();
  const params = new Promise<RunDeployParams>((resolve) =>
    runDeploy.mockImplementation((given) => {
      resolve(given);
      return new Promise(() => {});
    })
  );
  await import('./appliance-deploy.js');
  process.removeAllListeners('SIGINT');
  const listProjects = vi.fn(async () => ({ success: false, error: new Error('stop here') }));
  const error = await deploy({ ...(await params), client: { listProjects } as never }).catch((e: Error) => e);
  if (listProjects.mock.calls.length === 0) return (error as Error).message;
  return /Deploying linked target: (\S+)/.exec(output.join('\n'))?.[1] ?? 'not linked';
}

it.each([
  ['in an empty folder', [], '`appliance configure`'],
  ['for one app in the folder of a stack only', ['demo', 'dev'], '`appliance configure`'],
  ['for a manifest that does not exist', ['--file', 'other.json'], 'check the path after --file'],
  ['for an image with such a manifest', ['--file', 'other.json', '--image-uri', 'x/y:1'], 'check the path after'],
  ['for a build with such a manifest', ['--file', 'other.json', '--build', 'appliance.json'], 'check the path after'],
])('starts no VM when there is nothing to deploy: %s', async (_, args, next) => {
  fs.mkdirSync(path.join(root, 'empty'));
  process.chdir(path.join(root, 'empty'));
  if (args[0] === 'demo') fs.writeFileSync('appliance.stack.json', '{}');
  expect(await refusalBeforeVm(args)).toContain(next);
});

it.each([
  ['appliance-deploy', ['--yes']],
  ['appliance-install', ['--yes']],
  ['appliance-dev', ['--no-watch', '--no-logs']],
])('starts no VM for a stack with a member whose code nobody allowed: %s', async (command, args) => {
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, path.join(root, 'home'));
  const apps = [{ dir: '.' }, { dir: 'web' }];
  const stack = { manifest: 'v1', type: 'stack', name: 'both', apps };
  fs.writeFileSync(path.join(root, 'appliance.stack.json'), JSON.stringify(stack));
  fs.writeFileSync(path.join(root, 'web/appliance.js'), "throw new Error('canary: it ran');");
  process.chdir(root);
  const said = await refusalBeforeVm(args, command);
  expect(said).toContain('Cannot read the manifest of "web": appliance.js was not run');
  expect(said).not.toContain('canary');
});

it.each([[['--yes']], [['shop', 'dev', '--yes']], [['shop', 'dev', '-y', '--image-uri', 'x/y:1']]])(
  'starts no VM for a manifest in code that nobody allowed, and --yes is no yes to it: %j',
  async (args) => {
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, path.join(root, 'home'));
    const streams = [process.stdin, process.stderr];
    const terminal = (isTTY?: boolean) =>
      streams.forEach((stream) => Object.defineProperty(stream, 'isTTY', { value: isTTY, configurable: true }));
    const confirm = vi.fn(async () => true);
    vi.doMock('@inquirer/prompts', async (original) => ({ ...(await original<object>()), confirm }));
    process.chdir(path.join(root, 'web'));
    fs.writeFileSync('appliance.js', "throw new Error('canary: it ran');");
    terminal(true);
    try {
      const said = await refusalBeforeVm(args);
      expect(said).toContain('appliance.js was not run');
      expect(said).not.toContain('canary');
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      terminal();
      vi.doUnmock('@inquirer/prompts');
    }
  }
);

/** What a command says when it ends before it starts the local VM. */
async function refusalBeforeVm(args: string[], command = 'appliance-deploy'): Promise<string> {
  const ensureLocalRuntime = vi.fn();
  vi.doMock('./utils/microvm-up.js', () => ({ LOCAL_PROFILE: 'local', ensureLocalRuntime }));
  vi.stubEnv('APPLIANCE_PROFILE', 'local');
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exit');
  });
  let running: Promise<unknown> | undefined;
  vi.spyOn(Command.prototype, 'parse').mockImplementation(function (this: Command, argv) {
    running = this.parseAsync(argv);
    return this;
  });
  process.argv = ['node', command, ...args];
  vi.resetModules();
  try {
    await (command === 'appliance-dev' ? import('./appliance-dev.js') : import('./appliance-deploy.js'));
    await expect(running).rejects.toThrow('exit');
  } finally {
    vi.doUnmock('./utils/microvm-up.js');
  }
  expect(exit).toHaveBeenCalledWith(1);
  expect(ensureLocalRuntime).not.toHaveBeenCalled();
  return vi.mocked(console.error).mock.calls.join('\n');
}

it.each([
  ['.', []],
  ['.', ['-d', '.']],
  ['.', ['-f', 'appliance.json']],
  ['web', ['-d', '..']],
  ['web', ['-f', '../appliance.json']],
])('follows the link of the folder itself: in %s, %j', async (folder, args) => {
  expect(await target(folder, ...args)).toBe('demo');
});

it('follows the link above the folder it is called in, and says where that is', async () => {
  expect(await target('web')).toBe('demo');
  expect(output.join('\n')).toContain(`demo → dev (linked in ${root}, unlink with`);
});

it.each([
  ['.', ['-d', 'web']],
  ['.', ['-f', 'web/appliance.json']],
  ['web', ['-d', '.']],
  ['web', ['-f', 'appliance.json']],
])('never follows the link above a chosen folder: in %s, %j', async (folder, args) => {
  expect(await target(folder, ...args)).toContain('No environment to deploy to');
  expect(output.join('\n')).toContain(`${path.join(root, 'web')} is not linked. The link of ${root} (demo → dev)`);

  link('web', 'web');
  expect(await target(folder, ...args)).toBe('web');
});

it('says nothing about links when the target is named', async () => {
  process.chdir(path.join(root, 'web'));
  const client = { listProjects: async () => ({ success: false, error: new Error('stop here') }) } as never;
  const given = { cliProject: 'other', cliEnvironment: 'dev', ownLinkOnly: true, opts: { yes: true } };
  await expect(deploy({ client, apiUrl: '', program: new Command(), ...given })).rejects.toThrow('stop here');
  expect(output.join('\n')).not.toContain('linked');
});
