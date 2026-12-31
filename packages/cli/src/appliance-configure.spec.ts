import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as prompts from '@inquirer/prompts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@inquirer/prompts');

const before = { cwd: process.cwd(), argv: process.argv };
let root: string;
let output: string[];

beforeEach(() => {
  output = [];
  const print = (line = '') => void output.push(line);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(print);
  const enter = async ({ default: answer }: { default?: unknown }) => answer;
  for (const ask of [prompts.input, prompts.select, prompts.number, prompts.confirm]) {
    vi.mocked(ask as (question: object) => Promise<unknown>).mockImplementation(enter);
  }
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'configure-')));
  fs.mkdirSync(path.join(root, 'shop'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  process.chdir(before.cwd);
  process.argv = before.argv;
  fs.rmSync(root, { recursive: true, force: true });
});

/** Runs `appliance configure` in `folder`, with Enter at every question. Returns its last words. */
async function configure(folder: string, ...args: string[]): Promise<string> {
  process.chdir(path.join(root, folder));
  process.argv = ['node', 'appliance-configure', ...args];
  vi.resetModules();
  await import('./appliance-configure.js');
  return output.at(-1)!;
}

const shop = JSON.stringify({ manifest: 'v1', name: 'shop', type: 'container', port: 80 });

it('starts from the folder, and ends by naming `appliance dev`', async () => {
  expect(await configure('shop')).toBe('Next: run your app with `appliance dev`');
  expect(JSON.parse(fs.readFileSync(path.join(root, 'shop/appliance.json'), 'utf8')).name).toBe('shop');
});

it('writes the file that it read, and says where to run it', async () => {
  fs.writeFileSync(path.join(root, 'shop/appliance.json'), shop);
  const last = await configure('.', '--directory', 'shop');
  expect(last).toBe(`Next: run your app with \`appliance dev\` in ${path.join(root, 'shop')}`);
  expect(fs.readFileSync(path.join(root, 'shop/appliance.json'), 'utf8')).toContain('linux/amd64');
  expect(fs.existsSync(path.join(root, 'appliance.json'))).toBe(false);
});

it('names `deploy` for a file that `dev` does not look for', async () => {
  const file = path.join(root, 'shop/other.json');
  fs.writeFileSync(file, shop);
  expect(await configure('shop', '--file', 'other.json')).toContain(`appliance deploy --file ${file}`);
});

it('prints the changes of a manifest that is code, and writes nothing', async () => {
  vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
  fs.writeFileSync(path.join(root, 'shop/appliance.js'), `export default ${shop}`);
  await configure('shop');
  expect(output.join('\n')).toContain('Apply the following changes by hand');
  expect(output.join('\n')).not.toContain('wrote');
  expect(fs.readdirSync(path.join(root, 'shop'))).toEqual(['appliance.js']);
});

it('says that the file could not be written', async () => {
  fs.writeFileSync(path.join(root, 'shop/appliance.json'), shop, { mode: 0o444 });
  await configure('shop');
  expect(output.join('\n')).toMatch(/EACCES|EPERM/);
  expect(output.join('\n')).not.toContain('Next:');
  expect(process.exitCode).toBe(1);
});
