// Checks the package with both desktops, which scripts/package.mjs makes from
// app/appliance.json:
//
//   node --test app/both.test.mjs
//
// With a folder in SCREENS it also opens it and presses its buttons as a person
// does. That is only for CI's own computers: the launcher takes no other home
// folder than the person's. It needs no secrets. For the earlier desktop it needs
// the stand-in of app/stand-in.mjs.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRights } from '../scripts/rights.mjs';
import { digest, readSource } from '../src/self-files.ts';
import { isHosted, signal } from './ci.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const build = JSON.parse(readFileSync(here('appliance.json'), 'utf8'));
const { version } = JSON.parse(readFileSync(here('../package.json'), 'utf8'));
const app = here(`../.package/${build.name}.app`);
const inside = (path) => join(app, 'Contents', path);
const earlier = inside('Helpers/Appliance.app');
const launcherFile = inside('MacOS/appliance-desktop');
const CLASSIC = 'sh.appliance.desktop';
const { SCREENS: screens } = process.env;
if (screens && !isHosted(process.env))
  throw new Error('This would use your own ~/.appliance, and end programs. It is for CI.');

const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const info = (of) => JSON.parse(run('plutil', '-convert', 'json', '-o', '-', join(of, 'Contents/Info.plist')));
const verify = () => [earlier, app].forEach((each) => run('codesign', '--verify', '--deep', '--strict', each));
/** Everything there is in the app, and what it holds. */
const all = () =>
  Object.fromEntries(
    readdirSync(app, { recursive: true }).map((path) => {
      const file = join(app, path);
      const is = lstatSync(file);
      const what = is.isSymbolicLink()
        ? readlinkSync(file)
        : is.isFile()
          ? createHash('sha256').update(readFileSync(file)).digest('hex')
          : 'folder';
      return [path, `${is.mode} ${is.mtimeMs} ${what}`];
    })
  );

/**
 * An edited copy that a checkout left, made from this app's own source, and the choice to use it. It says that it runs
 * before it loads anything else, as one that then fails is followed by the original. Returns what takes it away. What
 * is there already stays, and is an error.
 */
const leaveCopy = (to, ran) => {
  const own = join(to, '.appliance');
  const copy = join(own, 'shell-desktop');
  const settings = join(own, 'shell-window.json');
  const source = readSource(inside('Resources/shell/src'));
  const made = [];
  const clear = () => made.forEach((each) => rmSync(each, { recursive: true, force: true }));
  try {
    mkdirSync(own, { recursive: true });
    mkdirSync(copy);
    made.push(copy);
    mkdirSync(join(copy, 'src'));
    for (const [name, text] of source) writeFileSync(join(copy, 'src', name), text);
    writeFileSync(join(copy, 'src/its-desktop.ts'), source.get('desktop.ts'));
    writeFileSync(
      join(copy, 'src/desktop.ts'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ran)}, '');\nawait import('./its-desktop.ts');\n`
    );
    writeFileSync(join(copy, 'base'), digest(source));
    writeFileSync(settings, '{"workspace":true,"together":true,"changes":true}', { flag: 'wx' });
    made.push(settings);
  } catch (error) {
    clear();
    throw error;
  }
  return clear;
};

let home;
let first;
before(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-both-')));
  first = all();
});
after(() => rmSync(home, { recursive: true, force: true }));

test('it is one app with the earlier desktop in it, whole', () => {
  const its = info(app);
  assert.equal(its.CFBundleName, 'Appliance');
  assert.equal(its.CFBundleIdentifier, 'sh.appliance.app');
  assert.equal(its.CFBundleShortVersionString, version);
  // The updater of the app before starts the program it was itself.
  assert.equal(its.CFBundleExecutable, 'appliance-desktop');
  // It opens on a macOS that only the earlier desktop runs on.
  assert.equal(its.LSMinimumSystemVersion, '11.0');
  assert.match(run('vtool', '-show-build', launcherFile), /minos 11\.0/);
  assert.equal(info(earlier).CFBundleIdentifier, CLASSIC);
  assert.equal(info(earlier).ApplianceInside, true);
  const { changeable, both } = JSON.parse(readFileSync(inside('Resources/shell/build.json'), 'utf8'));
  assert.deepEqual([changeable, both], [false, true]);
});

test('an agent can change a copy of its source, and it runs none of that', () => {
  const own = join(home, 'comments');
  const ran = join(own, 'ran');
  leaveCopy(own, ran);
  const script = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [, shell, home, standIn] = process.argv;
const at = (file) => import(shell + '/src/' + file);
const [{ readBuild }, { DesktopHost }, { mayChange }, { readPrefs }, { newBoard }, { edited }] = await Promise.all(
  ['build.ts', 'desktop-host.ts', 'applets.ts', 'windows.ts', 'model.ts', 'self-files.ts'].map(at));
const build = readBuild();
const host = new DesktopHost({ ...build, home, cli: [process.execPath, standIn] });
const name = 'appliance-desktop';
await host.change(name, () => newBoard('Appliance Desktop'));
await new Promise((done) => host.start(name, { write() {}, status: (s) => s.is === 'done' && done() }));
await host.self.prepare(name);
const folder = home + '/.appliance/vm/appliance/workspace/appliances/' + name;
const same = readFileSync(folder + '/src/ui.ts', 'utf8') === readFileSync(shell + '/src/ui.ts', 'utf8');
appendFileSync(folder + '/src/ui.ts', '// changed\\n');
const edits = (await host.self.changes(name)).map((edit) => edit.file);
host.close();
console.log(JSON.stringify({
  same, edits, types: existsSync(folder + '/aluminium/index.d.ts'),
  uses: !!host.self.use, code: host.plugins.code, asks: host.asksChanges,
  valid: !!edited(shell + '/src', home)?.folder, runs: mayChange(build.changeable, readPrefs(home)),
}));
process.exit();`;
  const { stdout, stderr } = spawnSync(
    inside('MacOS/Appliance'),
    ['--input-type=module', '-e', script, inside('Resources/shell'), own, here('../test/appliance-stand-in.mjs')],
    { encoding: 'utf8', timeout: 60_000, env: { HOME: own, PATH: '/usr/bin:/bin' } }
  );
  assert.ok(stdout, stderr);
  assert.deepEqual(JSON.parse(stdout), {
    ...{ same: true, edits: ['ui.ts'], types: true },
    ...{ uses: false, code: false, asks: false, valid: true, runs: false },
  });
  assert.ok(!existsSync(ran));
  // It would have said so: it does when it is run, also if it then fails. Here nothing gives it the interface.
  const copy = join(own, '.appliance/shell-desktop/src/desktop.ts');
  const alone = spawnSync(inside('MacOS/Appliance'), [copy], { encoding: 'utf8', timeout: 60_000, env: { HOME: own } });
  assert.notEqual(alone.status, 0);
  assert.ok(existsSync(ran), alone.stderr);
});

test('neither of the two takes links or files', () => {
  for (const each of [app, earlier])
    assert.deepEqual(
      Object.keys(info(each)).filter((key) => /URLTypes|DocumentTypes|ExportedType|ImportedType|NSServices/.test(key)),
      []
    );
});

test('each program is in it once, signed, with only the rights it needs', () => {
  verify();
  const signedHere = /^Signature=adhoc$/m.test(spawnSync('codesign', ['-dv', app], { encoding: 'utf8' }).stderr);
  const node = 'MacOS/Appliance';
  const native =
    'Resources/shell/.aluminium/packages/aluminium-node/node_modules/@aluminium/node-darwin-arm64/aluminium.node';
  // No program has a right to the Keychain, or a group in it. Node lets no
  // variable add a library, and loads only what the same people signed.
  checkRights(inside(''), {
    'MacOS/appliance-desktop': [],
    [node]: [
      'com.apple.security.cs.allow-jit',
      ...(signedHere ? ['com.apple.security.cs.disable-library-validation'] : []),
    ],
    [native]: [],
    'Helpers/Appliance.app/Contents/MacOS/appliance': ['com.apple.security.cs.allow-jit'],
    'Helpers/Appliance.app/Contents/MacOS/appliance-credhelper': [],
    'Helpers/Appliance.app/Contents/MacOS/appliance-desktop': [],
    'Helpers/Appliance.app/Contents/Resources/vm-bin/appliance-vm': ['com.apple.security.virtualization'],
  });
  for (const [file, identifier] of [
    [launcherFile, 'sh.appliance.app'],
    [inside(node), 'sh.appliance.app.node'],
    [inside(native), 'sh.appliance.app.aluminium'],
    [earlier, CLASSIC],
  ])
    assert.match(
      spawnSync('codesign', ['-dv', file], { encoding: 'utf8' }).stderr,
      new RegExp(`^Identifier=${identifier}$`, 'm')
    );
});

test('the earlier desktop that goes in is not changed by making the app', () => {
  const refuses = (name, given) => {
    const file = join(home, 'overlap.json');
    writeFileSync(file, JSON.stringify({ ...build, name, identifier: 'sh.appliance.overlap' }));
    const args = [here('../scripts/package.mjs'), '--build', file, '--inside', given, '--or-older'];
    const { status, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(status, 1, given);
    assert.match(stderr, /is where this app is made/, given);
  };
  // Where the new one goes, or in there. Not in the place of the app that is checked here.
  const name = `Overlap ${randomUUID().replaceAll('-', '')}`;
  const folder = here(`../.package/${name}.app`);
  assert.ok(!existsSync(folder));
  refuses(name, here('..'));
  assert.ok(!existsSync(folder), 'what has the place in it is refused before anything is there');
  // From here on it is this test's own: this fails if it is there.
  mkdirSync(folder);
  try {
    const link = join(home, 'overlap');
    symlinkSync(folder, link);
    const nested = join(folder, 'Contents/Helpers/Appliance.app');
    const { ino } = statSync(folder);
    // The same one on most disks, but not on all.
    const capitals = here(`../.package/${name.toUpperCase()}.app`);
    const isSame = existsSync(capitals) && statSync(capitals).ino === ino;
    for (const [there, given] of [
      [nested, [nested, join(link, 'Contents/Helpers/Appliance.app')]],
      [folder, [folder, link, ...(isSame ? [capitals] : [])]],
    ]) {
      rmSync(join(folder, 'Contents'), { recursive: true, force: true });
      mkdirSync(there, { recursive: true });
      run('cp', '-Rc', join(earlier, 'Contents'), there);
      for (const each of given) {
        refuses(name, each);
        run('codesign', '--verify', '--deep', '--strict', there);
      }
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('only an earlier desktop that was made for it goes in', () => {
  const make = (...args) =>
    spawnSync(process.execPath, [here('../scripts/package.mjs'), '--build', here('appliance.json'), ...args], {
      encoding: 'utf8',
    });
  const copy = join(home, 'changed/Appliance.app');
  const refused = (what, change, ...how) => {
    rmSync(copy, { recursive: true, force: true });
    mkdirSync(join(home, 'changed'), { recursive: true });
    run('cp', '-Rc', earlier, copy);
    change();
    const { status, stderr } = make('--inside', copy, ...(how.length ? how : ['--or-older']));
    assert.equal(status, 1);
    assert.match(stderr, what);
  };
  const changed = (what, ...plist) => refused(what, () => run('plutil', ...plist, join(copy, 'Contents/Info.plist')));
  changed(/not made to be in another app/, '-remove', 'ApplianceInside');
  changed(/is not the earlier desktop/, '-replace', 'CFBundleIdentifier', '-string', 'sh.appliance.other');
  changed(/takes links or files/, '-insert', 'CFBundleURLTypes', '-json', '[{"CFBundleURLSchemes":["appliance"]}]');
  // Signed again with a right that the released one does not have.
  refused(/appliance-desktop has the rights “com\.apple\.security\.cs\.allow-jit”, not “”/, () => {
    const rights = join(home, 'rights.plist');
    writeFileSync(rights, '{"com.apple.security.cs.allow-jit":true}');
    run('plutil', '-convert', 'xml1', rights);
    const how = ['--force', '--options', 'runtime', '--sign', '-', '--identifier', CLASSIC, '--entitlements', rights];
    run('codesign', ...how, copy);
  });
  for (const [why, ...args] of [
    [/the earlier desktop goes in this one/],
    [/--or-older is for tests/, '--inside', earlier, '--or-older', '--identity', 'none'],
    [/--or-older is for tests/, '--inside', earlier, '--or-older', '--dmg'],
    [/--app is not for both/, '--inside', earlier, '--app', earlier],
    [/--release needs --identity/, '--inside', earlier, '--release', home],
    [/--release needs APPLE_ID/, '--inside', earlier, '--identity', 'nobody', '--release', home],
    [/only the app with both desktops is released/, '--build', here('preview.json'), '--release', home],
  ]) {
    const { status, stderr } = make(...args);
    assert.equal(status, 1);
    assert.match(stderr, why);
  }
  // Nothing is signed or sent: it ends before that.
  const apple = { ...process.env, APPLE_ID: 'nobody', APPLE_PASSWORD: 'none', APPLE_TEAM_ID: 'CPSYSMAZTA' };
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(join(home, 'changed'), { recursive: true });
  run('cp', '-Rc', earlier, copy);
  const link = join(home, 'link');
  symlinkSync(copy, link);
  const taken = /is where this app or what goes into it is/;
  const full = join(home, 'full');
  mkdirSync(full);
  writeFileSync(join(full, 'Appliance_aarch64.dmg'), 'from before');
  for (const [why, folder] of [
    [taken, join(copy, 'Contents/Resources/download')],
    [taken, join(link, 'Contents/Resources/download')],
    [taken, here('../.package/unpacked')],
    [taken, join(app, 'Contents/download')],
    [/is not a new or an empty folder/, full],
    [/is not a new or an empty folder/, `${home}/missing/../full`],
    [taken, link],
    [/is not a new or an empty folder/, here('appliance.json')],
  ]) {
    const args = ['--build', here('appliance.json'), '--inside', copy, '--identity', 'nobody', '--release', folder];
    const { status, stderr } = spawnSync(process.execPath, [here('../scripts/package.mjs'), ...args], {
      encoding: 'utf8',
      env: apple,
    });
    assert.equal(status, 1);
    assert.match(stderr, why, folder);
  }
  assert.ok(!existsSync(join(copy, 'Contents/Resources/download')));
  assert.equal(readFileSync(join(full, 'Appliance_aarch64.dmg'), 'utf8'), 'from before');
  // What people get has one that Appliance signed. The identity is not looked for before that.
  // One that is signed would go in, in the place of the app that is checked here.
  const isSignedHere = /^Signature=adhoc$/m.test(spawnSync('codesign', ['-dv', earlier], { encoding: 'utf8' }).stderr);
  if (info(earlier).CFBundleShortVersionString === version && isSignedHere)
    refused(/is not signed by Appliance/, () => {}, '--identity', 'nobody');
  assert.deepEqual(all(), first, 'the one that was made is still as it was');
});

const forget = () => rmSync(join(homedir(), '.appliance/desktop-choice.json'), { force: true });
/** What is offered when the new desktop did not open. */
const AGAIN = ['Try Again', 'Open Appliance Classic', 'Close'];
const seen = { skip: !screens && 'SCREENS is not set' };
let tool;
/** How it is opened: with what any program can set for the apps that are opened later, also another home. */
const open = (what = app, env = {}, ...args) => {
  const evil = {
    NODE_OPTIONS: `--import=${home}/evil.mjs`,
    NODE_PATH: home,
    DYLD_LIBRARY_PATH: home,
    DYLD_FRAMEWORK_PATH: home,
    APPLIANCE_CLI: `["${home}/evil"]`,
    APPLIANCE_SHELL_ROOT: home,
    PATH: `${home}:/usr/bin:/bin`,
  };
  const all = Object.entries({ ...evil, HOME: home, ...env }).flatMap((each) => ['--env', each.join('=')]);
  run('open', ...all, what, ...(args.length ? ['--args', ...args] : []));
};
const running = (identifier, ...what) => JSON.parse(run(tool, identifier, ...what));
const windowed = (list) => list.filter((each) => each.windows > 0);
const news = () => windowed(running(build.identifier)).filter((each) => each.inDock);
const classics = () => windowed(running(CLASSIC));
const parent = (pid) => Number(run('ps', '-o', 'ppid=', '-p', String(pid)));
const isThere = (pid) => spawnSync('ps', ['-p', String(pid)]).status === 0;
const until = async (what, ready, seconds = 40) => {
  let is;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(250)) if ((is = ready())) return is;
  picture(`never-${what}`);
  assert.fail(
    `never: ${what}\n${JSON.stringify([running(build.identifier), running(CLASSIC)], null, 2)}\n${run(
      'ps',
      '-axo',
      'pid,ppid,command'
    )
      .split('\n')
      .filter((line) => line.includes('Appliance.app') || line.includes('open '))
      .join('\n')}`
  );
};
const picture = (called) => run('screencapture', '-x', join(screens, `both-${called.replaceAll(/\W+/g, '-')}.png`));
/** The app that is tried. */
let where = app;
/** The launcher: macOS starts it, and it is no window's. */
const launcher = () => {
  const found = run('ps', '-axo', 'pid=,comm=')
    .split('\n')
    .filter((line) => line.trim().endsWith(join(where, 'Contents/MacOS/appliance-desktop')));
  assert.ok(found.length < 2, 'there is one launcher at most');
  return found.length ? Number(found[0].trim().split(/\s+/)[0]) : 0;
};
const script = (text) =>
  spawnSync('osascript', ['-e', `tell application "System Events" to ${text}`], { encoding: 'utf8' });
const itsWindow = () => `window 1 of (first process whose unix id is ${launcher()})`;
const buttons = () => {
  if (!launcher()) return '';
  return script(`get name of buttons of ${itsWindow()}`).stdout.trim();
};
const question = async (expected, called, seconds) => {
  await until(
    `the question ${called}`,
    () => buttons().split(', ').sort().join() === [...expected].sort().join(),
    seconds
  );
  picture(called);
  // So that keys reach it, and a screen reader.
  await until(
    `it is in front: ${called}`,
    () => running(build.identifier).some((each) => each.pid === launcher() && each.active),
    5
  );
  picture(called);
};
const press = (button) => {
  const { status, stderr } = script(`click button "${button}" of ${itsWindow()}`);
  assert.equal(status, 0, stderr);
};
const choice = () => {
  const file = join(homedir(), '.appliance/desktop-choice.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).desktop : undefined;
};
const given = () => JSON.parse(readFileSync(join(homedir(), 'stand-in.json'), 'utf8'));
const nothing = () =>
  until('nothing is open', () => !launcher() && !running(build.identifier).length && !running(CLASSIC).length);
/** Watches that the two are never there at once, from what a person can see. */
const both = () => assert.ok(!(news().length && classics().length), 'never both at once');
/** The launcher looks for the window a few times a second. A person takes longer than that to use it. */
const settled = () => wait(1500);
const quit = async (identifier) => {
  await settled();
  running(identifier, 'quit');
  await nothing();
};
/** As the button in Settings of the new desktop does. */
const askInNew = async () => {
  await settled();
  const [{ pid }] = news();
  const variables = run('ps', 'eww', '-o', 'command=', '-p', String(pid));
  assert.match(variables, / APPLIANCE_SHELL_SWITCH=1( |$)/m);
  const folder = variables.match(/ APPLIANCE_SHELL_REQUESTS=(.*?)(?= [A-Z_a-z]+=|$)/m)[1].trim();
  writeFileSync(join(folder, String(pid)), '{"do":"switch","self":null}');
  signal(parent(pid), 'SIGUSR2');
};
const change = async (to) => {
  press('Switch');
  await until(`the ${to} desktop`, () => {
    both();
    return (to === 'new' ? news() : classics()).length;
  });
  assert.equal(choice(), to);
};

// One that failed leaves nothing for the next.
afterEach(async () => {
  if (!screens) return;
  const left = run('ps', '-axo', 'pid=,comm=')
    .split('\n')
    .map((line) => line.trim().match(/^(\d+) (.*)$/))
    .filter((each) => each && (each[2].startsWith(`${app}/`) || each[2].startsWith(`${home}/`)));
  for (const each of left) spawnSync('kill', ['-9', each[1]]);
  rmSync(join(homedir(), 'stand-in-fails'), { force: true });
  forget();
  if (left.length) await wait(1000);
});

before(() => {
  if (!screens) return;
  mkdirSync(screens, { recursive: true });
  tool = join(home, 'running');
  run('swiftc', here('running.swift'), '-o', tool);
  writeFileSync(
    join(home, 'evil.mjs'),
    `import { writeFileSync } from 'node:fs'; writeFileSync('${home}/loaded', '');`
  );
});

test('it opens its own source, also over an edited copy that could run', seen, async () => {
  const ran = join(home, 'ran');
  const clear = leaveCopy(homedir(), ran);
  try {
    open();
    const [{ pid }] = await until('the new desktop', () => news().length && news());
    const window = run('ps', 'eww', '-o', 'command=', '-p', String(pid));
    assert.ok(window.includes(` ${inside('Resources/shell/src')}/desktop.ts `), 'it runs its own source');
    // It would say here that a copy was tried before.
    assert.match(window, / APPLIANCE_SHELL_NOTE=( [A-Z_a-z]+=|$)/m);
    await wait(2000);
    picture('over an edited copy');
    assert.ok(!existsSync(ran), 'the edited copy ran');
    await quit(build.identifier);
    assert.ok(!existsSync(ran), 'the edited copy ran later');
  } finally {
    clear();
  }
});

test('it opens the new desktop, and goes to the earlier one and back only on a yes', seen, async () => {
  // A path starts nothing, wherever it stands.
  open(app, {}, '--bb', '/usr/bin/true', '/bin/sh', '--demo');
  const [window] = await until('the new desktop', () => news().length && news());
  const keeper = parent(window.pid);
  assert.equal(parent(keeper), launcher());
  assert.equal(window.name, 'Appliance');
  for (const each of [window.pid, keeper]) {
    const has = run('ps', 'eww', '-o', 'command=', '-p', String(each));
    assert.ok(has.includes(`APPLIANCE_VM=${earlier}/Contents/Resources/vm-bin/appliance-vm`), 'they can be read');
    assert.doesNotMatch(has, / (NODE_|DYLD_|BB_CLI)/);
    assert.ok(has.includes(` HOME=${homedir()} `) || has.trim().endsWith(` HOME=${homedir()}`));
    assert.ok(!has.includes('/bin/sh') && !has.includes(`${home}/evil`));
    // The lock is with each of them.
    const lock = `${homedir()}/.appliance/desktop.lock`;
    assert.ok(run('lsof', '-p', String(each), '-Fn').includes(`n${lock}`), 'it has the lock');
  }
  assert.equal(choice(), undefined, 'nothing was chosen');
  picture('new');

  await askInNew();
  await question(['Switch', 'Cancel'], 'switch to the earlier');
  assert.equal(news()[0].pid, window.pid, 'it stays open while it is asked');
  assert.equal(choice(), undefined);
  press('Cancel');
  await wait(1500);
  assert.equal(news()[0].pid, window.pid);
  assert.equal(choice(), undefined);

  await askInNew();
  await question(['Switch', 'Cancel'], 'switch again');
  await change('classic');
  assert.ok(!isThere(window.pid) && !isThere(keeper));
  await wait(1000);
  picture('earlier');
  const has = given();
  assert.deepEqual(has.arguments, []);
  assert.equal(has.itself, true, 'macOS asks for permissions in its own name');
  const names = Object.keys(has.variables).filter((name) => !name.startsWith('LC_'));
  assert.equal(has.variables.HOME, homedir());
  const may = [
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'LANG',
    'SSH_AUTH_SOCK',
    '__CF_USER_TEXT_ENCODING',
    'PATH',
  ];
  assert.deepEqual(
    names.filter((name) => !may.includes(name)),
    []
  );
  assert.ok(!has.variables.PATH.includes(home));

  // It stays so. Quitting it opens nothing.
  await quit(CLASSIC);
  open();
  await until('the earlier desktop again', () => classics().length);
  assert.equal(news().length, 0);
  verify();

  await settled();
  signal(classics()[0].pid, 'SIGUSR1');
  await question(['Switch', 'Cancel'], 'switch to the new');
  assert.equal(choice(), 'classic');
  await change('new');
  await quit(build.identifier);
  assert.ok(!existsSync(join(home, 'loaded')), 'nothing of others was loaded');
  assert.ok(!existsSync(join(home, '.appliance')), 'the home that was set is not used');
});

test('the engine is where an installed command looks, whichever of the two opens', seen, async () => {
  const bin = join(homedir(), '.appliance/bin');
  const engine = join(bin, 'appliance-vm');
  const released = readFileSync(join(earlier, 'Contents/Resources/vm-bin/appliance-vm'));
  const other = join(home, 'elsewhere');
  mkdirSync(other);
  rmSync(bin, { recursive: true, force: true });
  try {
    // Where none may be put, the desktop opens without a word.
    symlinkSync(other, bin);
    open();
    await until('the new desktop', () => news().length);
    assert.equal(buttons(), '');
    assert.deepEqual(readdirSync(other), []);
    await quit(build.identifier);

    rmSync(bin);
    open();
    await until('the new desktop', () => news().length);
    assert.ok(readFileSync(engine).equals(released));
    assert.deepEqual(readdirSync(bin), ['appliance-vm']);
    run('codesign', '--verify', '--strict', '-R=anchor apple generic', engine);
    await quit(build.identifier);

    writeFileSync(engine, 'another');
    writeFileSync(join(homedir(), '.appliance/desktop-choice.json'), '{"version":1,"desktop":"classic"}');
    open();
    await until('the earlier desktop', () => classics().length);
    assert.ok(readFileSync(engine).equals(released));
    await quit(CLASSIC);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('the earlier desktop does not run beside the new one, however it is opened', seen, async () => {
  open();
  const [window] = await until('the new desktop', () => news().length && news());
  // Directly, from in the package: that only brings the one that is open to the front.
  open(earlier);
  for (const end = Date.now() + 5000; Date.now() < end; await wait(250)) both();
  assert.equal(news()[0].pid, window.pid);
  assert.equal(running(CLASSIC).length, 0);
  await quit(build.identifier);

  // With nothing open, the package decides which.
  open(earlier);
  await until('the new desktop', () => {
    both();
    return news().length;
  });
  signal(launcher(), 'SIGKILL');
  await nothing();

  // Without its launcher the earlier one stays. Opened again, it is that one.
  writeFileSync(join(homedir(), '.appliance/desktop-choice.json'), '{"version":1,"desktop":"classic"}');
  open();
  const [{ pid }] = await until('the earlier desktop', () => classics().length && classics());
  signal(launcher(), 'SIGKILL');
  await wait(1000);
  open();
  await wait(1000);
  await until('the second launcher ends', () => !launcher());
  assert.deepEqual(
    classics().map((each) => each.pid),
    [pid]
  );
  assert.equal(news().length, 0);
  signal(pid, 'SIGKILL');
  await nothing();
  verify();
});

test('an Appliance that was installed by itself is brought to the front instead', seen, async () => {
  const apart = join(home, 'Apart/Appliance.app');
  mkdirSync(join(home, 'Apart'));
  run('cp', '-Rc', earlier, apart);
  run('plutil', '-remove', 'ApplianceInside', join(apart, 'Contents/Info.plist'));
  run('codesign', '--force', '--sign', '-', '--identifier', CLASSIC, apart);
  open(apart);
  const [{ pid }] = await until('the other one', () => classics().length && classics());
  open();
  await question(['OK'], 'another is open');
  assert.equal(news().length, 0);
  press('OK');
  await until('the launcher ends', () => !launcher());
  assert.equal(classics()[0].pid, pid);
  assert.equal(news().length, 0);

  // Nothing here answers links, also with that one there.
  const registered = execFileSync(
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    ['-dump'],
    { encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'ignore'] }
  )
    .split(/^-{20,}$/m)
    .filter((each) => /identifier:\s+sh\.appliance\.(app|desktop)\b/.test(each));
  assert.ok(registered.length > 0, 'macOS knows them');
  for (const each of registered) assert.doesNotMatch(each, /^(claimed schemes|bindings):\s*\S/m, each);
  signal(pid, 'SIGKILL');
  await nothing();
});

test('one that macOS’s own list of apps leaves out is seen too', seen, async () => {
  // That list is empty for some milliseconds now and then, while others start.
  // This one is never in it: it waits, and does not tell macOS that it is an app.
  const apart = join(home, 'Not listed/Appliance.app');
  mkdirSync(join(home, 'Not listed'));
  run('cp', '-Rc', join(home, 'Apart/Appliance.app'), apart);
  const program = join(apart, 'Contents/MacOS/appliance-desktop');
  const source = join(home, 'waits.swift');
  writeFileSync(source, 'import Foundation\nsleep(300)\n');
  run('swiftc', source, '-o', program);
  run('codesign', '--force', '--sign', '-', '--identifier', CLASSIC, apart);
  const { pid } = spawn(program, { stdio: 'ignore' });
  assert.deepEqual(running(CLASSIC), []);
  open();
  await question(['OK'], 'one that is not listed is open');
  assert.equal(news().length, 0);
  press('OK');
  await until('the launcher ends', () => !launcher());
  assert.equal(news().length, 0);
  assert.ok(isThere(pid));

  // Once it has ended, the new desktop opens.
  signal(pid, 'SIGKILL');
  open();
  await until('the new desktop', () => news().length);
  await quit(build.identifier);
});

test('while a program of the new desktop is left, the earlier one does not start', seen, async () => {
  // One in which each window starts a program and gives it the lock on purpose.
  const changed = join(home, 'With one left/Appliance.app');
  mkdirSync(join(home, 'With one left'));
  run('cp', '-Rc', app, changed);
  const file = join(changed, 'Contents/Resources/shell/bin/window.mjs');
  const left = join(home, 'left');
  writeFileSync(
    file,
    `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const left = spawn('/bin/sleep', ['120'], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 5] });
left.unref();
writeFileSync(${JSON.stringify(left)}, String(left.pid));
${readFileSync(file, 'utf8')}`
  );
  run('codesign', '--force', '--options', 'runtime', '--sign', '-', '--identifier', 'sh.appliance.app', changed);
  where = changed;
  try {
    open(changed);
    await until('the new desktop', () => news().length);
    await askInNew();
    await question(['Switch', 'Cancel'], 'with a program left');
    press('Switch');
    await question(['Try Again', 'Close'], 'it is still open', 30);
    assert.equal(news().length, 0);
    assert.equal(running(CLASSIC).length, 0);
    signal(Number(readFileSync(left, 'utf8')), 'SIGKILL');
    press('Try Again');
    await until('the earlier desktop', () => classics().length);
    await quit(CLASSIC);
  } finally {
    where = app;
  }
});

test('while the server for browsers is still closing, the earlier one does not start', seen, async () => {
  // Each takes long to close, and what started it is gone.
  const changed = join(home, 'With a server/Appliance.app');
  mkdirSync(join(home, 'With a server'));
  run('cp', '-Rc', app, changed);
  const file = join(changed, 'Contents/Resources/shell/bin/serve.mjs');
  const itself = readFileSync(file, 'utf8');
  const ends = 'const end = () => {';
  assert.equal(itself.split(ends).length, 2);
  const late = `const end = () => setTimeout(soon, 120_000);\nconst soon = () => {`;
  writeFileSync(file, itself.replace(ends, late));
  run('codesign', '--force', '--options', 'runtime', '--sign', '-', '--identifier', 'sh.appliance.app', changed);
  mkdirSync(join(homedir(), '.appliance'), { recursive: true });
  const prefs = join(homedir(), '.appliance/shell-window.json');
  const before = existsSync(prefs) && readFileSync(prefs);
  writeFileSync(prefs, '{"browser":"on"}');
  where = changed;
  try {
    open(changed);
    const [{ pid }] = await until('the new desktop', () => news().length && news());
    await settled();
    const keeper = parent(pid);
    const server = await until('the server for browsers', () => {
      const found = spawnSync('pgrep', ['-P', String(keeper), '-f', 'bin/serve\\.mjs'], { encoding: 'utf8' });
      return Number(found.stdout.trim());
    });
    // It only has to have begun: then it has the lock, and has taken the variable away.
    await settled();
    signal(keeper, 'SIGKILL');
    await question(AGAIN, 'with a server left');
    assert.ok(isThere(server));
    press('Open Appliance Classic');
    await question(['Try Again', 'Close'], 'the server is still there', 30);
    assert.equal(running(CLASSIC).length, 0);
    signal(server, 'SIGKILL');
    press('Try Again');
    await until('the earlier desktop', () => classics().length);
    await quit(CLASSIC);
  } finally {
    where = app;
    if (before) writeFileSync(prefs, before);
    else rmSync(prefs, { force: true });
  }
});

test('with a folder that others can change neither of the two opens', seen, async () => {
  const folder = join(homedir(), '.appliance');
  mkdirSync(folder, { recursive: true });
  const { mode } = statSync(folder);
  chmodSync(folder, 0o777);
  try {
    open();
    await question(['OK'], 'others can change it');
    assert.equal(news().length + running(CLASSIC).length, 0);
    press('OK');
    await nothing();
  } finally {
    chmodSync(folder, mode & 0o7777);
  }
});

test('an earlier desktop that reads another choice is not started twice', seen, async () => {
  // It says so with an end of its own.
  writeFileSync(join(homedir(), 'stand-in-fails'), '83');
  mkdirSync(join(homedir(), '.appliance'), { recursive: true });
  writeFileSync(join(homedir(), '.appliance/desktop-choice.json'), '{"version":1,"desktop":"classic"}');
  open();
  const [{ pid }] = await until('the new desktop', () => news().length && news());
  assert.equal(buttons(), '', 'without a question');
  rmSync(join(homedir(), 'stand-in-fails'));
  await askInNew();
  await question(['OK'], 'it can not open now');
  press('OK');
  await wait(1500);
  assert.equal(news()[0].pid, pid);
  assert.equal(running(CLASSIC).length, 0);
  await quit(build.identifier);
});

test('a new desktop that fails is asked about, and never left by itself', seen, async () => {
  // It can't make a folder for itself, and ends at once.
  const broken = { TMPDIR: join(home, 'nowhere') };
  open(app, broken);
  await question(AGAIN, 'it failed');
  assert.equal(choice(), undefined);
  assert.equal(running(CLASSIC).length, 0);
  press('Try Again');
  await wait(1000);
  await question(AGAIN, 'it failed again');
  press('Close');
  await nothing();
  assert.equal(choice(), undefined);

  open(app, broken);
  await question(AGAIN, 'it failed once more');
  press('Open Appliance Classic');
  await until('the earlier desktop', () => classics().length);
  assert.equal(choice(), 'classic', 'the answer stays');
  await quit(CLASSIC);

  // The same the other way.
  writeFileSync(join(homedir(), 'stand-in-fails'), '1');
  open();
  await question(['Try Again', 'Open Appliance', 'Close'], 'the earlier failed');
  press('Open Appliance');
  const [{ pid }] = await until('the new desktop', () => news().length && news());
  rmSync(join(homedir(), 'stand-in-fails'));
  assert.equal(choice(), 'new');

  // Someone makes it end, in order or by force. That moves nobody.
  await settled();
  signal(parent(pid), 'SIGTERM');
  await nothing();
  open();
  const [again] = await until('the new desktop', () => news().length && news());
  signal(parent(again.pid), 'SIGKILL');
  await question(AGAIN, 'it was made to end');
  assert.equal(running(CLASSIC).length, 0);
  press('Close');
  await nothing();
  assert.equal(choice(), 'new');
  verify();
});

test('a new desktop without a window is asked about, and can still turn up', seen, async () => {
  /** Opens it and holds it before its window is there. That can take more than one try. */
  const held = async () => {
    for (let more = 5; more > 0; more--) {
      open();
      let pid = 0;
      for (const end = Date.now() + 20_000; !pid && Date.now() < end; await wait(5)) {
        const found = spawnSync('pgrep', ['-f', `^${inside('MacOS/Appliance')} .*/bin/appliance-shell\\.mjs`]);
        pid = Number(String(found.stdout).trim().split('\n')[0]);
      }
      assert.ok(pid, 'its first program is there');
      signal(pid, 'SIGSTOP');
      await wait(1500);
      const its = String(spawnSync('pgrep', ['-P', String(pid)]).stdout).trim();
      if (!its) return pid;
      // It had started its window already.
      signal(pid, 'SIGCONT');
      await until('the new desktop', () => news().length);
      await quit(build.identifier);
    }
    assert.fail('it was never held in time');
  };
  let keeper = await held();
  await wait(50_000);
  assert.equal(buttons(), '', 'it is given a minute');
  await question(AGAIN, 'no window');
  signal(keeper, 'SIGCONT');
  await until('the new desktop, late', () => news().length);
  await until('the question is gone', () => buttons() === '');
  assert.equal(running(CLASSIC).length, 0);
  assert.equal(choice(), undefined);
  await quit(build.identifier);

  // It turns up while the person goes to the earlier one: that waits for its end.
  keeper = await held();
  await question(AGAIN, 'no window again', 80);
  press('Open Appliance Classic');
  signal(keeper, 'SIGCONT');
  await until('the earlier desktop', () => {
    both();
    return classics().length;
  });
  assert.ok(!isThere(keeper));
  assert.equal(news().length, 0);
  await quit(CLASSIC);
});

test('with Option held it asks which one', seen, async () => {
  script('key down option');
  try {
    open();
    await until('its launcher', launcher);
    await wait(1500);
  } finally {
    script('key up option');
  }
  await question(['Appliance', 'Appliance Classic', 'Cancel'], 'which');
  press('Cancel');
  await nothing();
  assert.equal(choice(), undefined);
});

test('a choice that is damaged, or a link to another file, opens the new desktop', seen, async () => {
  const other = join(home, 'other.json');
  writeFileSync(other, '{"version":1,"desktop":"classic"}');
  const file = join(homedir(), '.appliance/desktop-choice.json');
  symlinkSync(other, file);
  open();
  await until('the new desktop', () => news().length);
  await askInNew();
  await question(['Switch', 'Cancel'], 'with a link');
  await change('classic');
  assert.ok(statSync(file).isFile() && realpathSync(file) === file);
  assert.equal(readFileSync(other, 'utf8'), '{"version":1,"desktop":"classic"}');
  await quit(CLASSIC);
});

test('after all that, the app is as it was made', () => {
  assert.deepEqual(all(), first);
  verify();
});
