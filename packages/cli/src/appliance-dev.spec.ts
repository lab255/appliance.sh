import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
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
