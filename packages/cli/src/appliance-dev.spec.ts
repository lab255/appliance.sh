import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// `appliance dev` with real files and real watching. Only the deploy itself,
// where the build script runs, is replaced.

const runDeploy = vi.hoisted(() => vi.fn());
vi.mock('./utils/deploy-core.js', async (original) => ({ ...(await original<object>()), runDeploy }));
vi.mock('./utils/credentials.js', async (original) => ({
  ...(await original<object>()),
  loadCredentials: () => ({ apiUrl: 'http://localhost', keyId: 'k', secret: 's' }),
}));

const before = { cwd: process.cwd(), argv: process.argv };
let root: string;
let output: string[];

beforeEach(() => {
  output = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => void output.push(stripVTControlCharacters(line)));
  vi.stubEnv('APPLIANCE_PROFILE', 'cloud');
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-')));
});

afterEach(() => {
  process.emit('SIGINT'); // closes the watchers
  process.removeAllListeners('SIGINT');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(before.cwd);
  process.argv = before.argv;
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), JSON.stringify(content));
}

const manifest = (name: string, port = 80) => ({ manifest: 'v1', type: 'container', name, port });

/** Starts `appliance dev`. `during` is called in each deploy, with its number. */
async function dev(during: (deploy: number) => void): Promise<void> {
  let count = 0;
  runDeploy.mockReset().mockImplementation(async ({ cliProject, cliEnvironment }) => {
    during(++count);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { projectName: cliProject, environmentName: cliEnvironment, deployment: { status: 'succeeded' } };
  });
  vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
  process.chdir(root);
  process.argv = ['node', 'appliance-dev', '--no-logs'];
  vi.resetModules();
  await import('./appliance-dev.js');
}

const deployed = () => runDeploy.mock.calls.map(([{ cliProject }]) => cliProject);
const environments = () => runDeploy.mock.calls.map(([{ cliEnvironment }]) => cliEnvironment);
const quiet = async () => {
  for (let seen = -1; seen !== deployed().length; ) {
    seen = deployed().length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
};

it('deploys again when the manifest changes during the first deploy', async () => {
  write('appliance.json', manifest('demo'));
  await dev((deploy) => {
    if (deploy === 1) write('appliance.json', manifest('renamed'));
  });
  await quiet();
  expect(deployed()).toEqual(['demo', 'renamed']);
}, 20_000);

it('pauses when two members keep writing the same file, and goes on with the next save', async () => {
  write('appliance.json', manifest('outer'));
  write('web/appliance.json', manifest('inner'));
  write('appliance.stack.json', { manifest: 'v1', type: 'stack', name: 'demo', apps: [{ dir: '.' }, { dir: 'web' }] });
  await dev((deploy) => write('web/version.json', deploy));
  await quiet();
  const first = deployed().length;
  expect(first).toBe(2 + 3);
  const message = output.slice(output.findIndex((line) => line.includes('Rebuilding is paused'))).join('\n');
  expect(message).toContain('not deployed yet');
  expect(message).toContain(path.join('web', 'version.json'));
  expect(message).toContain('dist/');

  write('web/index.json', 'saved');
  await quiet();
  expect(deployed().length).toBeGreaterThan(first);
}, 30_000);

it('stays paused when its own output goes to a log in the project', async () => {
  write('appliance.json', manifest('demo'));
  vi.mocked(console.log).mockImplementation((line = '') => {
    output.push(stripVTControlCharacters(line));
    fs.appendFileSync(path.join(root, 'dev.log'), `${line}\n`);
  });
  await dev((deploy) => write('version.json', deploy));
  await quiet();
  expect(deployed()).toHaveLength(1 + 3);
  expect(output.filter((line) => line.includes('Rebuilding is paused'))).toHaveLength(1);
  expect(output.join('\n')).toContain('use a file that ends in .log');
}, 30_000);

it('deploys every entry of the stack that shares the folder', async () => {
  write('web/appliance.json', manifest('web'));
  const apps = ['dev', 'qa'].map((environment) => ({ dir: 'web', environment }));
  write('appliance.stack.json', { manifest: 'v1', type: 'stack', name: 'demo', apps });
  // The save during the first deploy must reach the entry that was deployed then.
  await dev((deploy) => {
    if (deploy === 1) write('web/index.json', 'during the first');
  });
  await quiet();
  expect(environments()).toEqual(['dev', 'qa', 'dev']);

  write('web/index.json', 'after');
  await quiet();
  expect(environments().slice(3).sort()).toEqual(['dev', 'qa']);
}, 30_000);

// Without a manifest. Nothing may start, or be written, that was not agreed to.

const terminal = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
/** What happens in the folder during the questions. */
let meanwhile = () => {};
afterEach(() => {
  meanwhile = () => {};
});

/** Runs `appliance dev` in a folder without an app. Returns its exit code, or
 *  nothing when it went on to deploy. */
async function devWithoutManifest(isTTY: boolean, answer: boolean, ...args: string[]): Promise<number | undefined> {
  const enter = async ({ default: value }: { default?: unknown }) => {
    meanwhile();
    return value;
  };
  vi.doMock('@inquirer/prompts', () => ({ input: enter, select: enter, number: enter, confirm: async () => answer }));
  vi.spyOn(console, 'error').mockImplementation((line = '') => void output.push(stripVTControlCharacters(line)));
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw Object.assign(new Error('exit'), { exit: code ?? process.exitCode });
  });
  let running: Promise<unknown> | undefined;
  vi.spyOn(Command.prototype, 'parse').mockImplementation(function (this: Command, argv) {
    running = this.parseAsync(argv);
    return this;
  });
  runDeploy.mockReset().mockResolvedValue({ projectName: 'p', deployment: { status: 'succeeded' } });
  process.stdin.isTTY = process.stdout.isTTY = isTTY;
  process.chdir(root);
  process.argv = ['node', 'appliance-dev', '--no-logs', '--no-watch', ...args];
  vi.resetModules();
  try {
    await import('./appliance-dev.js');
    await running;
    return undefined;
  } catch (error) {
    if (!(error instanceof Error && 'exit' in error)) throw error;
    return error.exit as number;
  } finally {
    vi.doUnmock('@inquirer/prompts');
    Object.assign(process.stdin, { isTTY: terminal.stdin });
    Object.assign(process.stdout, { isTTY: terminal.stdout });
    process.exitCode = undefined;
  }
}

it('names the command without a terminal, and writes nothing', async () => {
  expect(await devWithoutManifest(false, true)).toBe(1);
  expect(output.join('\n')).toContain(`There is no appliance.json in ${root}`);
  expect(output.join('\n')).toContain('run `appliance configure --yes` there');
  expect(fs.readdirSync(root)).toEqual([]);
  expect(deployed()).toEqual([]);
});

it('writes the manifest after a yes, and runs the app', async () => {
  expect(await devWithoutManifest(true, true)).toBeUndefined();
  expect(fs.readdirSync(root)).toEqual(['appliance.json']);
  expect(deployed()).toEqual([JSON.parse(fs.readFileSync(path.join(root, 'appliance.json'), 'utf8')).name]);
});

it('ends after a no, with nothing written', async () => {
  expect(await devWithoutManifest(true, false)).toBe(1);
  expect(output.at(-1)).toContain('`appliance configure`');
  expect(fs.readdirSync(root)).toEqual([]);
});

it.each(['appliance.js', 'appliance.stack.json'])('starts nothing when %s comes during the questions', async (file) => {
  vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
  meanwhile = () => fs.writeFileSync(path.join(root, file), `export default ${JSON.stringify(manifest('other'))}`);
  expect(await devWithoutManifest(true, true)).toBe(1);
  expect(output.join('\n')).toContain(`${path.join(root, file)} changed during the questions. Nothing was started.`);
  expect(deployed()).toEqual([]);
});

it.each(['.', 'someone'])('does not offer to write into a folder that holds the home folder: %s', async (home) => {
  fs.mkdirSync(path.join(root, home), { recursive: true });
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, path.join(root, home));
  const files = fs.readdirSync(root);
  expect(await devWithoutManifest(true, true)).toBe(1);
  expect(output.at(-1)).toContain('go to the folder of your app');
  expect(fs.readdirSync(root)).toEqual(files);
});

it.each([
  ['{', 'is not valid JSON'],
  ['{"manifest":"v2"}', 'run `appliance package`'],
])('says what is wrong with a manifest that is there: %s', async (content, reason) => {
  fs.writeFileSync(path.join(root, 'appliance.json'), content);
  expect(await devWithoutManifest(true, true)).toBe(1);
  expect(output.join('\n')).toContain(reason);
  expect(output.join('\n')).not.toContain('There is no');
  expect(fs.readFileSync(path.join(root, 'appliance.json'), 'utf8')).toBe(content);
});

it('does not run the app here instead of a stack file that is missing', async () => {
  write('appliance.json', manifest('demo'));
  expect(await devWithoutManifest(true, true, '--file', 'missing.json')).toBe(1);
  expect(output.at(-1)).toContain('Stack file not found');
  expect(deployed()).toEqual([]);
});
