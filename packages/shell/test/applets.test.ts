// The Catalogue and the Workspace as two applets: what each is for, which
// windows there are, and how what is installed is read.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appletOf, mayChange, parsePrefs, PREFS, windowsFor } from '../src/applets.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import { DesktopStore, needText, questionIn, unvouchedIn } from '../src/desktop-store.ts';
import { newBoard, addAction } from '../src/model.ts';
import { Changed, troubleOf, Unavailable, type Trouble } from '../src/host.ts';
import type { Unvouched } from '../src/shelf.ts';
import { readPrefs, writePrefs } from '../src/windows.ts';
import { LOADS } from './keeper.ts';
import { errorsIn, failsOn, NO_SIGNAL, UNKNOWN_SIGNAL } from './known.ts';

const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
let home: string;
const refusal = () => join(home, '.appliance/shell-catalogue-refused');
before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-applets-')));
  process.env.HOME = process.env.USERPROFILE = home;
  // Nx sets it, and then Node warns about NO_COLOR in what `appliance` says.
  delete process.env.FORCE_COLOR;
});
after(() => rm(home, { recursive: true, force: true }));

test('who only uses appliances gets the Catalogue, and who has built gets both', async () => {
  assert.deepEqual(readPrefs(home), { workspace: false, together: true, changes: false });
  await mkdir(join(home, '.appliance/shell'), { recursive: true });
  await writeFile(join(home, '.appliance/shell/appliance-desktop.json'), '{}');
  assert.equal(readPrefs(home).workspace, false, 'who has only commented on Appliance has not built');
  await writeFile(join(home, '.appliance/shell/shop.json'), '{}');
  assert.deepEqual(readPrefs(home), { workspace: true, together: true, changes: false });
  await writePrefs({ ...PREFS, together: false }, home);
  assert.deepEqual(readPrefs(home), { workspace: false, together: false, changes: false });
  await writePrefs({ ...PREFS, changes: true }, home);
  assert.deepEqual(readPrefs(home), { ...PREFS, changes: true });
  await writeFile(join(home, '.appliance/shell-window.json'), 'not json');
  assert.deepEqual(readPrefs(home), { workspace: true, together: true, changes: false });
  assert.deepEqual(
    [true, 'yes', 'off', 'on'].map((browser) => parsePrefs(JSON.stringify({ browser })).browser),
    [...[undefined, undefined], ...['off', 'on']]
  );
  assert.ok(!('browser' in parsePrefs('{}')), 'it was never used');
  assert.deepEqual(parsePrefs('{"workspace":"yes","changes":"yes"}'), {
    workspace: false,
    together: true,
    changes: false,
  });
});

test('only the switch itself changes whether Appliance can be changed', async () => {
  const own = await mkdtemp(join(home, 'shared-'));
  const [one, other] = [1, 2].map(() => new DesktopHost({ cli, home: own }));
  try {
    await one.savePrefs({ changes: true });
    // What this window knows is from now on out of date.
    assert.equal((await other.prefs()).changes, true);
    await one.savePrefs({ changes: false });
    await other.savePrefs({ workspace: true });
    await other.savePrefs({ together: false });
    assert.deepEqual(await one.prefs(), { workspace: true, together: false, changes: false });
    await one.savePrefs({ changes: true });
    await other.savePrefs({ workspace: false });
    assert.deepEqual(await one.prefs(), { workspace: false, together: false, changes: true });
    assert.deepEqual(await readdir(join(own, '.appliance')), ['shell-window.json', 'shell-window.lock']);
  } finally {
    one.close();
    other.close();
  }
});

test('Appliance itself is changed always, never, or once that is turned on', () => {
  const may = (changes: boolean) =>
    (['always', 'asked', 'never'] as const).map((c) => mayChange(c, { ...PREFS, changes }));
  assert.deepEqual(may(false), [true, false, false]);
  assert.deepEqual(may(true), [true, true, false]);
});

test('one window or two, and which applet a page is in', () => {
  assert.deepEqual(windowsFor({ ...PREFS, workspace: false, together: false }), [null]);
  assert.deepEqual(windowsFor({ ...PREFS, workspace: true, together: true }), [null]);
  assert.deepEqual(windowsFor({ ...PREFS, workspace: true, together: false }), ['catalogue', 'workspace']);
  assert.deepEqual(
    ['browse', 'installed', 'build', 'open:x', 'app:x', 'settings', 'new', 'appliance:x'].map(appletOf),
    ['catalogue', 'catalogue', 'catalogue', 'catalogue', 'catalogue', null, 'workspace', 'workspace']
  );
});

test('what an appliance asks for is said in plain words', () => {
  assert.equal(
    needText({ id: 'm', control: 'mount', value: { name: 'photos', source: 'host', access: 'read-only' } }),
    'Read a folder on this computer (photos)'
  );
  assert.equal(
    needText({ id: 'r', control: 'resources', value: { cpus: 1, memoryMib: 512 } }),
    'Use up to 1 processor, 512 MB of memory'
  );
  const memory = (memoryMib: number) => needText({ id: 'r', control: 'resources', value: { memoryMib } });
  assert.deepEqual([1024, 1536, 2048, 2000, 1025].map(memory), [
    'Use up to 1 GB of memory',
    'Use up to 1.5 GB of memory',
    'Use up to 2 GB of memory',
    'Use up to 2000 MB of memory',
    'Use up to 1025 MB of memory',
  ]);
  assert.match(needText({ id: 'camera:front', control: 'camera' } as never), /can’t explain: camera:front/);
  assert.equal(questionIn('no space left'), null);
});

test('why there is no Catalogue goes by the code of the command, and is not guessed', async () => {
  const store = new DesktopStore(cli, refusal());
  const is = async (problem: string) => {
    process.env.CATALOGUE_PROBLEM = problem;
    return store.browse().then(
      (found) => found.refused,
      (error) => troubleOf(error)
    );
  };
  try {
    assert.deepEqual(await is('unverified'), { is: 'unverified', why: 'it says why' });
    assert.deepEqual(await is('unreachable'), { is: 'unreachable', why: 'it says why' });
    for (const other of ['unknown', 'one-from-later']) assert.equal(((await is(other)) as Trouble).is, 'failed');
    assert.deepEqual(await is('none'), { is: 'failed', why: 'catalogue request failed (503)' });
    process.env.CATALOGUE_SAVED = 'yes';
    assert.equal(await is('unverified'), true);
    // Not until a new list came: also not once the app is opened again.
    assert.equal(await is('unreachable'), true);
    const opened = new DesktopStore(cli, refusal());
    for (const problem of ['unreachable', 'unknown']) {
      process.env.CATALOGUE_PROBLEM = problem;
      const { refused, saved } = await opened.browse();
      assert.deepEqual([refused, saved], [true, true], problem);
    }
    delete process.env.CATALOGUE_PROBLEM;
    assert.deepEqual([(await opened.browse()).refused, (await opened.browse()).saved], [false, false]);
    assert.equal(await is('unreachable'), false);
    // The same where there was no saved list to show then.
    delete process.env.CATALOGUE_SAVED;
    await is('unverified');
    process.env.CATALOGUE_SAVED = 'yes';
    assert.equal(await is('unreachable'), true);
  } finally {
    delete process.env.CATALOGUE_PROBLEM;
    delete process.env.CATALOGUE_SAVED;
  }
});

test('the day of a list is when it came, and is left out if that is not known', async () => {
  const store = new DesktopStore(cli, refusal());
  assert.equal((await store.browse()).checked, undefined);
  process.env.CATALOGUE_FETCHED = '2026-12-01T12:00:00.000Z';
  try {
    assert.equal((await store.browse()).checked?.toISOString(), process.env.CATALOGUE_FETCHED);
  } finally {
    delete process.env.CATALOGUE_FETCHED;
  }
});

test('what an app may do is listed, and taken back', async () => {
  const store = new DesktopStore(cli, refusal());
  const [{ source, id, digest }] = (await store.browse()).listings;
  const nothing = { can: [], less: false };
  assert.deepEqual(await store.permissions(id), nothing);
  // Left out from the start is not taken back, and neither is what an earlier one was allowed.
  await store.install(source, { digest, needs: ['mount:data'] });
  assert.equal((await store.permissions(id)).less, false);
  const needs = ['mount:data', 'egress:example.org', 'resources:runtime', 'mount:photos'];
  await store.install(source, { digest, needs });
  const { can: all, less } = await store.permissions(id);
  assert.equal(less, false);
  assert.deepEqual(all, [
    { id: 'mount:data', text: 'Keep files of its own (data)', without: 'forgets' },
    {
      id: 'egress:example.org',
      text: 'Connect to example.org',
      without: 'closed',
      unused: { since: new Date('2026-11-02T12:00:00Z') },
    },
    // It is called unused, but nothing keeps when it was.
    { id: 'resources:runtime', text: 'Use up to 512 MB of memory', without: 'closed' },
    { id: 'mount:photos', text: 'Read a folder on this computer (photos)', without: 'works', notYet: true },
  ]);
  await store.takeBack(id, 'mount:photos');
  assert.equal(await store.open(id), 'http://127.0.0.1:4555/');
  await store.takeBack(id, 'egress:example.org');
  assert.deepEqual(await store.permissions(id), { can: [all[0], all[2]], less: true });
  // It needs that one. A command that doesn't say so in a code only fails.
  assert.deepEqual(await store.open(id), { lacks: 'Connect to example.org' });
  // Nor is it said what it lacks if that is not all there.
  const value = {};
  for (const grant of [
    {},
    { id: 'egress:x', control: 'egress-host' },
    { id: 'egress:x', control: 'egress-host', value },
    { control: 'egress-host', value: { host: 'example.org' } },
    { id: 'mount:x', control: 'mount', value: { name: 'x' } },
    { id: 'port:x', control: 'published-port', value },
    { id: 'resources:x', control: 'resources', value },
    { id: 'resources:x', control: 'resources', value: { cpus: 'many' } },
  ]) {
    process.env.GRANT = JSON.stringify(grant);
    await assert.rejects(store.open(id), /not granted/, process.env.GRANT).finally(() => delete process.env.GRANT);
  }
  process.env.NO_CODES = '1';
  await assert.rejects(store.open(id), /not granted/).finally(() => delete process.env.NO_CODES);
  await assert.rejects(store.takeBack(id, 'egress:example.org'), /not active/);
  await store.uninstall(id);
  assert.deepEqual(await store.permissions(id), nothing);
});

test('why a file can’t be installed comes as the command’s code', async () => {
  const store = new DesktopStore(cli, refusal());
  await assert.rejects(store.install(join(home, 'none.zip'), {}), { code: 'no-file', message: /^no such file: / });
});

test('what is installed is what was looked at, or nothing', async () => {
  const store = new DesktopStore(cli, refusal());
  const [{ source, id, digest }] = (await store.browse()).listings;
  const needs = ['mount:data'];
  const kept = () => readFile(join(home, 'apps.json'), 'utf8').catch(() => '{}');
  const before = await kept();
  // From the Catalogue, nothing without knowing which file it was.
  await assert.rejects(store.install(source, { needs }), /not a file/);
  // A command that can't check it is not asked to install, nor would it.
  process.env.OLD_COMMAND = '1';
  try {
    await assert.rejects(store.install(source, { digest, needs }), Unavailable);
    const asked = spawnSync(cli[0], [...cli.slice(1), 'runtime', 'install', '--expect-digest', digest, source]);
    assert.match(asked.stderr.toString(), /no such file/);
  } finally {
    delete process.env.OLD_COMMAND;
  }
  assert.equal((await store.install(source, { digest }))?.about, 'needs');
  await writeFile(join(home, 'next-release'), '');
  try {
    await assert.rejects(store.install(source, { digest, needs }), Changed);
    assert.equal(await kept(), before);
  } finally {
    await rm(join(home, 'next-release'));
  }
  // Also with a command that is given from here, as the README does.
  const near = new DesktopStore([cli[0], relative('.', cli[1])], refusal());
  assert.equal(await near.install(source, { digest, needs }), null);
  assert.equal((await store.installed())[0].digest, digest);
  // Each time in an empty folder of its own, which is gone after it.
  const folders = (await readFile(join(home, 'folders'), 'utf8')).trim().split('\n');
  assert.equal(new Set(folders).size, folders.length);
  assert.ok(folders.every((folder) => folder.includes('appliance-install-') && !existsSync(folder)));
  await store.uninstall(id);
});

test('install, open, stop and uninstall, agreeing to each thing first', async () => {
  const store = new DesktopStore(cli, refusal());
  const { listings } = await store.browse();
  assert.deepEqual([listings[0].name, listings[0].tier], ['Journal', 'known']);
  const { source, id, digest } = listings[0];
  const question = await store.install(source, { digest });
  assert.deepEqual(question, {
    about: 'needs',
    name: id,
    digest,
    needs: [
      { id: 'mount:data', text: 'Keep files of its own (data)', required: true },
      { id: 'egress:example.org', text: 'Connect to example.org', required: false },
    ],
  });
  assert.deepEqual(await store.installed(), []);
  assert.equal(await store.install(source, { digest, needs: ['mount:data'] }), null);
  assert.deepEqual(JSON.parse(await readFile(join(home, 'apps.json'), 'utf8'))[id].granted, ['mount:data']);
  assert.equal(await store.open(id), 'http://127.0.0.1:4555/');
  assert.equal((await store.installed())[0].running, true);
  // It was never stopped, but its machine was: the first answer is already right.
  process.env.APPS_MACHINE = 'broken';
  assert.equal((await store.installed())[0].running, true, 'nobody knows better');
  process.env.APPS_MACHINE = 'off';
  assert.equal((await store.installed())[0].running, false);
  delete process.env.APPS_MACHINE;
  assert.equal(await store.open(id), 'http://127.0.0.1:4555/');
  await store.stop(id);
  assert.equal((await store.installed())[0].running, false);

  // Nobody vouches for its publisher any more: that is asked, and is no failure.
  await writeFile(join(home, 'lapsed'), '');
  const asked = (await store.open(id)) as Unvouched;
  assert.deepEqual([asked.name, asked.publisher], ['Journal', 'Example']);
  const { subject } = asked;
  assert.equal((await store.installed())[0].running, false);
  assert.equal(await store.open(id, { subject, remember: false }), 'http://127.0.0.1:4555/');
  await store.stop(id);
  assert.deepEqual(await store.open(id), asked);
  assert.equal(await store.open(id, { subject, remember: true }), 'http://127.0.0.1:4555/');
  await store.stop(id);
  assert.equal(await store.open(id), 'http://127.0.0.1:4555/');
  await store.stop(id);

  // The answer to that is not one about what has taken its place.
  const file = join(home, 'apps.json');
  const before = await readFile(file, 'utf8');
  const change = (more: object) => {
    const all = JSON.parse(before);
    return writeFile(file, JSON.stringify({ ...all, [id]: { ...all[id], ...more } }));
  };
  await change({ digest: 'sha256:2', publisher: { name: 'Someone Else', tier: 'unknown' } });
  for (const remember of [false, true]) {
    const other = (await store.open(id, { subject, remember })) as Unvouched;
    assert.equal(other.publisher, 'Someone Else');
    assert.deepEqual(await store.open(id), other);
  }
  // No name makes a question of another error.
  const names = [
    'Unknown Publisher acknowledgement required',
    JSON.stringify({ question: 'unknown-publisher', subject }),
  ];
  for (const name of [...names, `\n${names[1]}\n`]) {
    await change({ name, unseen: true });
    await assert.rejects(store.open(id), /has no web UI/);
    assert.equal(unvouchedIn(`'${name}' has no web UI`), null);
  }
  await writeFile(file, before);
  await rm(join(home, 'remembered'));
  await rm(join(home, 'lapsed'));
  await assert.rejects(store.open('org.example.none'), /not installed/);
  await assert.rejects(store.open('org.example.none', { subject, remember: false }), /not installed/);

  await store.uninstall(id);
  assert.deepEqual(await store.installed(), []);

  // One from a file, by nobody known.
  const own = join(home, 'own.zip');
  await writeFile(own, 'one');
  const first = await store.install(own, {});
  const { digest: its } = first!;
  assert.match(its!, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(first, {
    about: 'publisher',
    name: 'Own',
    publisher: 'Someone',
    signed: false,
    digest: its,
    replaced: 'none',
  });
  // A yes is only about what its question named.
  assert.equal((await store.install(own, { unknown: true, replaced: 'sha256:9' }))?.about, 'publisher');
  const yes = { unknown: true, replaced: 'none', digest: its };
  // Also if its path is not a whole one: the command runs in another folder.
  for (const path of [own, relative('.', own)]) {
    const next = await store.install(path, yes);
    assert.deepEqual([next?.about, next?.digest], ['needs', its]);
  }
  // It is about that file, not about whatever is at that path later.
  await writeFile(own, 'another');
  for (const needs of [undefined, ['mount:data']]) await assert.rejects(store.install(own, { ...yes, needs }), Changed);
  assert.deepEqual(await store.installed(), []);
  await writeFile(own, 'one');
  assert.equal(await store.install(own, { ...yes, needs: ['mount:data'] }), null);
  assert.equal((await store.installed())[0].digest, its);
  await store.uninstall('org.example.own');

  // An older command can't be told which file it was, so there is nothing to tell it.
  process.env.OLD_COMMAND = '1';
  try {
    const older = new DesktopStore(cli, refusal());
    assert.equal((await older.install(own, {}))?.digest, undefined);
    assert.equal(await older.install(own, { unknown: true, replaced: 'none', needs: ['mount:data'] }), null);
  } finally {
    delete process.env.OLD_COMMAND;
  }
  await store.uninstall('org.example.own');
  await assert.rejects(store.install('--help', {}), /not a file/);
  await assert.rejects(store.install(join(home, 'none.zip'), {}), /no such file/);
});

test('the question about a publisher names the app whose data it gets', () => {
  const said = { name: 'Own', publisher: 'Someone', signature: 'unsigned' };
  const asked = { about: 'publisher', name: 'Own', publisher: 'Someone', signed: false };
  assert.deepEqual(questionIn(`UNKNOWN_PUBLISHER:${JSON.stringify(said)}`), asked);
  const none = questionIn(`UNKNOWN_PUBLISHER:${JSON.stringify({ ...said, replaces: null })}`);
  assert.deepEqual(none, { ...asked, replaced: 'none' });
  const replaces = { name: 'Own', version: '1.0.0', digest: 'sha256:1', workspace: 'work' };
  assert.deepEqual(questionIn(`UNKNOWN_PUBLISHER:${JSON.stringify({ ...said, replaces })}`), {
    ...asked,
    replaces: 'Own 1.0.0',
    replaced: 'sha256:1',
  });
});

test('a board changed by the other window is found', async () => {
  const one = new DesktopHost({ cli, home });
  const two = new DesktopHost({ cli, home });
  await one.change('tide', () => newBoard('Tide'));
  await two.list();
  const next = newBoard('Tide');
  addAction(next, 'Hello', 'echo hello');
  await one.change('tide', () => next);
  assert.deepEqual(await two.board('tide'), next);
  assert.equal(await two.board('none'), null);
  one.close();
  two.close();
});

/** The launcher, with windows that say which applet they are for and then do `script`. */
async function launch(
  args: string[],
  prefs: object,
  script: string,
  also: (child: ChildProcess, out: () => string) => void = () => undefined,
  /** As in an app: what it was made as, and the file that is its lock. */
  packaged?: { build: object; lock: number; file?: string }
): Promise<string[]> {
  const root = await mkdtemp(join(home, 'root-'));
  const source = fileURLToPath(new URL('..', import.meta.url));
  for (const file of [
    'bin/appliance-shell.mjs',
    'bin/parent.mjs',
    'bin/keeper-gone.mjs',
    'bin/lock.mjs',
    ...LOADS.map((name) => `src/${name}`),
  ]) {
    await cp(join(source, file), join(root, file));
  }
  await writeFile(join(root, 'src/desktop.ts'), '');
  await writeFile(
    join(root, 'bin/window.mjs'),
    `import { writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { canSwitch, switchDesktop, whenToEnd } from '../src/windows.ts';
import { takeLock } from './lock.mjs';
const lock = takeLock();
const applet = process.env.APPLIANCE_SHELL_APPLET;
const note = process.env.APPLIANCE_SHELL_NOTE;
const alone = () => new Worker(new URL('./keeper-gone.mjs', import.meta.url), { workerData: process.ppid });
const ask = (what) => {
  writeFileSync(process.env.APPLIANCE_SHELL_REQUESTS + '/' + process.pid, JSON.stringify(what));
  process.kill(Number(process.env.APPLIANCE_SHELL_KEEPER), 'SIGUSR2');
};
process.on('SIGTERM', () => { console.log('closed ' + applet); process.exit(0); });
const later = (run, ms) => setTimeout(run, ms);
if (!process.env.DEAF) whenToEnd(() => console.log('let go of ' + applet));
console.log('opened ' + (applet || 'both'));
${script}
setTimeout(() => process.exit(0), 1500);`
  );
  const own = join(root, 'home');
  await mkdir(join(own, '.appliance'), { recursive: true });
  await writeFile(join(own, '.appliance/shell-window.json'), JSON.stringify(prefs));
  if (packaged) {
    await writeFile(join(root, 'build.json'), JSON.stringify(packaged.build));
    const there = join(own, '.appliance/desktop.lock');
    await (packaged.file ? link(packaged.file, there) : writeFile(there, ''));
  }
  const child = spawn(process.execPath, [join(root, 'bin/appliance-shell.mjs'), ...args], {
    stdio: ['ignore', 'pipe', 'pipe', ...(packaged ? [packaged.lock] : [])],
    env: {
      ...process.env,
      HOME: own,
      USERPROFILE: own,
      ...(packaged ? { APPLIANCE_SHELL_LAUNCHER: String(process.pid), APPLIANCE_SHELL_LOCK: '3' } : {}),
    },
  });
  let out = '';
  let errors = '';
  child.stdout!.on('data', (data) => (out += data));
  child.stderr!.on('data', (data) => (errors += data));
  also(child, () => out);
  const code = await new Promise((resolve) => child.on('close', resolve));
  return [...out.trim().split('\n'), ...errorsIn(errors), `ended ${code}`];
}

const apart = { workspace: true, together: false };
const together = { workspace: true, together: true };

test('the launcher opens a window or two', async () => {
  const [both, one, two, named] = await Promise.all([
    launch([], together, ''),
    launch([], { workspace: false, together: false }, ''),
    launch([], apart, ''),
    launch(['workspace'], together, ''),
  ]);
  assert.deepEqual(both, ['opened both', 'ended 0']);
  assert.deepEqual(one, ['opened both', 'ended 0']);
  assert.deepEqual(two.sort(), ['ended 0', 'opened catalogue', 'opened workspace']);
  assert.deepEqual(named, ['opened workspace', 'ended 0']);
});

/** What is seen on Windows: the window that asks ends, badly, and nothing is done. */
const ASKED_IN_VAIN = [
  ['opened both', UNKNOWN_SIGNAL, 'ended 1'],
  // Opened again, and once more in vain.
  [UNKNOWN_SIGNAL, UNKNOWN_SIGNAL, 'ended 1', 'opened catalogue', 'opened catalogue', 'opened workspace'],
  [UNKNOWN_SIGNAL, UNKNOWN_SIGNAL, 'ended 1', 'opened catalogue', 'opened catalogue', 'opened workspace'],
];
test(
  'the launcher opens the other window for one that asks, and closes it',
  failsOn({ win32: { why: NO_SIGNAL, error: { actual: ASKED_IN_VAIN } } }, async () => {
    const [split, joined, twice] = await Promise.all([
      launch([], together, `if (!applet) ask({ do: 'open', applet: 'catalogue', self: 'workspace' });`),
      launch([], apart, `if (applet === 'catalogue') later(() => ask({ do: 'alone', self: null }), 700);`),
      launch(
        [],
        apart,
        `if (applet === 'catalogue') later(() => ask({ do: 'open', applet: 'workspace', self: applet }), 700);`
      ),
    ]);
    assert.deepEqual(
      [split, joined.sort(), twice.sort()],
      [
        ['opened both', 'opened catalogue', 'ended 0'],
        ['closed workspace', 'ended 0', 'let go of workspace', 'opened catalogue', 'opened workspace'],
        ['ended 0', 'opened catalogue', 'opened workspace'],
      ]
    );
  })
);

test('a window that crashes while another is open is opened again, once', async () => {
  const [once, always] = await Promise.all([
    launch(
      [],
      apart,
      `if (note) console.log(note); else if (applet === 'catalogue') later(() => process.exit(1), 300);`
    ),
    launch([], apart, `if (applet === 'catalogue') later(() => process.exit(1), 300);`),
  ]);
  const note = 'This window ended unexpectedly, so it was opened again.';
  assert.deepEqual(once.sort(), [note, 'ended 0', 'opened catalogue', 'opened catalogue', 'opened workspace']);
  assert.deepEqual(always.sort(), ['ended 1', 'opened catalogue', 'opened catalogue', 'opened workspace']);
});

const unix = { skip: process.platform === 'win32' && 'Windows has no such signals' };
test('a window that is asked for while it quits is not opened', unix, async () => {
  const slow = `process.removeAllListeners('SIGTERM');
process.on('SIGTERM', () => { ask({ do: 'open', applet: 'workspace', self: 'catalogue' }); later(() => process.exit(0), 600); });`;
  const lines = await launch(['catalogue'], apart, slow, (child, out) => {
    const timer = setInterval(() => {
      if (!out().includes('opened')) return;
      clearInterval(timer);
      setTimeout(() => child.kill('SIGTERM'), 200);
    }, 20);
  });
  assert.deepEqual(lines, ['opened catalogue', 'let go of catalogue', 'ended 0']);
});

test('every window is opened again for one that asks for it', unix, async () => {
  const script = `import { existsSync } from 'node:fs';
const once = process.env.HOME + '/' + applet;
if (existsSync(once)) process.exit(0);
later(() => writeFileSync(once, ''), 300);
if (applet === 'catalogue') later(() => ask({ do: 'reopen', self: applet, every: true }), 700);`;
  assert.deepEqual((await launch([], apart, script)).sort(), [
    'closed catalogue',
    'closed workspace',
    'ended 0',
    'let go of catalogue',
    'let go of workspace',
    'opened catalogue',
    'opened catalogue',
    'opened workspace',
    'opened workspace',
  ]);
});

test('a window that does not listen is closed too', unix, async () => {
  const script = `if (applet === 'catalogue') later(() => ask({ do: 'alone', self: null }), 700);
if (applet === 'workspace') setInterval(() => {}, 1000), (globalThis.setTimeout = () => {});`;
  process.env.DEAF = 'yes';
  try {
    assert.deepEqual((await launch([], apart, script)).sort(), [
      'closed workspace',
      'ended 0',
      'opened catalogue',
      'opened workspace',
    ]);
  } finally {
    delete process.env.DEAF;
  }
});

test('the windows close when what opened them is gone', unix, async () => {
  const began = Date.now();
  const stay = `alone(); setInterval(() => {}, 1000); globalThis.setTimeout = () => {};`;
  // It ends only when the windows have closed what they print to.
  const lines = await launch([], apart, stay, (child, out) => {
    const timer = setInterval(() => {
      if (out().split('opened').length < 3) return;
      clearInterval(timer);
      setTimeout(() => child.kill('SIGKILL'), 200);
    }, 20);
  });
  assert.deepEqual(lines.sort(), [
    'closed catalogue',
    'closed workspace',
    'ended null',
    'let go of catalogue',
    'let go of workspace',
    'opened catalogue',
    'opened workspace',
  ]);
  assert.ok(Date.now() - began < 5000);
});

test(
  'a window asks for the earlier desktop only in an app that has both, and closes nothing for it',
  unix,
  async () => {
    const file = join(home, 'a.lock');
    const lock = await open(file, 'w');
    let asked = 0;
    const count = () => asked++;
    // Node's test runner has it write a report.
    if (process.report) process.report.reportOnSignal = false;
    process.on('SIGUSR2', count);
    // What a window starts does not get the lock: it could outlive the window, and keep it.
    const script = `import { fstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const held = fstatSync(lock).ino;
const theirs = (file) => 'const fs = require("node:fs"); for (let n = 3; n < 40; n++) try {' +
  ' if (fs.fstatSync(n).ino === ' + held + ') console.log("has the lock") } catch {}';
process.stdout.write(execFileSync(process.execPath, ['-e', theirs()], { stdio: ['inherit', 'pipe', 'inherit'] }));
console.log('holds ' + held + ' ' + canSwitch() + ' ' + process.env.APPLIANCE_SHELL_LAUNCHER + ' ' + process.env.APPLIANCE_SHELL_LOCK);
later(() => console.log(switchDesktop() ? 'asked' : 'nobody to ask'), 200);`;
    try {
      const { ino } = await lock.stat();
      const made = (build: object, its?: string) =>
        launch([], together, script, undefined, { build, lock: lock.fd, file: its });
      assert.deepEqual(await made({ both: true }, file), [
        'opened both',
        `holds ${ino} true undefined undefined`,
        'asked',
        'ended 0',
      ]);
      assert.equal(asked, 1);
      assert.deepEqual(await made({ both: 'yes' }, file), [
        'opened both',
        `holds ${ino} false undefined undefined`,
        'nobody to ask',
        'ended 0',
      ]);
      assert.equal(asked, 1);
      // Given another file than the lock, nothing opens.
      const lines = await made({ both: true });
      assert.ok(lines.some((line) => line.includes('This is not the lock')));
      assert.ok(!lines.includes('opened both') && lines.includes('ended 1'));
    } finally {
      process.off('SIGUSR2', count);
      await lock.close();
    }
  }
);

/** What `args` prints, started by a program that ends at once. `variable` names that program. */
async function orphan(args: string[], variable: string): Promise<string> {
  const script = `const child = require('node:child_process').spawn(process.execPath, ${JSON.stringify(args)}, {
  detached: true, stdio: ['ignore', 1, 1], env: { ...process.env, ${variable}: String(process.pid) } });
child.on('spawn', () => process.exit(0));`;
  const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, HOME: home } });
  let out = '';
  child.stdout.on('data', (data) => (out += data));
  // Only when the last one that can print has ended.
  await new Promise((resolve) => child.stdout.on('close', resolve));
  return out;
}

test('nothing opens if what asked for it ended before', unix, async () => {
  const root = await mkdtemp(join(home, 'root-'));
  const source = fileURLToPath(new URL('..', import.meta.url));
  await cp(join(source, 'bin'), join(root, 'bin'), { recursive: true });
  for (const file of LOADS) await cp(join(source, 'src', file), join(root, 'src', file));
  await mkdir(join(root, '.aluminium/packages/aluminium-node'), { recursive: true });
  await writeFile(
    join(root, '.aluminium/packages/aluminium-node/index.js'),
    `export const run = () => { console.log('opened'); return new Promise((done) => setTimeout(done, 3000, 0)); };`
  );
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const keeper = join(root, 'bin/appliance-shell.mjs');
  assert.equal(await orphan([join(root, 'bin/window.mjs'), 'x.ts'], 'APPLIANCE_SHELL_KEEPER'), '');
  assert.equal(await orphan([keeper, 'catalogue'], 'APPLIANCE_SHELL_LAUNCHER'), '');
  // It is this that stops them.
  assert.equal(await orphan([keeper, 'catalogue'], 'NOTHING'), 'opened\n');
});

test('an installed app is opened at 127.0.0.1 alone, as the pages of projects are at ::1 and share no cookies with it', async () => {
  const at = (url: string) =>
    new DesktopStore([process.execPath, '-e', `console.log(${JSON.stringify(url)})`, '--'], refusal()).open('journal');
  assert.equal(await at('http://127.0.0.1:4555/'), 'http://127.0.0.1:4555/');
  for (const url of ['http://[::1]:4555/', 'http://localhost:4555/', 'http://shop.localhost:4555/'])
    await assert.rejects(at(url), Error, url);
});
