import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as prompts from '@inquirer/prompts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inQuotes } from './utils/errors.js';

vi.mock('@inquirer/prompts');

const before = { cwd: process.cwd(), argv: process.argv };
let root: string;
let output: string[];

beforeEach(() => {
  output = [];
  const print = (line = '') => void output.push(line);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(print);
  // Code in a folder is allowed, by a person at a terminal.
  const enter = async ({ message, default: answer }: { message?: unknown; default?: unknown }) =>
    message === 'Allow this code?' || answer;
  for (const ask of [prompts.input, prompts.select, prompts.number, prompts.confirm]) {
    vi.mocked(ask as (question: object) => Promise<unknown>).mockImplementation(enter);
  }
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'configure-')));
  fs.mkdirSync(path.join(root, 'shop'));
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, path.join(root, 'home'));
  terminal(true);
});

/** Whether a person is there to answer. */
function terminal(isTTY: boolean | undefined): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, 'isTTY', { value: isTTY, configurable: true });
  }
}

afterEach(() => {
  terminal(undefined);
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
  expect(await configure('shop', '--file', 'other.json')).toContain(`appliance deploy --file ${inQuotes(file)}`);
});

it('names the file it wrote when `dev` would run another one', async () => {
  const file = path.join(root, 'shop/appliance.json');
  fs.writeFileSync(file, shop);
  fs.writeFileSync(path.join(root, 'shop/appliance.js'), 'export default {}');
  expect(await configure('shop', '--file', './appliance.json')).toContain(`appliance deploy --file ${inQuotes(file)}`);
});

it.each([
  ['shop', []],
  ['.', ['--directory', 'shop']],
])('takes the appliance.json that was named, and not the code next to it: in %s %j', async (folder, args) => {
  const file = path.join(root, 'shop/appliance.json');
  const code = path.join(root, 'shop/appliance.js');
  fs.writeFileSync(file, shop);
  fs.writeFileSync(code, `export default ${shop.replace('shop', 'other')}`);
  await configure(folder, ...args, '--file', 'appliance.json');
  expect(output.join('\n')).toContain(`wrote ${file}`);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ name: 'shop', platform: 'linux/amd64' });
});

it('writes the appliance.json that was named and is not there yet, and leaves the code alone', async () => {
  const code = path.join(root, 'shop/appliance.js');
  fs.writeFileSync(code, 'mine');
  expect(await configure('shop', '--file', 'appliance.json')).toContain('appliance deploy --file ');
  expect(JSON.parse(fs.readFileSync(path.join(root, 'shop/appliance.json'), 'utf8')).name).toBe('shop');
  expect(fs.readFileSync(code, 'utf8')).toBe('mine');
});

/** Does something in the folder while "Save changes?" waits, and says yes. */
const whileItWaits = (change: () => void) =>
  vi.mocked(prompts.confirm).mockImplementation((async ({ message }: { message: string }) => {
    if (message === 'Save changes?') change();
    return true;
  }) as never);

it('does not write another file than it read, when that one goes away during the questions', async () => {
  const other = shop.replace('shop', 'other');
  const code = path.join(root, 'shop/appliance.js');
  fs.writeFileSync(path.join(root, 'shop/appliance.json'), other);
  fs.writeFileSync(code, `export default ${shop}`);
  whileItWaits(() => fs.renameSync(code, `${code}.bak`));
  await configure('.', '--directory', 'shop');
  expect(fs.readFileSync(path.join(root, 'shop/appliance.json'), 'utf8')).toBe(other);
  expect(output.join('\n')).toContain('Apply the following changes by hand');
});

it('does not replace a file that appears during the questions', async () => {
  const file = path.join(root, 'shop/appliance.json');
  whileItWaits(() => fs.writeFileSync(file, 'mine'));
  await configure('shop');
  expect(fs.readFileSync(file, 'utf8')).toBe('mine');
  expect(process.exitCode).toBe(1);
});

it('prints the changes of a manifest that is code, and writes nothing', async () => {
  fs.writeFileSync(path.join(root, 'shop/appliance.js'), `export default ${shop}`);
  await configure('shop');
  expect(output.join('\n')).toContain('Apply the following changes by hand');
  expect(output.join('\n')).not.toContain('wrote');
  expect(fs.readdirSync(path.join(root, 'shop'))).toEqual(['appliance.js']);
});

it('says that code was not allowed, and not that the file is missing', async () => {
  terminal(false);
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  fs.writeFileSync(path.join(root, 'shop/appliance.js'), `export default ${shop}`);
  await expect(configure('.', '--directory', 'shop')).rejects.toThrow('exit 1');
  expect(output.join('\n')).toContain('appliance.js was not run');
  expect(output.join('\n')).not.toContain('not found');
});

it.each([
  ['--directory', 'shop'],
  ['--file', 'shop/appliance.js'],
])('says what is wrong in code that was allowed, and not that the file is missing: %s', async (...args) => {
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  fs.writeFileSync(path.join(root, 'shop/appliance.js'), 'export default (ctx) => ({ name: ctx.env.NAME })');
  await expect(configure('.', ...args)).rejects.toThrow('exit 1');
  expect(output.join('\n')).toContain('gets no "env"');
  expect(output.join('\n')).not.toContain('not found');
});

it('says that the file could not be written', async () => {
  fs.writeFileSync(path.join(root, 'shop/appliance.json'), shop, { mode: 0o444 });
  await configure('shop');
  expect(output.join('\n')).toMatch(/EACCES|EPERM/);
  expect(output.join('\n')).not.toContain('Next:');
  expect(process.exitCode).toBe(1);
});
