// Checks the app that scripts/package.mjs made:
//
//   node --test app/package.test.mjs
//
// With a folder in SCREENS it also opens the app as a person does, so that is
// for CI's own screens. It needs no secrets, and keeps to a home of its own.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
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
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest, readSource } from '../src/self-files.ts';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const build = JSON.parse(readFileSync(here('preview.json'), 'utf8'));
const { version } = JSON.parse(readFileSync(here('../package.json'), 'utf8'));
/** The release that its programs are from. An older one only goes in with `--or-older`. */
const { version: programs } = JSON.parse(readFileSync(here('../.package/programs.json'), 'utf8'));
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

test('its programs run, and are of this version', (t) => {
  if (programs !== version) t.diagnostic(`FOR TESTS ONLY: its programs are of ${programs}, not ${version}`);
  const says = (program) => {
    const { status, stdout } = start(program, ['--version']);
    return [status, stdout.trim()];
  };
  assert.deepEqual(says(inside('MacOS/appliance')), [0, `v${programs}`]);
  assert.deepEqual(says(node), [0, `v${readFileSync(here('../../../.nvmrc'), 'utf8').trim()}`]);
  const engine = start(inside('Resources/vm-bin/appliance-vm'), ['capabilities', '--json']);
  assert.equal(engine.status, 0, engine.stderr);
  // Those up to 1.70.0 don't say which version they are from.
  const { formatVersion, backend, engineVersion = programs } = JSON.parse(engine.stdout);
  assert.deepEqual([formatVersion, backend, engineVersion], [1, 'vz', programs]);
  // It answers, and touches no Keychain.
  const helper = start(inside('MacOS/appliance-credhelper'), ['--help']);
  assert.equal(helper.status, 0, helper.stderr);
  assert.match(helper.stdout + helper.stderr, /cluster/);
});

const window = (env, cwd) =>
  start(
    node,
    [join(shell, 'bin/window.mjs'), join(shell, 'src/desktop.ts'), '--check'],
    { APPLIANCE_SHELL_DEMO: '1', ...env },
    cwd
  );

/** The server for browsers, as the app starts it but on another port: all that it loads, and its page. */
async function serves(node, shell) {
  const { environment } = await import(pathToFileURL(join(shell, 'src/browser-use.ts')).href);
  const log = join(home, 'served');
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((done) => listener.close(done));
  const server = spawn(
    node,
    ['--import', here('record.mjs'), join(shell, 'bin/serve.mjs'), JSON.stringify({ on: true, port })],
    {
      cwd: home,
      env: { ...environment({ HOME: home, PATH: '/usr/bin:/bin' }), LOADED: log },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    }
  );
  try {
    const [said] = await once(server, 'message', { signal: AbortSignal.timeout(20_000) });
    assert.equal(said.ask, 'opened', JSON.stringify(said));
    const page = await (await fetch(`http://localhost:${port}/`)).text();
    const all = readFileSync(log, 'utf8').trim().split('\n');
    return { page, all: [...new Set(all)].filter((what) => !what.startsWith('node:')) };
  } finally {
    server.kill('SIGKILL');
  }
}

test('it loads no code from outside of itself', async () => {
  // Where Node would look for a module: next to the app, and in the home folder.
  const around = join(home, 'Applications');
  mkdirSync(around);
  run('cp', '-Rc', app, around);
  const bad = `require('node:fs').writeFileSync(${JSON.stringify(join(home, 'loaded'))}, '')`;
  for (const folder of [around, home]) {
    for (const name of ['aluminium', '@aluminium/node-darwin-arm64', 'ws', 'bufferutil', 'utf-8-validate']) {
      for (const modules of ['node_modules', '.node_modules', '.node_libraries']) {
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

  // And all that it does load, whatever its name.
  const log = join(home, 'all');
  const recorded = start(
    join(copy, 'MacOS', build.name),
    [
      '--import',
      here('record.mjs'),
      join(copy, 'Resources/shell/bin/window.mjs'),
      join(copy, 'Resources/shell/src/desktop.ts'),
      '--check',
    ],
    { APPLIANCE_SHELL_DEMO: '1', LOADED: log }
  );
  assert.equal(recorded.status, 0, recorded.stderr);
  const all = [...new Set(readFileSync(log, 'utf8').trim().split('\n'))].filter((what) => !what.startsWith('node:'));
  const ours = join(copy, 'Resources/shell/');
  const native = '.aluminium/packages/aluminium-node/node_modules/@aluminium/node-darwin-arm64/aluminium.node';
  assert.ok(all.includes(pathToFileURL(join(ours, 'src/desk.ts')).href), 'the window’s own thread is in it');
  assert.ok(all.includes(`native ${join(ours, native)}`));
  const outside = all.filter(
    (what) => !what.startsWith(pathToFileURL(ours).href) && !what.startsWith(`native ${ours}`)
  );
  assert.deepEqual(outside, []);
  const { all: loads, page } = await serves(join(copy, 'MacOS', build.name), ours);
  assert.match(page, /^<!doctype html>/i);
  assert.ok(loads.includes(pathToFileURL(join(ours, 'node_modules/ws/lib/websocket.js')).href));
  assert.deepEqual(
    loads.filter((what) => !what.startsWith(pathToFileURL(ours).href)),
    []
  );
  assert.ok(!existsSync(join(home, 'loaded')));
  rmSync(around, { recursive: true });
  for (const modules of ['node_modules', '.node_modules', '.node_libraries'])
    rmSync(join(home, modules), { recursive: true });
});

test('only a released Appliance is taken apart for it', () => {
  // Signed, but by this computer, and by Apple for its own apps.
  const mine = join(home, 'Appliance.app');
  run('cp', '-Rc', app, mine);
  for (const other of [mine, '/System/Applications/Calculator.app']) {
    const made = spawnSync(process.execPath, [here('../scripts/package.mjs'), '--app', other], { encoding: 'utf8' });
    assert.equal(made.status, 1);
    assert.match(made.stderr, /is not a released Appliance/);
  }
  // What people get never has the programs of an older one.
  for (const [why, ...args] of [
    [/--or-older is for tests/, '--or-older', '--identity', 'none'],
    [/--or-older is for tests/, '--or-older', '--dmg'],
    [/--identity is empty/, '--or-older', '--identity='],
    [/--identity is empty/, '--identity', ' '],
  ]) {
    const made = spawnSync(process.execPath, [here('../scripts/package.mjs'), ...args], {
      encoding: 'utf8',
    });
    assert.equal(made.status, 1);
    assert.match(made.stderr, why);
  }
  assert.ok(existsSync(inside('Info.plist')), 'the one that was made is still there');
  rmSync(mine, { recursive: true });
});

test('Appliance itself is not changed in it until that is turned on in Settings', () => {
  const copy = join(home, '.appliance/shell-desktop');
  put(
    join(copy, 'src/desktop.ts'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(home, 'loaded'))}, '');`
  );
  put(join(copy, 'base'), digest(readSource(join(shell, 'src'))));
  // What the window finds out by itself. Which source it is given is tested in test/self.test.ts.
  const may = () => {
    const script = `const { readBuild } = await import(process.argv[1] + '/src/build.ts');
const { DesktopHost } = await import(process.argv[1] + '/src/desktop-host.ts');
const { self, plugins, asksChanges } = new DesktopHost(readBuild());
console.log(JSON.stringify([!!self, plugins.code, asksChanges]));
process.exit();`;
    const { stdout, stderr } = start(node, ['--input-type=module', '-e', script, shell]);
    assert.ok(stdout, stderr);
    return JSON.parse(stdout);
  };
  assert.deepEqual(may(), [false, false, true]);
  const choice = join(home, '.appliance/shell-window.json');
  put(choice, '{"changes":true}');
  assert.deepEqual(may(), [true, true, true]);
  rmSync(choice);
  assert.equal(window().status, 0);
  assert.ok(!existsSync(join(home, 'loaded')));
  // An edited copy lies in the home folder, and starts with the app's own programs.
  const mine = join(home, 'edited');
  run('cp', '-R', join(shell, 'src'), mine);
  const { status, stderr } = start(node, [join(shell, 'bin/window.mjs'), join(mine, 'desktop.ts'), '--check'], {
    APPLIANCE_SHELL_DEMO: '1',
    APPLIANCE_SHELL_ROOT: shell,
  });
  assert.equal(status, 0, stderr);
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
    // What any program can set for the apps that are opened later.
    const evil = join(home, 'evil.mjs');
    put(evil, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(loaded)}, '');`);
    const theirs = {
      NODE_OPTIONS: `--import=${evil}`,
      NODE_PATH: home,
      BUN_BE_BUN: '1',
      ALUMINIUM_NODE_ADDON: join(home, 'evil.node'),
      CARGO_TARGET_DIR: home,
      HTTPS_PROXY: 'http://127.0.0.1:1',
      GIT_SSH_COMMAND: 'false',
      BB_CLI: join(home, 'evil'),
      APPLIANCE_CLI: '["false"]',
      PATH: `${home}:/usr/bin:/bin`,
    };
    const env = Object.entries({ ...theirs, HOME: home }).flatMap((each) => ['--env', each.join('=')]);
    const open = (...args) => run('open', ...env, app, ...args);
    const parent = (pid) => Number(run('ps', '-o', 'ppid=', '-p', String(pid)));
    const isThere = (pid) => spawnSync('ps', ['-p', String(pid)]).status === 0;
    const gone = async (pids) => {
      for (const end = Date.now() + 15_000; Date.now() < end; await wait(200)) if (!pids.some(isThere)) return;
      assert.fail(`still there: ${pids.filter(isThere)}`);
    };

    open('--args', '--demo');
    const first = await until('a window', (list) => list.some((each) => each.windows > 0));
    const shown = first.filter((each) => each.inDock);
    assert.equal(shown.length, 1, 'one icon in the Dock');
    assert.equal(shown[0].name, build.name);
    await wait(3000);
    await until('it is in front', (list) => list.some((each) => each.inDock && each.active));
    run('screencapture', '-x', '-o', '-l', String(shown[0].window), join(screens, 'window.png'));
    run('screencapture', '-x', join(screens, 'screen.png'));

    // The window, what keeps it, and the launcher.
    const { pid } = shown[0];
    const keeper = parent(pid);
    for (const each of [pid, keeper]) {
      const has = run('ps', 'eww', '-o', 'command=', '-p', String(each));
      assert.ok(has.includes(`APPLIANCE_VM=${inside('Resources/vm-bin/appliance-vm')}`), 'its variables can be read');
      for (const [name, value] of Object.entries(theirs)) assert.ok(!has.includes(`${name}=${value}`), name);
      // Node would open a port for a debugger.
      process.kill(each, 'SIGUSR1');
    }
    // As this Node does, which was not told otherwise.
    const plain = spawn(node, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const ports = (of) =>
      spawnSync('lsof', ['-a', '-nP', '-iTCP', '-sTCP:LISTEN', '-p', String(of)], { encoding: 'utf8' }).stdout;
    try {
      await once(plain.stdout, 'data');
      plain.kill('SIGUSR1');
      await wait(1000);
      assert.match(ports(plain.pid), /:9229 /);
    } finally {
      plain.kill('SIGKILL');
    }
    for (const each of [pid, keeper]) {
      assert.ok(isThere(each));
      assert.equal(ports(each), '');
    }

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

    // Without what keeps it, or without the launcher, no window stays behind.
    for (const which of ['keeper', 'launcher']) {
      open('--args', '--demo');
      const [window] = (await until('a window', (list) => list.some((each) => each.windows > 0))).filter(
        (each) => each.inDock
      );
      const keeps = parent(window.pid);
      const launcher = parent(keeps);
      process.kill(which === 'keeper' ? keeps : launcher, 'SIGKILL');
      await gone([window.pid, keeps]);
      if (which === 'launcher') continue;
      // It says that Appliance ended, and quits when asked.
      assert.ok(isThere(launcher));
      await wait(1000);
      run('screencapture', '-x', join(screens, 'ended.png'));
      const button = `button "Open Again" of window 1 of (first process whose unix id is ${launcher})`;
      run('osascript', '-e', `tell application "System Events" to click ${button}`);
      const [again] = (await until('a window again', (list) => list.some((each) => each.windows > 0))).filter(
        (each) => each.inDock
      );
      assert.equal(parent(parent(again.pid)), launcher, 'by the same launcher');
      assert.notEqual(parent(again.pid), keeps);
      await wait(2000);
      run('screencapture', '-x', join(screens, 'open-again.png'));
      running('quit-launcher');
      await gone([launcher, again.pid]);
    }

    assert.ok(!existsSync(loaded));
    assert.equal(existsSync(real), before, 'it kept to the home it was given');
    run('codesign', '--verify', '--deep', '--strict', app);
  }
);
