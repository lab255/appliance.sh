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
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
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
  const sources = [
    'launcher/choice.swift',
    'launcher/engine.swift',
    'launcher/start.swift',
    'launcher-check/main.swift',
  ].map(here);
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

/** A program that is signed on this computer, by nobody. */
const signed = (name, rights, identifier = 'appliance-vm') => {
  const program = join(folder, name);
  if (existsSync(program)) return program;
  cpSync(check, program);
  const its = join(folder, `${name}.plist`);
  writeFileSync(its, JSON.stringify(rights));
  execFileSync('plutil', ['-convert', 'xml1', its]);
  const args = ['--force', '--sign', '-', '--identifier', identifier, '--entitlements', its, program];
  execFileSync('codesign', args, { stdio: 'ignore' });
  return program;
};
const right = 'com.apple.security.virtualization';
const engine = () => signed('engine', { [right]: true });
const inBin = (name = '') => join(home, '.appliance/bin', name);
const place = () => inBin('appliance-vm');
/** With another signature than a released one, which only the launcher asks for. */
const put = (source = engine()) => run(['engine', home, source, 'identifier "appliance-vm"']);
const isPut = (source) => {
  const { status, stderr } = put(source);
  assert.equal(status, 0, stderr);
  assert.deepEqual(readFileSync(place()), readFileSync(engine()));
  assert.deepEqual(readdirSync(inBin()), ['appliance-vm'], 'nothing else is left');
  assert.ok(lstatSync(place()).isFile());
};

test('the engine is put where the command looks for it, once', onMac, () => {
  const source = engine();
  execFileSync('xattr', ['-w', 'com.apple.quarantine', '0081;00000000;Test;', source]);
  isPut();
  assert.equal(statSync(inBin()).mode & 0o777, 0o700);
  assert.equal(statSync(place()).mode & 0o777, 0o755);
  // macOS may add one that says which program made it.
  assert.doesNotMatch(execFileSync('xattr', [place()], { encoding: 'utf8' }), /quarantine/);
  execFileSync('codesign', ['--verify', '--strict', '-R=identifier "appliance-vm"', place()]);
  assert.equal(execFileSync(place(), ['home'], { encoding: 'utf8' }).trim(), userInfo().homedir, 'it runs');

  const { ino, mtimeMs } = statSync(place());
  isPut();
  const now = statSync(place());
  assert.deepEqual([now.ino, now.mtimeMs], [ino, mtimeMs], 'the same one is not written again');
});

test('another engine is replaced, and who has it open keeps it', onMac, () => {
  mkdirSync(inBin());
  // As long as the new one, and different only at its end.
  const old = readFileSync(engine());
  old[old.length - 1] ^= 1;
  writeFileSync(place(), old, { mode: 0o755 });
  const open = openSync(place(), 'r');
  isPut();
  assert.deepEqual(readFileSync(open), old);
  closeSync(open);

  // The same bytes, but nobody can run it, or others can change it.
  for (const mode of [0o644, 0o775, 0o757]) {
    chmodSync(place(), mode);
    isPut();
    assert.equal(statSync(place()).mode & 0o777, 0o755);
  }
});

test('the engine is never written through what is in its place', onMac, () => {
  mkdirSync(inBin());
  const other = join(home, 'other');
  // Also if that is the very same.
  for (const content of ['mine', readFileSync(engine())]) {
    writeFileSync(other, content, { mode: 0o755 });
    rmSync(place(), { force: true });
    symlinkSync(other, place());
    isPut();
    assert.deepEqual(readFileSync(other), Buffer.from(content));
  }
  rmSync(place());
  execFileSync('mkfifo', [place()]);
  isPut();

  rmSync(place());
  mkdirSync(join(place(), 'full'), { recursive: true });
  assert.equal(put().status, 1, 'a folder');
  assert.deepEqual(readdirSync(inBin()), ['appliance-vm']);
  assert.deepEqual(readdirSync(place()), ['full']);
});

test('no engine is put in a folder that is a link, or that others can change', onMac, () => {
  const other = join(home, 'other');
  mkdirSync(other);
  symlinkSync(other, inBin());
  assert.equal(put().status, 1);
  assert.deepEqual(readdirSync(other), []);
  rmSync(inBin());
  writeFileSync(inBin(), 'mine');
  assert.equal(put().status, 1, 'no folder at all');
  assert.equal(readFileSync(inBin(), 'utf8'), 'mine');
  rmSync(inBin());

  mkdirSync(inBin());
  for (const [which, path] of [
    ['bin', inBin()],
    ['.appliance', join(home, '.appliance')],
  ])
    for (const mode of [0o770, 0o702]) {
      chmodSync(path, mode);
      const { status, stderr } = put();
      assert.equal(status, 1, which);
      assert.match(stderr, /Other people can change/);
      assert.equal(statSync(path).mode & 0o777, mode, 'it is left as it is');
      assert.deepEqual(readdirSync(inBin()), []);
      chmodSync(path, 0o700);
    }
  isPut();
});

test('only an engine that is signed as it has to be is put there', onMac, () => {
  mkdirSync(inBin());
  writeFileSync(place(), 'the one before', { mode: 0o755 });
  const changed = join(folder, 'changed');
  const bytes = readFileSync(engine());
  // In its code, which the signature is about.
  bytes[20_000] ^= 1;
  writeFileSync(changed, bytes, { mode: 0o755 });
  const link = join(folder, 'link');
  if (!existsSync(link)) symlinkSync(engine(), link);
  const plain = join(folder, 'plain');
  writeFileSync(plain, 'no program');
  for (const [what, args] of Object.entries({
    'the launcher’s own words, which this one is not signed by': [engine()],
    'changed later': [changed, 'identifier "appliance-vm"'],
    'without a signature': [plain, 'identifier "appliance-vm"'],
    'another program': [signed('other', { [right]: true }, 'other'), 'identifier "appliance-vm"'],
    'without the right': [signed('none', {}), 'identifier "appliance-vm"'],
    'with the right turned off': [signed('off', { [right]: false }), 'identifier "appliance-vm"'],
    'with a text for the right': [signed('text', { [right]: 'true' }), 'identifier "appliance-vm"'],
    'with one more': [
      signed('more', { [right]: true, 'com.apple.security.cs.allow-jit': true }),
      'identifier "appliance-vm"',
    ],
    'a link': [link, 'identifier "appliance-vm"'],
    'nothing there': [join(folder, 'nowhere'), 'identifier "appliance-vm"'],
  })) {
    assert.equal(run(['engine', home, ...args]).status, 1, what);
    assert.deepEqual(readdirSync(inBin()), ['appliance-vm'], what);
    assert.equal(readFileSync(place(), 'utf8'), 'the one before', what);
  }
  isPut();
});

test('on a full disk the engine that was there stays', onMac, () => {
  const image = join(home, 'small.dmg');
  const disk = join(home, 'disk');
  mkdirSync(disk);
  const hdiutil = (...args) => execFileSync('hdiutil', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  hdiutil('create', '-size', '4m', '-fs', 'HFS+', '-volname', 'small', image);
  hdiutil('attach', image, '-nobrowse', '-owners', 'on', '-mountpoint', disk);
  try {
    rmSync(join(home, '.appliance'), { recursive: true });
    mkdirSync(join(disk, 'its/bin'), { recursive: true });
    symlinkSync(join(disk, 'its'), join(home, '.appliance'));
    writeFileSync(place(), 'the one before', { mode: 0o755 });
    // Until less is free than the engine needs.
    writeFileSync(join(disk, 'rest'), Buffer.alloc(statfsSync(disk).bavail * statfsSync(disk).bsize - 40_960));
    const { status, stderr } = put();
    assert.equal(status, 1);
    assert.match(stderr, /No space left/);
    assert.deepEqual(readdirSync(inBin()), ['appliance-vm']);
    assert.equal(readFileSync(place(), 'utf8'), 'the one before');
    rmSync(join(disk, 'rest'));
    isPut();
  } finally {
    hdiutil('detach', '-force', disk);
  }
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

test('an earlier desktop is found that macOS has in no list of apps', onMac, async (t) => {
  const found = () => says('earlier').split(' ').map(Number);
  // It waits, and never tells macOS that it is an app.
  const open = async (called, identifier) => {
    const program = join(home, called);
    cpSync(check, program);
    execFileSync('codesign', ['--force', '--sign', '-', '--identifier', identifier, program], { stdio: 'ignore' });
    const waits = spawn(program, ['lock', home], { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => waits.kill());
    await once(waits.stdout, 'data');
    return { waits, program };
  };
  const end = async ({ waits }) => {
    waits.stdin.end();
    await once(waits, 'exit');
  };
  // It has the name of the launcher, and is not it.
  const launcher = await open('appliance-desktop', 'sh.appliance.app');
  assert.ok(!found().includes(launcher.waits.pid));
  await end(launcher);

  const earlier = await open('any name', 'sh.appliance.desktop');
  assert.ok(found().includes(earlier.waits.pid));
  rmSync(earlier.program);
  assert.ok(found().includes(earlier.waits.pid), 'also when an update took its files away');
  await end(earlier);
  assert.ok(!found().includes(earlier.waits.pid), 'and not when it has ended');
});

test('where it can’t be read what is open, that is not taken for nothing', onMac, () => {
  const profile = '(version 1)(allow default)(deny sysctl-read (sysctl-name-prefix "kern.proc"))';
  const look = (...args) => spawnSync('sandbox-exec', ['-p', profile, check, ...args], { encoding: 'utf8' });
  const { status, stdout, stderr } = look('earlier');
  assert.equal(status, 1, stderr);
  assert.equal(stdout, '');
  assert.match(stderr, /^processes: /);
  // The launcher starts nothing then, and looks again.
  assert.equal(look('none-open').stdout, 'goes on looking\n');
});

test('none is open only if both lists say so', onMac, async (t) => {
  // A person can have one open on the computer that runs this.
  if (says('earlier')) return t.skip('an earlier desktop is open here');
  assert.equal(says('none-open'), 'none');
  assert.equal(says('none-open', String(process.pid)), 'goes on looking', 'one that only AppKit has');
  const program = join(home, 'waits');
  cpSync(check, program);
  const sign = ['--force', '--sign', '-', '--identifier', 'sh.appliance.desktop', program];
  execFileSync('codesign', sign, { stdio: 'ignore' });
  const waits = spawn(program, ['lock', home], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => waits.kill());
  await once(waits.stdout, 'data');
  assert.equal(says('none-open'), 'goes on looking', 'one that only the system has');
  // Once it ends, that is seen while it looks.
  const ends = spawn(check, ['none-open'], { stdio: ['ignore', 'pipe', 'inherit'] });
  setTimeout(() => waits.stdin.end(), 300);
  const [said] = await once(ends.stdout, 'data');
  assert.equal(String(said), 'none\n');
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
  'what is of someone else is refused',
  { skip: !isHosted(process.env) && 'only an administrator can make one' },
  () => {
    assert.equal(says('lock', home), 'held');
    const file = join(home, '.appliance/desktop.lock');
    execFileSync('sudo', ['-n', 'chown', 'root', file]);
    execFileSync('sudo', ['-n', 'chmod', '666', file]);
    const { status, stderr } = run(['lock', home]);
    assert.equal(status, 1);
    assert.match(stderr, /desktop\.lock/);

    mkdirSync(inBin());
    execFileSync('sudo', ['-n', 'chown', 'root', inBin()]);
    assert.match(put().stderr, /Other people can change/, 'nor is an engine put in a folder of theirs');
    execFileSync('sudo', ['-n', 'chown', String(userInfo().uid), inBin()]);
    isPut();
    execFileSync('sudo', ['-n', 'chown', 'root', place()]);
    isPut();
    assert.equal(statSync(place()).uid, userInfo().uid, 'one of theirs is replaced');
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
