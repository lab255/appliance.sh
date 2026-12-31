// Changing Appliance itself: the source goes into an appliance, comes back as
// edits, and runs only when it was read, starts, and fits this version.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopHost } from '../src/desktop-host.ts';
import { DesktopSelf } from '../src/desktop-self.ts';
import { hunks, plainly, runs, spelled } from '../src/diff.ts';
import { selfBrief } from '../src/feedback.ts';
import { SELF } from '../src/host.ts';
import { addNote, newBoard } from '../src/model.ts';
import { digest, edited, readSource } from '../src/self-files.ts';
import { LOADS } from './keeper.ts';
import { errorsIn, failsOn, NO_SIGNAL, UNKNOWN_SIGNAL } from './known.ts';

const package_ = fileURLToPath(new URL('..', import.meta.url));
const cli = [process.execPath, join(package_, 'test/appliance-stand-in.mjs')];
let home: string;
let host: DesktopHost;
let folder: string;
const there = (file: string) => join(folder, 'src', file);

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-shell-self-')));
  process.env.HOME = process.env.USERPROFILE = home;
  folder = join(home, '.appliance/vm/appliance/workspace/appliances', SELF);
  host = new DesktopHost({ cli, home });
  await host.change(SELF, () => newBoard('Appliance Desktop'));
  await new Promise<void>((resolve) =>
    host.start(SELF, { write: () => undefined, status: (s) => s.is === 'done' && resolve() })
  );
});
after(async () => {
  host.close();
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('its source goes in whole, and comes back unchanged', async () => {
  await host.self!.prepare(SELF);
  assert.equal(await readFile(there('ui.ts'), 'utf8'), await readFile(join(package_, 'src/ui.ts'), 'utf8'));
  await stat(join(folder, 'aluminium/index.d.ts'));
  assert.deepEqual(await host.self!.changes(SELF), []);
});

test('it can be checked where it is changed, as the project’s own check does', () => {
  // What the project installs for itself is taken from here.
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const types = join(package_, 'node_modules/@types');
  const { status, stdout } = spawnSync(process.execPath, [tsc, '-p', folder, '--typeRoots', types], {
    encoding: 'utf8',
  });
  assert.equal(stdout, '');
  assert.equal(status, 0);
});

test('an agent’s edits come back as edits, and are kept until they are read', async () => {
  const ui = await readFile(there('ui.ts'), 'utf8');
  await writeFile(there('ui.ts'), ui.replace('title: words.product', "title: 'My Appliance'"));
  await writeFile(there('extra.ts'), 'export const extra = 1;\n');
  await host.self!.prepare(SELF);
  const edits = await host.self!.changes(SELF);
  assert.deepEqual(
    edits.map((e) => [e.file, e.before === null]),
    [
      ['extra.ts', true],
      ['ui.ts', false],
    ]
  );
  const [{ runs: changed }] = hunks(edits[1]);
  assert.deepEqual(
    changed.map((r) => [r.is, r.lines.length]),
    [
      ['same', 3],
      ['out', 1],
      ['in', 1],
      ['same', 3],
    ]
  );
});

test('a file that can’t be one of its own is refused', async () => {
  await writeFile(there('Not It.mjs'), '');
  await assert.rejects(host.self!.changes(SELF), /“Not It.mjs” is not a name for one of its files/);
  await rm(there('Not It.mjs'));
});

test('edits are used as they were read, once they start', async () => {
  const edits = await host.self!.changes(SELF);
  // Changed after it was read: that has no effect.
  await writeFile(there('extra.ts'), 'throw 1;\n');
  assert.equal(host.hasEdits(), false);
  await host.self!.use!(edits);
  assert.equal(host.hasEdits(), true);
  const copy = join(home, '.appliance/shell-desktop/src');
  assert.equal(await readFile(join(copy, 'extra.ts'), 'utf8'), 'export const extra = 1;\n');
  assert.deepEqual(edited(join(package_, 'src'), home), { folder: copy });
});

test('what does not start is not used, and what was in use stays', async () => {
  const copy = join(home, '.appliance/shell-desktop/src');
  const before = digest(readSource(copy));
  const desktop = await readFile(join(package_, 'src/desktop.ts'), 'utf8');
  const use = (after: string) => host.self!.use!([{ file: 'desktop.ts', before: desktop, after }]);
  await assert.rejects(use('const = 1;\n'), /desktop\.ts is not valid/);
  await assert.rejects(use(`throw new Error('no such view');\n${desktop}`), /it does not start: .+/);
  assert.equal(digest(readSource(copy)), before);
});

test('edits are not used, or lost, when Appliance was updated under the open window', async () => {
  const root = await mkdtemp(join(home, 'updated-'));
  await cp(join(package_, 'src'), join(root, 'src'), { recursive: true });
  process.env.APPLIANCE_SHELL_ROOT = root;
  const self = new DesktopSelf(async () => ({ code: 0, text: '' }), join(root, 'home'), true);
  delete process.env.APPLIANCE_SHELL_ROOT;
  await writeFile(join(root, 'src/newer.ts'), 'export {};\n');
  await assert.rejects(self.use!([]), /updated while it was open/);
  await assert.rejects(stat(join(root, 'home/.appliance')));
});

test('discarding puts the source back', async () => {
  await host.self!.discard(SELF);
  assert.deepEqual(await host.self!.changes(SELF), []);
});

test('an agent is told where the window was pointed at', () => {
  const board = newBoard('Appliance Desktop');
  addNote(board, 'desktop', 'Wider', { page: 'agents', element: 'agents.codex.use', shows: '' });
  const text = selfBrief(board, host.self!.named);
  assert.match(
    text,
    /### The Agents page \(`desktop`\)\n\n- Screen: `agents`\n- `testId`: `agents\.\$\{id\}\.use`\n\n> Wider/
  );
});

test('the text for an agent names parts of the window as the source does', () => {
  const { named } = host.self!;
  const ids = [
    'shell.stop',
    'browse.search',
    'browse.do-this.get',
    'plugins.do-this.on',
    'review.do-this.ts',
    'settings.apart',
    'settings.together.card',
    'do-this',
  ];
  assert.deepEqual(ids.map(named), [
    'shell.stop',
    'browse.search',
    'browse.${item.id}.get',
    'plugins.${id}.on',
    'review.${edit.file}',
    'settings.apart',
    'settings.together.card',
    'window',
  ]);
  const board = newBoard('Do this');
  addNote(board, 'block.shop', 'Do this', { page: 'http://do.this/', element: 'do-this', shows: 'Do this' });
  addNote(board, 'desktop', 'Wider', { page: 'app:do-this', element: 'installed.do-this.state', shows: 'Do this' });
  addNote(board, 'desktop', 'Higher', { page: 'do-this/page', element: 'do-this', shows: '' });
  const text = selfBrief(board, named);
  assert.match(text, /Screen: `app:`\n- `testId`: `installed\.\$\{item\.id\}\.state`\n\n> Wider/);
  assert.match(text, /> Higher/);
  assert.doesNotMatch(text, /do.this/i);
});

test('a difference keeps what did not change, and hides nothing', () => {
  assert.deepEqual(runs('a\nb\nc\n', 'a\nx\nc\nd\n'), [
    { is: 'same', lines: ['a'] },
    { is: 'out', lines: ['b'] },
    { is: 'in', lines: ['x'] },
    { is: 'same', lines: ['c'] },
    { is: 'in', lines: ['d'] },
  ]);
  const far = Array.from({ length: 30 }, (_, n) => `${n}`);
  const edit = { file: 'x.ts', before: far.join('\n'), after: ['new', ...far.slice(0, -1), 'end'].join('\n') };
  assert.deepEqual(
    hunks(edit).map((h) => h.line),
    [1, 28]
  );
  assert.equal(plainly('a\u202eb\tc\u200b'), 'a\\u{202e}b\tc\\u{200b}');
  // Typed as such a code, it does not read as the character.
  assert.equal(spelled('\u200d \\u{200d} \\n'), '\\u{200d} \\\\u{200d} \\n');
  const both = ['\\\u200d', '\\u{200d}', '\\\\u{200d}', '\u200d', '\\\\\u200d'];
  assert.equal(new Set(both.map(spelled)).size, both.length);
});

const PACKAGED: Record<string, string> = {
  never: '{"changeable":false}',
  off: '{"changeable":true}',
  on: '{"changeable":true}',
};
/** The launcher, with a window that only says which source it was given. */
async function launch(
  args: string[],
  copy?: { base?: string; code: number },
  after = (_home: string) => {},
  before = async (_home: string) => {}
): Promise<string[]> {
  const root = await mkdtemp(join(home, 'root-'));
  for (const file of ['appliance-shell.mjs', 'lock.mjs', 'parent.mjs'])
    await cp(join(package_, 'bin', file), join(root, 'bin', file));
  await mkdir(join(root, 'src'));
  for (const file of LOADS) {
    await cp(join(package_, 'src', file), join(root, 'src', file));
  }
  await writeFile(join(root, 'src/desktop.ts'), '// 0\n');
  await writeFile(
    join(root, 'bin/window.mjs'),
    `import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const [, , entry] = process.argv;
const plain = process.env.APPLIANCE_SHELL_PLAIN ? ['plain'] : [];
console.log([entry.includes('shell-desktop') ? 'copy' : 'original', process.env.APPLIANCE_SHELL_NOTE, ...plain].join(':'));
const once = process.env.HOME + '/reopened';
if (process.env.REOPEN && !existsSync(once)) {
  writeFileSync(once, '');
  writeFileSync(process.env.APPLIANCE_SHELL_REQUESTS + '/' + process.pid, '{"do":"reopen","self":null}');
  process.kill(Number(process.env.APPLIANCE_SHELL_KEEPER), 'SIGUSR2');
  setTimeout(() => {}, 10_000);
} else process.exit(Number(readFileSync(entry, 'utf8').slice(3)));`
  );
  const own = join(root, 'home');
  await mkdir(join(own, '.appliance/shell-desktop/src'), { recursive: true });
  // An app that can't be changed, and one that asks, whether that was turned on or not.
  const [packaged] = args.filter((arg) => arg in PACKAGED);
  if (packaged) await writeFile(join(root, 'build.json'), PACKAGED[packaged]);
  await writeFile(join(own, '.appliance/shell-window.json'), JSON.stringify({ changes: packaged !== 'off' }));
  if (copy) {
    await writeFile(join(own, '.appliance/shell-desktop/src/desktop.ts'), `// ${copy.code}\n`);
    await writeFile(join(own, '.appliance/shell-desktop/base'), copy.base ?? digest(readSource(join(root, 'src'))));
  }
  await before(own);
  const child = spawn(
    process.execPath,
    [join(root, 'bin/appliance-shell.mjs'), ...args.filter((a) => a !== 'reopen' && !(a in PACKAGED))],
    {
      env: { ...process.env, HOME: own, USERPROFILE: own, ...(args.includes('reopen') ? { REOPEN: '1' } : {}) },
    }
  );
  let out = '';
  let errors = '';
  child.stdout.on('data', (data) => (out += data));
  child.stderr.on('data', (data) => (errors += data));
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, `the launcher ended with ${code}: ${out}${errors}`);
  after(own);
  return [...out.trim().split('\n'), ...errorsIn(errors)];
}

test('the launcher uses the edited copy, and the original when that fails or is told to', async () => {
  const [plain, used, broken, old, told] = await Promise.all([
    launch([]),
    launch([], { code: 0 }),
    launch([], { code: 1 }),
    launch([], { code: 0, base: 'another version' }),
    launch(['--original'], { code: 0 }),
  ]);
  assert.deepEqual(plain, ['original:']);
  assert.deepEqual(used, ['copy:']);
  assert.deepEqual([broken[0], broken.length], ['copy:', 2]);
  assert.match(broken[1], /^original:Your edited Appliance did not start/);
  assert.match(old[0], /^original:Appliance was updated/);
  assert.deepEqual(told, ['original:']);
  const [never, off, on] = await Promise.all(['never', 'off', 'on'].map((how) => launch([how], { code: 0 })));
  assert.deepEqual([never, off], [['original:'], ['original:']], 'an installed app has no edited copy');
  assert.deepEqual(on, ['copy:'], 'but once that is turned on in Settings');
});

test('the way back turns it off before any window opens, and plugins with code don’t start', async () => {
  const code = (home: string) => new DesktopHost({ home, packaged: true, changeable: 'asked' }).plugins.code;
  await launch(['on'], { code: 0 }, (home) => assert.equal(code(home), true));
  const back = await launch(['on', '--original'], { code: 0 }, (home) => {
    assert.equal(code(home), false);
    assert.ok(!existsSync(join(home, '.appliance/shell-desktop')));
  });
  assert.deepEqual(back, ['original:']);
});

test('the way back opens also where it can’t be turned off, and then without plugins', async () => {
  const cannot = async (home: string) => {
    // No lock can be made there.
    await mkdir(join(home, '.appliance/shell-window.lock'));
  };
  const gone = (home: string) => assert.ok(!existsSync(join(home, '.appliance/shell-desktop')));
  const [said, ...more] = await launch(['on', '--original'], { code: 0 }, gone, cannot);
  assert.match(said, /^original:Your change wasn’t saved: .* Plugins are off for this time.*:plain$/);
  assert.deepEqual(more, []);
  // With a file that can't be read it is off, so there is nothing to save.
  const damaged = (home: string) => writeFile(join(home, '.appliance/shell-window.json'), '{"changes": tr');
  const kept = (home: string) =>
    assert.equal(readFileSync(join(home, '.appliance/shell-window.json'), 'utf8'), '{"changes": tr');
  assert.deepEqual(await launch(['on', '--original'], { code: 0 }, kept, damaged), ['original:']);
});

/** What is seen on Windows: the window that asks ends, badly, as an edit that does not start. */
const ASKED_IN_VAIN = [
  'copy:',
  'original:Your edited Appliance did not start, so this is the original. The edits are kept.',
  UNKNOWN_SIGNAL,
];
test(
  'the launcher opens a window again when it asks',
  failsOn({ win32: { why: NO_SIGNAL, error: { actual: ASKED_IN_VAIN } } }, async () => {
    assert.deepEqual(await launch(['reopen'], { code: 0 }), ['copy:', 'copy:']);
  })
);
