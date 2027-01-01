import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as prompts from '@inquirer/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkManifest, withoutNotes } from '@appliance.sh/sdk';
import { inQuotes } from './utils/errors.js';

vi.mock('@inquirer/prompts');

const before = { cwd: process.cwd(), argv: process.argv, stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
let root: string;
let output: string[];

const terminal = (stdin: boolean | undefined, stdout = stdin) => {
  Object.assign(process.stdin, { isTTY: stdin });
  Object.assign(process.stdout, { isTTY: stdout });
};

beforeEach(() => {
  terminal(true);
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
  terminal(before.stdin, before.stdout);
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
  vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
  const file = path.join(root, 'shop/appliance.json');
  fs.writeFileSync(file, shop);
  fs.writeFileSync(path.join(root, 'shop/appliance.js'), 'export default {}');
  expect(await configure('shop', '--file', './appliance.json')).toContain(`appliance deploy --file ${inQuotes(file)}`);
});

it.each([
  ['shop', []],
  ['.', ['--directory', 'shop']],
])('takes the appliance.json that was named, and not the code next to it: in %s %j', async (folder, args) => {
  vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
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
  vi.mocked(prompts.confirm).mockImplementation((async () => {
    change();
    return true;
  }) as never);

it('does not write another file than it read, when that one goes away during the questions', async () => {
  vi.stubEnv('APPLIANCE_TRUST_MANIFEST', '1');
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

describe('without a terminal', () => {
  const file = () => path.join(root, 'shop/appliance.json');
  const written = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
  /** Runs it and returns the exit code, also of a run that ends early. */
  const exits = async (...args: string[]) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw Object.assign(new Error('exit'), { code });
    }) as never);
    try {
      await configure('shop', ...args);
      return process.exitCode ?? 0;
    } catch (error) {
      return (error as { code: number }).code;
    } finally {
      exit.mockRestore();
    }
  };
  beforeEach(() => terminal(false));

  it('asks nothing and writes nothing, and names --yes', async () => {
    expect(await exits()).toBe(1);
    expect(output.at(-1)).toContain('`appliance configure --yes`');
    expect(fs.readdirSync(path.join(root, 'shop'))).toEqual([]);
  });

  it.each([
    [{}, { type: 'framework', framework: 'auto' }],
    [{ 'package.json': '{}' }, { type: 'framework', framework: 'auto' }],
    [{ 'app.py': '' }, { type: 'framework', framework: 'python' }],
    [{ Dockerfile: 'FROM scratch\nEXPOSE 3000' }, { type: 'container', port: 3000 }],
  ])('writes with --yes what the folder says: %j', async (files, expected) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'shop', name), text);
    expect(await exits('--yes')).toBe(0);
    expect(written()).toEqual({ manifest: 'v1', name: 'shop', ...expected });
    expect(withoutNotes(checkManifest(written()))).toEqual([]);
    expect(output.join('\n')).toContain(`wrote ${file()}`);
    expect(output.at(-1)).toBe('Next: run your app with `appliance dev`');
    expect(prompts.confirm).not.toHaveBeenCalled();
  });

  it('takes the answers of the options', async () => {
    const options = ['--name', 'store', '--type', 'container', '--port', '9000', '--platform', 'linux/arm64'];
    expect(await exits('--yes', ...options)).toBe(0);
    expect(written()).toEqual({
      manifest: 'v1',
      name: 'store',
      type: 'container',
      port: 9000,
      platform: 'linux/arm64',
    });
  });

  it.each([
    [['--name', 'My Shop'], "cannot be an app's name"],
    [['--port', 'web'], '"web" is not a port number'],
    [['--type', 'node'], '"node" is not a type'],
    [['--type', 'container', '--framework', 'node'], '`framework` is not a field'],
  ])('writes nothing for a wrong answer: %j', async (options, reason) => {
    expect(await exits('--yes', ...options)).toBe(1);
    expect(output.join('\n')).toContain(reason);
    expect(fs.existsSync(file())).toBe(false);
  });

  it('leaves a file that is there alone, unless --force says otherwise', async () => {
    const mine = JSON.stringify({ $schema: 'x', ...JSON.parse(shop), replicas: 2 });
    fs.writeFileSync(file(), mine, { mode: 0o640 });
    expect(await exits('--yes', '--port', '81')).toBe(1);
    expect(output.at(-1)).toContain('add --force');
    expect(fs.readFileSync(file(), 'utf8')).toBe(mine);

    expect(await exits('--yes', '--force', '--port', '81')).toBe(0);
    expect(written()).toMatchObject({ $schema: 'x', name: 'shop', port: 81, replicas: 2 });
    if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(path.join(root, 'shop'))).toEqual(['appliance.json']);
  });

  // Windows makes links only with a special right.
  it.skipIf(process.platform === 'win32').each([
    ['outside', '../elsewhere.json', true],
    ['outside, to nothing', '../elsewhere.json', false],
    ['inside', 'other.json', true],
  ])('writes through no link: %s', async (_, target, exists) => {
    const elsewhere = path.join(root, 'shop', target);
    if (exists) fs.writeFileSync(elsewhere, shop);
    fs.symlinkSync(target, file());
    expect(await exits('--yes', '--force')).toBe(1);
    expect(fs.readlinkSync(file())).toBe(target);
    expect(exists ? fs.readFileSync(elsewhere, 'utf8') : fs.existsSync(elsewhere)).toBe(exists && shop);
  });
});

it('asks nothing that an option answers', async () => {
  await configure('shop', '--name', 'store', '--type', 'container', '--port', '9000');
  expect(prompts.input).not.toHaveBeenCalled();
  expect(prompts.number).not.toHaveBeenCalled();
  expect(prompts.select).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fs.readFileSync(path.join(root, 'shop/appliance.json'), 'utf8'))).toMatchObject({
    name: 'store',
    port: 9000,
  });
});
