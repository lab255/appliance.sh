// Checks the app that scripts/package.mjs made:
//
//   node --test app/package.test.mjs
//
// With a folder in SCREENS it also opens the app as a person does, so that is
// for CI's own screens. It needs no secrets, and keeps to a home of its own.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest, readSource } from '../src/self-files.ts';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const build = JSON.parse(readFileSync(here('preview.json'), 'utf8'));
const { version } = JSON.parse(readFileSync(here('../package.json'), 'utf8'));
const app = here(`../.package/${build.name}.app`);
const inside = (path) => join(app, 'Contents', path);
const node = inside(`MacOS/${build.name}`);
const shell = inside('Resources/shell');
const { SCREENS: screens } = process.env;

const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let home;
/** Run one of its programs as macOS would start it, with nothing of this computer's. */
const start = (command, args, env = {}, cwd = home) =>
  spawnSync(command, args, {
    cwd,
    env: { HOME: home, PATH: '/usr/bin:/bin', ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
const put = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

before(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-package-')));
});
after(() => rmSync(home, { recursive: true, force: true }));

test('it says what it is, and takes no links', () => {
  const info = JSON.parse(run('plutil', '-convert', 'json', '-o', '-', inside('Info.plist')));
  assert.equal(info.CFBundleName, build.name);
  assert.equal(info.CFBundleIdentifier, build.identifier);
  assert.equal(info.CFBundleShortVersionString, version);
  assert.ok(!('CFBundleURLTypes' in info) && !('CFBundleDocumentTypes' in info));
  assert.equal(JSON.parse(readFileSync(join(shell, 'build.json'), 'utf8')).updates, '');
});

test('each program in it is signed, with only the rights it needs', () => {
  run('codesign', '--verify', '--deep', '--strict', app);
  const cs = (...rights) => rights.map((right) => `com.apple.security.cs.${right}`);
  const signedHere = /^Signature=adhoc$/m.test(spawnSync('codesign', ['-dv', app], { encoding: 'utf8' }).stderr);
  const expected = {
    'MacOS/appliance-app': [],
    [`MacOS/${build.name}`]: cs('allow-jit', ...(signedHere ? ['disable-library-validation'] : [])),
    'MacOS/appliance': [],
    'MacOS/appliance-credhelper': [],
    'Resources/vm-bin/appliance-vm': ['com.apple.security.virtualization'],
    'Resources/shell/.aluminium/packages/aluminium-node/node_modules/@aluminium/node-darwin-arm64/aluminium.node': [],
  };
  const found = readdirSync(app, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter((file) => readFileSync(file).subarray(0, 4).equals(Buffer.from('cffaedfe', 'hex')))
    .map((file) => file.slice(inside('').length + 1));
  assert.deepEqual(found.sort(), Object.keys(expected).sort(), 'there is no other program in it');
  // Node runs any script it is given. What a person allows the app is not for that.
  assert.match(
    spawnSync('codesign', ['-dv', node], { encoding: 'utf8' }).stderr,
    new RegExp(`^Identifier=${build.identifier}\\.node$`, 'm')
  );
  for (const [file, rights] of Object.entries(expected)) {
    const { stdout, stderr } = spawnSync('codesign', ['-d', '-v', '--entitlements', '-', '--xml', inside(file)], {
      encoding: 'utf8',
    });
    assert.match(stderr, /^CodeDirectory .*flags=\S*runtime/m, `${file} has the hardened runtime`);
    assert.deepEqual(
      [...stdout.matchAll(/<key>([^<]+)<\/key><true\/>/g)].map((match) => match[1]).sort(),
      rights,
      file
    );
  }
});

test('its programs run, and are of this version', () => {
  assert.equal(start(inside('MacOS/appliance'), ['--version']).stdout.trim(), `v${version}`);
  assert.equal(start(node, ['--version']).stdout.trim(), `v${readFileSync(here('../../../.nvmrc'), 'utf8').trim()}`);
  const engine = start(inside('Resources/vm-bin/appliance-vm'), ['capabilities', '--json']);
  assert.ok(JSON.parse(engine.stdout), engine.stderr);
  // A key that is not there: it answers, and touches no Keychain.
  assert.equal(start(inside('MacOS/appliance-credhelper'), ['--help']).signal, null);
});

const window = (env, cwd) =>
  start(
    node,
    [join(shell, 'bin/window.mjs'), join(shell, 'src/desktop.ts'), '--check'],
    { APPLIANCE_SHELL_DEMO: '1', ...env },
    cwd
  );

test('it loads no code from outside of itself', () => {
  // Where Node would look for a module: next to the app, and in the home folder.
  const around = join(home, 'Applications');
  mkdirSync(around);
  run('cp', '-Rc', app, around);
  const bad = `require('node:fs').writeFileSync(${JSON.stringify(join(home, 'loaded'))}, '')`;
  for (const folder of [around, home, join(home, '.node_modules/..')]) {
    for (const name of ['aluminium', '@aluminium/node-darwin-arm64']) {
      for (const modules of ['node_modules', '.node_modules']) {
        put(join(folder, modules, name, 'package.json'), '{"main":"./index.js"}');
        for (const file of ['index.js', 'host/runner.js', 'host/platform.js', 'aluminium.node'])
          put(join(folder, modules, name, file), bad);
      }
    }
  }
  const copy = join(around, `${build.name}.app/Contents`);
  const { status, stderr } = start(
    join(copy, 'MacOS', build.name),
    [join(copy, 'Resources/shell/bin/window.mjs'), join(copy, 'Resources/shell/src/desktop.ts'), '--check'],
    { APPLIANCE_SHELL_DEMO: '1' }
  );
  assert.equal(status, 0, stderr);
  assert.ok(!existsSync(join(home, 'loaded')));
  rmSync(around, { recursive: true });
  for (const modules of ['node_modules', '.node_modules']) rmSync(join(home, modules), { recursive: true });
});

test('Appliance itself can’t be changed in it, and what another Appliance made for that stays', () => {
  const copy = join(home, '.appliance/shell-desktop');
  put(
    join(copy, 'src/desktop.ts'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(home, 'loaded'))}, '');`
  );
  put(join(copy, 'base'), digest(readSource(join(shell, 'src'))));
  const keeper = start(node, [join(shell, 'bin/appliance-shell.mjs'), '--original']);
  assert.equal(keeper.status, 2);
  assert.ok(!keeper.stdout.includes('--no-plugins'));
  assert.ok(existsSync(join(copy, 'base')));
  assert.equal(window().status, 0);
  assert.ok(!existsSync(join(home, 'loaded')));
});

test(
  'opened by a person, it shows a window and stays one app',
  { skip: !screens && 'SCREENS is not set' },
  async () => {
    const tool = join(home, 'running');
    run('swiftc', here('running.swift'), '-o', tool);
    const running = (...what) => JSON.parse(run(tool, build.identifier, ...what));
    const until = async (what, ready) => {
      let list;
      for (const end = Date.now() + 40_000; Date.now() < end; await wait(500))
        if (ready((list = running()))) return list;
      assert.fail(`never: ${what}\n${JSON.stringify(list, null, 2)}`);
    };
    const real = join(homedir(), '.appliance');
    const before = existsSync(real);
    // Code that would run in it if it could, and an edited Appliance from the test above.
    const loaded = join(home, 'loaded');
    put(join(home, '.appliance/shell-plugins/bad/plugin.json'), '{"version":1,"id":"bad","name":"Bad"}');
    put(
      join(home, '.appliance/shell-plugins/bad/main.ts'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(loaded)}, ''); export default () => {};`
    );
    mkdirSync(screens, { recursive: true });
    const open = (...args) => run('open', '--env', `HOME=${home}`, app, ...args);

    open('--args', '--demo');
    const first = await until('a window', (list) => list.some((each) => each.windows > 0));
    const shown = first.filter((each) => each.inDock);
    assert.equal(shown.length, 1, 'one icon in the Dock');
    assert.equal(shown[0].name, build.name);
    await wait(3000);
    await until('it is in front', (list) => list.some((each) => each.inDock && each.active));
    run('screencapture', '-x', '-o', '-l', String(shown[0].window), join(screens, 'window.png'));
    run('screencapture', '-x', join(screens, 'screen.png'));

    // Opened again while it is hidden behind another app.
    run('open', '-a', 'Finder');
    await until('something else is in front', (list) => !list.some((each) => each.active));
    open();
    const again = await until('it is in front again', (list) => list.some((each) => each.inDock && each.active));
    assert.deepEqual(again.map((each) => each.pid).sort(), first.map((each) => each.pid).sort(), 'the same processes');

    running('quit');
    await until('it is gone', (list) => list.length === 0);

    // As when the computer shuts down, and without sample data: there is nothing here yet.
    open();
    const [mine] = (await until('a window', (list) => list.some((each) => each.windows > 0))).filter(
      (each) => each.inDock
    );
    await wait(5000);
    run('screencapture', '-x', '-o', '-l', String(mine.window), join(screens, 'empty-computer.png'));
    running('quit-launcher');
    await until('it is gone', (list) => list.length === 0);

    assert.ok(!existsSync(loaded));
    assert.equal(existsSync(real), before, 'it kept to the home it was given');
    run('codesign', '--verify', '--deep', '--strict', app);
  }
);
