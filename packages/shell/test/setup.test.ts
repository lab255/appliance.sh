// Setup keeps a clone of Aluminium inside this repository. Whatever it finds
// there, it must not touch the repository around it.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const base = await realpath(await mkdtemp(join(tmpdir(), 'appliance-setup-')));
// Nobody's own settings or hooks. Before the script is read, which keeps what there is.
await writeFile(join(base, 'gitconfig'), '');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
const script = new URL('../scripts/source.mjs', import.meta.url).href;
const { getSource } = (await import(script)) as {
  getSource(what: { root: string; rev: string; source: string; patch: string }): void;
};

let around: string;
let root: string;
let source: string;
let rev: string;
let patch: string;
let was: unknown;

const git = (cwd: string, ...args: string[]): string => {
  const { status, stdout, stderr } = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8' }
  );
  assert.equal(status, 0, `git ${args.join(' ')}: ${stderr}`);
  return stdout.trim();
};
async function repository(folder: string, files: Record<string, string>): Promise<string> {
  await mkdir(folder, { recursive: true });
  git(folder, 'init', '--quiet', '--template=');
  for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
  git(folder, 'add', '.');
  git(folder, 'commit', '--quiet', '-m', 'first');
  return git(folder, 'rev-parse', 'HEAD');
}
/** Every file of the repository around it, git's own included, and what each says. */
async function everything(): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(around, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && !path.startsWith(root)) found[path] = await readFile(path, 'base64');
  }
  return found;
}
const get = () => getSource({ root, rev, source, patch });
const patched = async () => assert.equal(await readFile(join(root, 'README.md'), 'utf8'), 'Theirs, and ours\n');

before(async () => {
  source = join(base, 'source');
  // The same names as in the repository around it, as Aluminium has.
  rev = await repository(source, { 'README.md': 'Theirs\n', 'only-theirs.txt': 'x\n' });
  patch = join(base, 'ours.patch');
  await writeFile(
    patch,
    ['--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-Theirs', '+Theirs, and ours', ''].join('\n')
  );
});
after(() => rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

/** A repository with work in it that was not committed. */
beforeEach(async () => {
  around = await mkdtemp(join(base, 'around-'));
  await repository(around, { 'README.md': 'Mine\n', '.gitignore': '.aluminium\n', 'staged.txt': '1\n' });
  await writeFile(join(around, 'README.md'), 'Mine, not committed\n');
  await writeFile(join(around, 'staged.txt'), '2\n');
  git(around, 'add', 'staged.txt');
  root = join(around, 'packages', 'shell', '.aluminium');
  await mkdir(join(root, '..'), { recursive: true });
  was = await everything();
});

test('gets the source, and gets it again over what was there', async () => {
  get();
  await patched();
  get();
  await patched();
  assert.deepEqual(await everything(), was);
});

test('makes the clone when an earlier try left an empty one', async () => {
  await mkdir(join(root, '.git'), { recursive: true });
  get();
  await patched();
  assert.deepEqual(await everything(), was);
});

test('refuses a folder with files in it and no clone, and changes nothing', async () => {
  const inside = async () => {
    const all = await readdir(root, { recursive: true });
    return Promise.all(
      all.sort().map(async (name) => [name, await readFile(join(root, name), 'utf8').catch(() => null)])
    );
  };
  for (const left of ['no .git', 'an empty .git']) {
    for (const file of ['README.md', '.hidden']) {
      await mkdir(join(root, left === 'no .git' ? '' : '.git'), { recursive: true });
      await writeFile(join(root, file), 'Edited, and nowhere else\n');
      const before = await inside();
      assert.throws(get, (error: Error) => error.message.includes(root) && /did not make/.test(error.message));
      assert.deepEqual(await inside(), before, `${left}, ${file}`);
      assert.deepEqual(await everything(), was);
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }
  // Nothing in it is as good as not there.
  await mkdir(root);
  get();
  await patched();
});

test('goes on where a fetch failed', async () => {
  assert.throws(() => getSource({ root, rev, source: join(base, 'nowhere'), patch }), /fetch/);
  assert.deepEqual(await everything(), was);
  get();
  await patched();
  assert.deepEqual(await everything(), was);
});

test('takes a clone from before they said whose they are, if its setup had finished', async () => {
  get();
  git(root, 'config', '--unset', 'appliance.setup');
  assert.throws(get, /did not make/);
  await mkdir(join(root, 'ready'));
  await writeFile(join(root, 'ready/source'), '');
  get();
  await patched();
  assert.deepEqual(await everything(), was);
});

test('refuses a clone that is half made, and changes nothing', async () => {
  get();
  const whole = join(base, 'whole');
  await rm(whole, { recursive: true, force: true });
  await rename(root, whole);
  for (const missing of ['HEAD', 'config', 'objects', 'refs']) {
    await cp(whole, root, { recursive: true });
    await rm(join(root, '.git', missing), { recursive: true });
    assert.throws(get, `without ${missing}`);
    assert.deepEqual(await everything(), was, `without ${missing}`);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  // As when it was stopped right after the first file.
  await mkdir(join(root, '.git'), { recursive: true });
  await writeFile(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
  assert.throws(get, /did not finish making/);
  assert.deepEqual(await everything(), was);
});

test('refuses the clone of somebody else, and one that is really elsewhere', async () => {
  await repository(root, { 'README.md': 'Somebody’s\n' });
  await writeFile(join(root, 'README.md'), 'Somebody’s, not committed\n');
  assert.throws(get, /did not make/);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), 'Somebody’s, not committed\n');
  assert.ok(!existsSync(join(root, 'only-theirs.txt')));

  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  await mkdir(root);
  await writeFile(join(root, '.git'), `gitdir: ${join(around, '.git')}\n`);
  assert.throws(get, /did not make/);
  assert.deepEqual(await everything(), was);
});

test('run from a git hook, it is still about its own clone', async () => {
  const code = `import(${JSON.stringify(script)}).then(({ getSource }) => getSource(${JSON.stringify({ root, rev, source, patch })}))`;
  const { status, stderr } = spawnSync(process.execPath, ['-e', code], {
    cwd: around,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_DIR: join(around, '.git'),
      GIT_WORK_TREE: around,
      GIT_INDEX_FILE: join(around, '.git/index'),
      GIT_OBJECT_DIRECTORY: join(around, '.git/objects'),
    },
  });
  assert.equal(status, 0, stderr);
  await patched();
  assert.deepEqual(await everything(), was);
});
