// Checks the parts of the launcher that decide and start, without an app:
//
//   node --test app/launcher.test.mjs
//
// It shows nothing on the screen, and keeps to a home of its own. What a person
// sees is in both.test.mjs.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isHosted, signal } from './ci.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const onMac = { skip: process.platform !== 'darwin' && 'only a Mac has it' };
let folder;
let check;
let home;
let count = 0;
before(() => {
  if (onMac.skip) return;
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-launcher-')));
  check = join(folder, 'check');
  const sources = ['launcher/choice.swift', 'launcher/start.swift', 'launcher-check/main.swift'].map(here);
  execFileSync('swiftc', ['-module-cache-path', join(folder, 'cache'), ...sources, '-o', check]);
});
after(() => folder && rmSync(folder, { recursive: true, force: true }));
beforeEach(() => {
  if (onMac.skip) return;
  home = join(folder, `home${++count}`);
  mkdirSync(join(home, '.appliance'), { recursive: true });
});

const run = (args, env = {}) =>
  spawnSync(check, args, { encoding: 'utf8', timeout: 20_000, env: { HOME: home, PATH: '/usr/bin:/bin', ...env } });
const says = (...args) => {
  const { status, stdout, stderr } = run(args);
  assert.equal(status, 0, stderr);
  return stdout.trim();
};
const file = () => join(home, '.appliance/desktop-choice.json');
const classic = '{"version":1,"desktop":"classic"}';

test('the choice file says which of the two, and nothing else', onMac, () => {
  assert.equal(says('read', home), 'new', 'without one');
  // The earlier desktop has the same cases in its own tests.
  const { cases } = JSON.parse(readFileSync(here('../../desktop/testdata/desktop-choice.json'), 'utf8'));
  assert.ok(cases.some(({ means }) => means === 'classic') && cases.some(({ means }) => means === null));
  for (const [text, means] of [
    ...cases.map(({ text, means }) => [text, means]),
    [classic.padEnd(4096), 'classic'],
    [classic.padEnd(4097), null],
    [`${classic}\0`, null],
    [`${classic}\u00a0`, null],
    [Buffer.from(classic, 'utf16le'), null],
    [Buffer.concat([Buffer.from(classic), Buffer.from([0xff])]), null],
  ]) {
    const written = Buffer.from(text);
    writeFileSync(file(), written);
    assert.equal(says('read', home), means ?? 'new', JSON.stringify(String(text).trim().slice(0, 90)));
    assert.deepEqual(readFileSync(file()), written, 'it is left as it is');
  }
});

test('a choice that is no regular file of this person is none', onMac, () => {
  const other = join(home, 'other.json');
  writeFileSync(other, classic);
  symlinkSync(other, file());
  assert.equal(says('read', home), 'new', 'a link');
  rmSync(file());
  mkdirSync(file());
  assert.equal(says('read', home), 'new', 'a folder');
  rmSync(file(), { recursive: true });
  execFileSync('mkfifo', [file()]);
  assert.equal(says('read', home), 'new', 'a pipe, which nobody writes to');
  rmSync(file());
  writeFileSync(file(), classic);
  chmodSync(file(), 0);
  assert.equal(says('read', home), 'new', 'one that can’t be read');
  chmodSync(file(), 0o600);
  assert.equal(says('read', home), 'classic');
});

test('what is chosen is written in a new file, never through one that is there', onMac, () => {
  const other = join(home, 'other.json');
  writeFileSync(other, 'mine');
  symlinkSync(other, file());
  says('write', home, 'classic');
  assert.equal(readFileSync(other, 'utf8'), 'mine');
  assert.ok(statSync(file()).isFile());
  assert.equal(realpathSync(file()), file(), 'it is no link any more');
  assert.equal(statSync(file()).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file(), 'utf8')), { version: 1, desktop: 'classic' });
  assert.equal(says('read', home), 'classic');
  says('write', home, 'new');
  assert.equal(says('read', home), 'new');
  assert.deepEqual(readdirSync(join(home, '.appliance')), ['desktop-choice.json'], 'nothing else is left');

  // Where it can't be, nothing stays behind either.
  rmSync(file());
  mkdirSync(join(file(), 'full'), { recursive: true });
  assert.equal(run(['write', home, 'classic']).status, 1);
  assert.deepEqual(readdirSync(join(home, '.appliance')), ['desktop-choice.json']);
});

test('the folder can be a link, and has to be this person’s alone', onMac, () => {
  const other = join(home, 'elsewhere');
  renameSync(join(home, '.appliance'), other);
  symlinkSync(other, join(home, '.appliance'));
  says('write', home, 'classic');
  assert.equal(says('read', home), 'classic');
  assert.equal(says('lock', home), 'held');
  assert.deepEqual(readdirSync(other).sort(), ['desktop-choice.json', 'desktop.lock']);

  for (const mode of [0o770, 0o702]) {
    chmodSync(other, mode);
    for (const args of [
      ['read', home],
      ['write', home, 'new'],
      ['lock', home],
    ]) {
      const { status, stdout } = run(args);
      assert.deepEqual([status, stdout], [1, ''], `${args[0]} ${mode.toString(8)}`);
    }
  }
  chmodSync(other, 0o755);
  assert.equal(says('read', home), 'classic');
  // Someone else's, and one that is no folder.
  for (const no of ['/usr', '/etc/hosts', join(home, 'nowhere')]) {
    rmSync(join(home, '.appliance'));
    symlinkSync(no, join(home, '.appliance'));
    assert.equal(run(['read', home]).status, 1, no);
  }

  // One that is not there yet is made, for this person only.
  rmSync(join(home, '.appliance'));
  says('write', home, 'classic');
  assert.equal(statSync(join(home, '.appliance')).mode & 0o777, 0o700);
});

test('on a macOS that is too old for the new desktop the earlier one opens', onMac, () => {
  for (const [choice, runs, opens] of [
    ['new', 'yes', 'new'],
    ['classic', 'yes', 'classic'],
    ['new', 'no', 'classic'],
    ['classic', 'no', 'classic'],
  ])
    assert.equal(says('opens', choice, runs), opens);
});

test('only one has the lock, until it and all it gave it to have ended', onMac, async () => {
  const holder = spawn(check, ['lock', home], { stdio: ['pipe', 'pipe', 'inherit'] });
  assert.match(String((await once(holder.stdout, 'data'))[0]), /held/);
  const { ino } = statSync(join(home, '.appliance/desktop.lock'));
  assert.equal(says('lock', home), 'busy');
  // However it ends.
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  assert.equal(says('lock', home), 'held');

  // Handed to another, it holds without the one that took it.
  const left = join(home, 'left');
  says('start', home, 'leave', '/bin/sh', '-c', `echo $$ > ${left}; exec sleep 30 > /dev/null 2>&1`);
  assert.equal(says('lock', home), 'busy');
  while (!existsSync(left) || !readFileSync(left, 'utf8').endsWith('\n')) await new Promise((r) => setTimeout(r, 50));
  signal(Number(readFileSync(left, 'utf8')), 'SIGKILL');
  let now;
  for (const end = Date.now() + 5000; Date.now() < end && now !== 'held'; ) now = says('lock', home);
  assert.equal(now, 'held');
  assert.equal(statSync(join(home, '.appliance/desktop.lock')).ino, ino, 'it is still the same file');

  symlinkSync(join(home, 'other'), join(home, '.appliance/next'));
  renameSync(join(home, '.appliance/next'), join(home, '.appliance/desktop.lock'));
  assert.equal(run(['lock', home]).status, 1, 'a link in its place is refused');
  assert.ok(!existsSync(join(home, 'other')));
});

test('what it starts gets a short list of variables, and only the lock', onMac, () => {
  const { stdout } = run(['start', home, 'itself', '/usr/bin/env'], {
    NODE_OPTIONS: '--import=/tmp/evil.mjs',
    NODE_PATH: '/tmp',
    NODE_EXTRA_CA_CERTS: '/tmp/evil.pem',
    DYLD_INSERT_LIBRARIES: '',
    DYLD_LIBRARY_PATH: '/tmp',
    BUN_BE_BUN: '1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    APPLIANCE_CLI: '["/tmp/evil"]',
    APPLIANCE_SHELL_ROOT: '/tmp',
    PATH: '/tmp:/usr/bin',
    HOME: '/tmp',
    LANG: 'en_GB.UTF-8',
    LC_ALL: 'en_GB.UTF-8',
    USER: 'someone',
  });
  const names = Object.fromEntries(
    stdout
      .trim()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  const { PATH: path, __CF_USER_TEXT_ENCODING: _, ...rest } = names;
  assert.deepEqual(rest, { HOME: home, LANG: 'en_GB.UTF-8', LC_ALL: 'en_GB.UTF-8', USER: 'someone' });
  assert.ok(path.startsWith('/usr/bin:/bin:/usr/sbin:/sbin') && !path.includes('/tmp'));

  // What is open in the launcher itself stays there: `lsof` sees all that the shell it is in has.
  const open = run(['start', home, 'itself', '/bin/sh', '-c', '/usr/sbin/lsof -a -p $$ -d 0-99 -Ffn; true']).stdout;
  assert.deepEqual(open.match(/^f\d+$/gm), ['f0', 'f1', 'f2', 'f3'], open);
  assert.ok(open.includes(`f3\nn${join(home, '.appliance/desktop.lock')}`), open);
});

test('it goes on asking how a program ended until that is known', onMac, () => {
  const ended = (code) => says('ends', '/bin/sh', '-c', `/bin/sleep 0.3; exit ${code}`).split('\n');
  // The number that it ended with is in the second byte. The last is for one that was asked for already.
  assert.deepEqual(ended(0), ['not yet', '0', '256']);
  assert.deepEqual(ended(83), ['not yet', String(83 * 256), '256']);
});

test('the home folder is the one that the computer knows', onMac, () => {
  assert.equal(says('home'), userInfo().homedir);
});

test('the earlier desktop answers for its own permissions', onMac, () => {
  assert.equal(says('start', home, 'itself', check, 'responsible'), 'itself');
  assert.equal(says('start', home, 'not', check, 'responsible'), 'another', 'as it would be otherwise');
});

test(
  'a lock file of someone else is refused',
  { skip: !isHosted(process.env) && 'only an administrator can make one' },
  () => {
    assert.equal(says('lock', home), 'held');
    const file = join(home, '.appliance/desktop.lock');
    execFileSync('sudo', ['-n', 'chown', 'root', file]);
    execFileSync('sudo', ['-n', 'chmod', '666', file]);
    const { status, stderr } = run(['lock', home]);
    assert.equal(status, 1);
    assert.match(stderr, /desktop\.lock/);
  }
);

test('these tests send signals to one program only, and open the app only on GitHub’s own computers', () => {
  // The last does nothing if it is sent after all.
  for (const nobody of [0, 1, -1, -process.pid, NaN, 1.5, undefined, '', '0'])
    assert.throws(() => signal(nobody, 0), /there is no program/, String(nobody));
  signal(process.pid, 0);
  const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  assert.ok(isHosted(hosted));
  for (const other of [{}, { GITHUB_ACTIONS: 'true' }, { ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' }])
    assert.ok(!isHosted(other));
  assert.ok(!isHosted({ RUNNER_ENVIRONMENT: 'github-hosted' }));
});
