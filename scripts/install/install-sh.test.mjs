// Runs install.sh against a release on this computer. The script has no switch
// for tests: a `curl` that comes first in the PATH sends the requests here, and
// the public key in the text of the script is the one of the test.
// Needs openssl and a C compiler.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { command, shellCurl, shellKeys, startFakeRelease, withLines } from './fake-release.mjs';
import { badManifests, testKey } from './manifest-cases.mjs';

const script = join(import.meta.dirname, 'install.sh');
const original = readFileSync(script, 'utf8');
const mac = process.platform === 'darwin';
const part = mac ? 'desktop' : 'cli';
const list = `appliance-install-${part}.txt`;
const SYSTEM = '/usr/bin:/bin:/usr/sbin:/sbin';
const NEW = '9.8.7';
const OLD = '9.8.6';

let root;
let release;
let number = 0;
let home;
let binDir;
let commandFile;
let appDir;
let app;
let file;
let source;
let stubs;
let net;
const builds = {};

const withKeys = (...keys) => withLines(original, shellKeys(...keys));

/** A program that prints its version, or waits when it is started as the app. */
function buildProgram(version) {
  const code = join(root, `program-${version}.c`);
  const program = join(root, `program-${version}`);
  writeFileSync(
    code,
    `#include <stdio.h>
     #include <string.h>
     #include <unistd.h>
     int main(int argc, char **argv) {
       if (argc > 1 && !strcmp(argv[1], "--version")) { puts("v${version}"); return 0; }
       sleep(60);
       return 1;
     }`
  );
  command('cc', ['-o', program, code]);
  return program;
}

/** The file that a release has for this computer. */
function buildFile(version) {
  const program = buildProgram(version);
  if (!mac) return readFileSync(program);
  const folder = join(root, `app-${version}`);
  makeApp(join(folder, 'Appliance.app'), version, program);
  const archive = join(root, `app-${version}.tar.gz`);
  command('tar', ['-czf', archive, '-C', folder, 'Appliance.app']);
  return readFileSync(archive);
}

function makeApp(folder, version, program) {
  mkdirSync(join(folder, 'Contents/MacOS'), { recursive: true });
  for (const name of ['appliance', 'appliance-desktop']) cpSync(program, join(folder, 'Contents/MacOS', name));
  writeFileSync(
    join(folder, 'Contents/Info.plist'),
    `<?xml version="1.0"?><plist version="1.0"><dict>
     <key>CFBundleIdentifier</key><string>sh.appliance.desktop</string>
     <key>CFBundleExecutable</key><string>appliance-desktop</string>
     <key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`
  );
}

before(async () => {
  if (process.platform === 'win32') return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'install-sh-')));
  release = await startFakeRelease(root);
  for (const version of [OLD, NEW]) builds[version] = buildFile(version);
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  file = mac ? `Appliance_${arch}.app.tar.gz` : `appliance-${arch}-unknown-linux-gnu`;
  // The test can't sign as Lab255. The real app is tested in install-real.sh,
  // and that a wrong signature is refused is tested here without this.
  stubs = join(root, 'stubs');
  mkdirSync(stubs);
  writeFileSync(join(stubs, 'codesign'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  net = join(root, 'net');
  mkdirSync(net);
  shellCurl(net, release);
  source = withKeys(release.key.publicKey);
});
after(() => {
  if (process.platform === 'win32') return;
  release.stop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  home = join(root, `home ${++number}`);
  binDir = join(home, '.local/bin');
  commandFile = join(binDir, 'appliance');
  appDir = join(home, 'Apps');
  app = join(appDir, 'Appliance.app');
  mkdirSync(home);
  // The script must not use this.
  writeFileSync(join(home, '.curlrc'), 'connect-to = "github.com:443:127.0.0.1:1"\ninsecure\n');
  release.latest = NEW;
  release.requests.length = 0;
  release.files = {};
  for (const version of [OLD, NEW]) release.publish(version, part, [[file, builds[version]]]);
});

function start({ text = source, env = {}, genuine = true, shell = 'sh', before = '' } = {}) {
  const path = `${net}:${genuine ? `${stubs}:` : ''}${SYSTEM}`;
  // As in `curl … | sh`: the script comes from the standard input, and there is
  // no terminal, because the process gets its own session.
  const child = spawn(shell, before ? ['-c', `${before}; exec ${shell}`] : [], {
    cwd: root,
    detached: true,
    env: { HOME: home, PATH: path, SHELL: '/bin/zsh', TMPDIR: root, APPLIANCE_APP_DIR: appDir, ...env },
  });
  child.stdin.on('error', () => {});
  child.stdin.end(text);
  const result = new Promise((resolve) => {
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
  return { child, result };
}
const run = (options) => start(options).result;

async function install(options) {
  const { code, output } = await run(options);
  assert.equal(code, 0, output);
  noTemporaryFiles();
  return output;
}

async function refuses(message, options) {
  const { code, output } = await run(options);
  assert.match(output, message);
  assert.equal(code, 1, output);
  noTemporaryFiles();
  return output;
}

function noTemporaryFiles() {
  for (const folder of [home, binDir, appDir]) {
    if (existsSync(folder))
      assert.deepEqual(
        readdirSync(folder).filter((name) => /^\.appliance-/.test(name)),
        []
      );
  }
}

const installedVersion = () => command(commandFile, ['--version']).trim();
const shellFile = () => join(home, '.zshrc');

/** An installed version, so that a test sees whether a failed update keeps it. */
const installOld = () => install({ env: { APPLIANCE_VERSION: OLD } });
const keepsOld = () => assert.equal(installedVersion(), `v${OLD}`);

describe('install.sh', { skip: process.platform === 'win32' }, () => {
  it('installs the latest version', async () => {
    const output = await install();
    assert.equal(installedVersion(), `v${NEW}`);
    assert.match(output, new RegExp(`Installed .*${NEW.replaceAll('.', '\\.')}`));
    assert.match(output, mac ? /appliance init/ : /VMs do not run on Linux yet/);
    if (mac) assert.equal(readlinkSync(commandFile), join(app, 'Contents/MacOS/appliance'));
    else assert.equal(lstatSync(commandFile).mode & 0o777, 0o755);
  });

  it('asks only for the version, the signed list and the file', async () => {
    await install();
    const base = '/lab255/appliance.sh/releases';
    assert.deepEqual(release.requests, [
      `HEAD ${base}/latest`,
      `HEAD ${base}/tag/v${NEW}`,
      ...[list, `${list}.sig`, file].flatMap((name) => [
        `GET ${base}/download/v${NEW}/${name}`,
        `GET /files/download/v${NEW}/${name}`,
      ]),
    ]);
  });

  it('changes nothing in ~/.appliance', async () => {
    mkdirSync(join(home, '.appliance/bin'), { recursive: true });
    writeFileSync(join(home, '.appliance/bin/appliance-vm'), 'engine');
    writeFileSync(join(home, '.appliance/profiles.json'), 'logins');
    const state = () =>
      ['.', 'bin', 'bin/appliance-vm', 'profiles.json'].map((name) => {
        const { ino, mtimeMs, size } = lstatSync(join(home, '.appliance', name));
        return { name, ino, mtimeMs, size };
      });
    const before = state();
    await install();
    assert.deepEqual(state(), before);
    assert.deepEqual(readdirSync(join(home, '.appliance')), ['bin', 'profiles.json']);
  });

  it('updates with a second run, and downloads nothing with a third', async () => {
    release.latest = OLD;
    await install();
    keepsOld();
    release.latest = NEW;
    await install();
    assert.equal(installedVersion(), `v${NEW}`);
    release.requests.length = 0;
    assert.match(await install(), /already installed/);
    assert(!release.requests.some((request) => request.endsWith(file)));
  });

  it('accepts each key in its list', async () => {
    const other = testKey().publicKey;
    await install({ text: withKeys(other, release.key.publicKey), env: { APPLIANCE_VERSION: OLD } });
    await install({ text: withKeys(release.key.publicKey, other) });
    release.publish('9.8.8', part, [[file, builds[NEW]]]);
    await refuses(/does not have a valid signature/, { text: withKeys(other), env: { APPLIANCE_VERSION: '9.8.8' } });
  });

  it('installs the version that is asked for, with or without the v', async () => {
    await install({ env: { APPLIANCE_VERSION: OLD } });
    keepsOld();
    assert(!release.requests.some((request) => request.endsWith('/latest')));
    await install({ env: { APPLIANCE_VERSION: `v${NEW}` } });
    assert.equal(installedVersion(), `v${NEW}`);
  });

  it('does nothing when only a part of the script was downloaded', async () => {
    // Every end of a line, and some places in between.
    const cuts = new Set();
    for (let at = 0; at < source.length - 'main "$@"\n'.length; at++) {
      if (source[at] === '\n' || at % 97 === 0) cuts.add(at);
    }
    for (const part of ['m', 'ma', 'mai']) cuts.add(source.lastIndexOf('main "$@"') + part.length);
    const list = [...cuts];
    const files = readdirSync(home);
    const work = async () => {
      while (list.length) await run({ text: source.slice(0, list.pop()) });
    };
    await Promise.all(Array.from({ length: 8 }, work));
    assert.deepEqual(release.requests, []);
    assert.deepEqual(readdirSync(home), files);
  });

  describe('refuses, and keeps the installed version', () => {
    const cases = [
      ['another file', /not the one in the signed list/, () => (release.files[`v${NEW}/${file}`] = 'another file')],
      [
        'another file of the same size',
        /not the one in the signed list/,
        () => (release.files[`v${NEW}/${file}`] = Buffer.alloc(builds[NEW].length, 'x')),
      ],
      [
        'a file that is larger than in the list',
        /larger than it should be/,
        () => (release.files[`v${NEW}/${file}`] = Buffer.concat([builds[NEW], Buffer.from('x')])),
      ],
      ['a release that is not complete yet', /still being published/, () => delete release.files[`v${NEW}/${file}`]],
      ['a release without a list', /still being published/, () => delete release.files[`v${NEW}/${list}`]],
      ['a list without a signature', /still being published/, () => delete release.files[`v${NEW}/${list}.sig`]],
      ['a latest version that is too old', /shows 1\.69\.1 as the latest version/, () => (release.latest = '1.69.1')],
      [
        'a download that is cut off',
        /interrupted/,
        () =>
          (release.files[`v${NEW}/${file}`] = (_request, response) => {
            response.writeHead(200, { 'content-length': 1000 });
            response.write('a part', () => response.destroy());
          }),
      ],
      [
        'an address without HTTPS',
        /Cannot reach GitHub/,
        () =>
          (release.files[`v${NEW}/${file}`] = (_request, response) =>
            response.writeHead(302, { location: `http://127.0.0.1:${release.port}/file` }).end()),
      ],
      ['an answer without a version', /latest version could not be found/, () => (release.latest = 'none')],
      ['an error of GitHub', /error 403/, () => (release.files[`v${NEW}/${file}`] = (_, r) => r.writeHead(403).end())],
    ];
    for (const [what, message, change] of cases) {
      it(what, async () => {
        await installOld();
        change();
        assert.match(await refuses(message), /Nothing was changed/);
        keepsOld();
      });
    }

    it('a version that does not exist, or is too old', async () => {
      await installOld();
      await refuses(/Version 9\.9\.9 does not have the file/, { env: { APPLIANCE_VERSION: '9.9.9' } });
      release.requests.length = 0;
      for (const version of ['1.69.1', '1.9.10', '0.70.3', 'v1.69.2-beta.1']) {
        await refuses(/installs version 1\.69\.2 and later/, { env: { APPLIANCE_VERSION: version } });
      }
      for (const version of ['1.69.2', '1.70.0-beta.1', '2.0.0', '1.69.10']) {
        await refuses(/does not have the file/, { env: { APPLIANCE_VERSION: version } });
      }
      keepsOld();
    });

    it('a version that is not a version', async () => {
      for (const version of ['latest', '../../x', '9.2.3/../x', '9.2', '9.8.7.6', '9.8.7x', '9.8.7\n9.8.7']) {
        await refuses(/must be a version/, { env: { APPLIANCE_VERSION: version } });
      }
      assert.deepEqual(release.requests, []);
    });

    it('every list that is not exactly right', async () => {
      const content = 'the file';
      const cases = (at) => badManifests({ part, version: `9.1.${at}`, name: file, content, key: release.key })[at];
      const results = [];
      const work = async (from) => {
        for (let at = from; cases(at); at += 8) {
          const [what, text, signature] = cases(at);
          const version = `9.1.${at}`;
          release.files[`v${version}/${file}`] = content;
          release.sign(version, part, text, signature);
          const place = join(home, `case ${at}`);
          const { code, output } = await run({
            env: { APPLIANCE_VERSION: version, APPLIANCE_APP_DIR: place, APPLIANCE_BIN_DIR: place },
          });
          assert.equal(code, 1, `${what}: ${output}`);
          assert.match(
            output,
            signature
              ? /does not have a valid signature|larger than it should be/
              : /signed list of files is not valid|larger than it should be|not the one in the signed list/,
            what
          );
          assert.match(output, /Nothing was changed/);
          assert.deepEqual(readdirSync(place), [], what);
          if (signature) assert(!release.requests.includes(`GET /files/download/v${version}/${file}`), what);
          results.push(what);
        }
      };
      await Promise.all(Array.from({ length: 8 }, (_, from) => work(from)));
      assert(results.length > 40);
    });

    it('to go on when a tool that checks something does not work', async () => {
      await installOld();
      const folder = join(home, 'broken');
      mkdirSync(folder);
      for (const tool of [
        'awk',
        'grep',
        'tr',
        'wc',
        'tail',
        'openssl',
        'fold',
        ...(mac ? ['codesign', 'ps'] : ['sha256sum']),
      ]) {
        writeFileSync(join(folder, tool), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
        const { code, output } = await run({ env: { PATH: `${folder}:${net}:${stubs}:${SYSTEM}` } });
        assert.notEqual(code, 0, `${tool}: ${output}`);
        noTemporaryFiles();
        keepsOld();
        rmSync(join(folder, tool));
      }
      // One that writes everything, and fails after that.
      writeFileSync(join(folder, 'tr'), '#!/bin/sh\n/usr/bin/tr "$@"\nexit 2\n', { mode: 0o755 });
      await refuses(/list of files is not valid/, { env: { PATH: `${folder}:${net}:${stubs}:${SYSTEM}` } });
      keepsOld();
    });

    it('every list without the signature of the owner', async () => {
      await refuses(/does not have a valid signature/, { text: original });
    });

    it('to go on without a connection', async () => {
      await installOld();
      await refuses(/Cannot reach GitHub/, { env: { TEST_PORT: '1' } });
      keepsOld();
    });

    // Some versions of curl say this for a file that GitHub does not have.
    it('a missing file, also when the connection was lost after the answer', async () => {
      const folder = join(home, 'lost');
      mkdirSync(folder);
      writeFileSync(
        join(folder, 'curl'),
        `#!/bin/sh\ncase "$*" in */appliance-install-*) printf 404; exit 56 ;; esac\nexec '${net}/curl' "$@"\n`,
        { mode: 0o755 }
      );
      await refuses(/still being published/, { env: { PATH: `${folder}:${stubs}:${SYSTEM}` } });
    });

    it('to go on when the disk is full', async () => {
      await installOld();
      // A limit for the size of a file gives curl the same kind of error.
      release.publish(NEW, part, [[file, Buffer.alloc(3_000_000)]]);
      await refuses(/disk may be full/, { before: "trap '' XFSZ; ulimit -f 1000" });
      keepsOld();
    });

    it('to go on after Ctrl+C', async () => {
      await installOld();
      let reached;
      const downloading = new Promise((resolve) => (reached = resolve));
      release.files[`v${NEW}/${file}`] = (_request, response) => {
        response.writeHead(200, { 'content-length': 1000 });
        response.write('a part', reached);
      };
      const { child, result } = start();
      await downloading;
      process.kill(-child.pid, 'SIGINT');
      assert.notEqual((await result).code, 0);
      noTemporaryFiles();
      keepsOld();
    });

    it('a command that is not from this installer', async () => {
      const other = join(home, 'other');
      writeFileSync(other, '#!/bin/sh\n', { mode: 0o755 });
      mkdirSync(binDir, { recursive: true });
      for (const place of [
        () => cpSync(other, commandFile),
        () => symlinkSync(other, commandFile),
        () => symlinkSync('missing', commandFile),
        () => mkdirSync(commandFile),
      ]) {
        rmSync(commandFile, { recursive: true, force: true });
        place();
        await refuses(/is not from this installer/);
      }
      assert.deepEqual(release.requests, []);
    });

    it('to run twice at the same time in the same place', async () => {
      await installOld();
      let answer;
      const reached = new Promise((resolve) => {
        release.files[`v${NEW}/${file}`] = (_request, response) => {
          answer = () => response.end(builds[NEW]);
          resolve();
        };
      });
      const first = start().result;
      await reached;
      const second = await run();
      assert.match(second.output, /Another installation is running[^]*Nothing was changed/);
      assert.equal(second.code, 1);
      answer();
      const { code, output } = await first;
      assert.equal(code, 0, output);
      noTemporaryFiles();
      assert.equal(installedVersion(), `v${NEW}`);
    });

    it('to go on without openssl', async () => {
      const tools = join(home, 'tools');
      mkdirSync(tools);
      for (const name of ['uname', 'id', 'sysctl', 'sw_vers', 'awk', 'tar']) {
        const folder = SYSTEM.split(':').find((folder) => existsSync(join(folder, name)));
        if (folder) symlinkSync(join(folder, name), join(tools, name));
      }
      await refuses(/The program openssl is missing/, { shell: '/bin/sh', env: { PATH: `${net}:${tools}` } });
      assert.deepEqual(release.requests, []);
    });
  });

  describe('the PATH', () => {
    const line = 'export PATH="$HOME/.local/bin:$PATH"';

    it('gets one line in the shell file, which is shown', async () => {
      writeFileSync(shellFile(), 'alias a=b');
      const output = await install();
      assert(output.includes(line) && output.includes(shellFile()), output);
      const text = readFileSync(shellFile(), 'utf8');
      assert.equal(text, `alias a=b\n${line} # added by the Appliance installer\n`);
      await install({ env: { APPLIANCE_VERSION: OLD } });
      assert.equal(readFileSync(shellFile(), 'utf8'), text);
      const found = command('sh', ['-c', `. "${shellFile()}"; command -v appliance`], {
        env: { HOME: home, PATH: '/usr/bin:/bin' },
      });
      assert.equal(found.trim(), commandFile);
    });

    it('does not get a line when it has the folder', async () => {
      await install({ env: { PATH: `${net}:${stubs}:${SYSTEM}:${binDir}` } });
      assert(!existsSync(shellFile()));
    });

    it('does not get a line with APPLIANCE_NO_PATH, but the user sees it', async () => {
      const output = await install({ env: { APPLIANCE_NO_PATH: '1' } });
      assert(output.includes(`Add this line to ${shellFile()}`) && output.includes(line), output);
      assert(!output.includes('new terminal window'), output);
      assert(!existsSync(shellFile()));
    });

    it('uses the file of each shell', async () => {
      writeFileSync(join(home, '.profile'), '');
      for (const [shell, name, text] of [
        ['/bin/bash', mac ? '.profile' : '.bashrc', line],
        ['/usr/bin/fish', '.config/fish/conf.d/appliance.fish', 'set -gx PATH "$HOME/.local/bin" $PATH'],
        ['/bin/dash', '.profile', line],
      ]) {
        await install({ env: { SHELL: shell } });
        assert(readFileSync(join(home, name), 'utf8').includes(text), name);
      }
    });

    it('shows the line when the shell file cannot be changed', async () => {
      mkdirSync(shellFile());
      const output = await install();
      assert(output.includes('could not be changed') && output.includes(line), output);
    });

    it('names another command that comes first', async () => {
      const other = join(home, 'first');
      mkdirSync(other);
      writeFileSync(join(other, 'appliance'), '#!/bin/sh\n', { mode: 0o755 });
      const output = await install({ env: { PATH: `${other}:${net}:${stubs}:${SYSTEM}:${binDir}` } });
      assert(output.includes(`is first in your PATH: ${join(other, 'appliance')}`), output);
    });

    it('refuses a folder that would change the meaning of the line', async () => {
      for (const folder of ['/tmp/$(touch x)', '/tmp/a:b', '/tmp/`x`', '/tmp/"x']) {
        await refuses(/cannot be used in PATH/, { env: { APPLIANCE_BIN_DIR: folder } });
      }
      await refuses(/must be a full path/, { env: { APPLIANCE_BIN_DIR: 'bin' } });
    });
  });

  describe('on macOS', { skip: !mac }, () => {
    it('refuses an app that is not signed by Lab255', async () => {
      await installOld();
      await refuses(/does not have a valid signature/, { genuine: false });
      keepsOld();
    });

    it('refuses an app of another version', async () => {
      release.publish(NEW, part, [[file, builds[OLD]]]);
      await refuses(/is not version 9\.8\.7/);
      assert(!existsSync(app));
    });

    it('does not close an app that is open', async () => {
      await installOld();
      const open = spawn(join(app, 'Contents/MacOS/appliance-desktop'));
      try {
        await new Promise((resolve) => open.once('spawn', resolve));
        release.requests.length = 0;
        await refuses(/Appliance is open/);
        assert(!release.requests.some((request) => request.includes('/download/')));
        assert.equal(open.exitCode, null);
        keepsOld();
      } finally {
        open.kill();
        await new Promise((resolve) => ((open.exitCode ?? open.signalCode) ? resolve() : open.once('exit', resolve)));
      }
      await install();
      assert.equal(installedVersion(), `v${NEW}`);
    });

    it('refuses an app that is only a link', async () => {
      mkdirSync(appDir);
      symlinkSync('/nowhere', app);
      await refuses(/is a link/);
    });

    /** A `mv` that runs some lines first, with `$1` as the thing to move. */
    function withMove(lines) {
      const folder = join(home, 'stubs');
      mkdirSync(folder);
      writeFileSync(join(folder, 'mv'), `#!/bin/sh\n${lines}\nexec /bin/mv "$@"\n`, { mode: 0o755 });
      return { env: { PATH: `${folder}:${net}:${stubs}:${SYSTEM}` } };
    }

    it('puts the old app back when the new one cannot be moved', async () => {
      await installOld();
      const { code, output } = await run(withMove('case $1 in */new/*) exit 1 ;; esac'));
      assert.match(output, /could not be moved[^]*previous app is back in its place/);
      assert.equal(code, 1);
      noTemporaryFiles();
      keepsOld();
    });

    it('keeps the old app and says where, when it cannot be put back', async () => {
      await installOld();
      const kept = join(appDir, '.appliance-install/old/Appliance.app');
      const { code, output } = await run(withMove('case $1 in */new/* | */old/*) exit 1 ;; esac'));
      assert(output.includes(`could not be put back. It is here: ${kept}`), output);
      assert(!output.includes('Nothing was changed'), output);
      assert.equal(code, 1);
      assert.equal(command(join(kept, 'Contents/MacOS/appliance'), ['--version']).trim(), `v${OLD}`);
      await restoresByHand(kept);
    });

    /** The next run keeps the previous app, and says how to get it back. */
    async function restoresByHand(kept) {
      const { code, output } = await run();
      assert.equal(code, 1);
      assert(output.includes(`Do not delete ${appDir}/.appliance-install: your previous app is in it.`), output);
      const [, restore] = /put the app back with this command:\n {2}(mv .*)\n/.exec(output);
      command('sh', ['-c', restore]);
      keepsOld();
      assert.match((await run()).output, /look into this folder, move what you need/);
      rmSync(join(appDir, '.appliance-install'), { recursive: true });
      assert(!existsSync(kept));
      await install();
      assert.equal(installedVersion(), `v${NEW}`);
    }

    it('says how to get the old app back after it was killed between the two moves', async () => {
      await installOld();
      const { child, result } = start(withMove('case $1 in */Apps/Appliance.app) /bin/mv "$@"; kill -9 $PPID ;; esac'));
      await result;
      assert.equal(child.signalCode, 'SIGKILL');
      assert(!existsSync(app));
      await restoresByHand(join(appDir, '.appliance-install/old/Appliance.app'));
    });

    it('shows a command that works for every folder', async () => {
      const folder = join(home, `Apps $2026 "it's" \\n \`id\``);
      makeApp(join(folder, '.appliance-install/old/Appliance.app'), OLD, join(root, `program-${OLD}`));
      const { output } = await run({ env: { APPLIANCE_APP_DIR: folder } });
      command('sh', ['-c', /^ {2}(mv .*)$/m.exec(output)[1]]);
      assert(existsSync(join(folder, 'Appliance.app/Contents/Info.plist')), output);
    });

    it('keeps the old app after it was killed when the new one was in its place', async () => {
      await installOld();
      await run(withMove('case $1 in */new/*) /bin/mv "$@"; kill -9 $PPID ;; esac'));
      const kept = join(appDir, '.appliance-install/old/Appliance.app');
      const { output } = await run();
      assert(output.includes(`Your previous app is still here: ${kept}.`), output);
      assert.match(output, /check that .* works\. Only then delete/);
      assert(existsSync(kept));
    });

    it('goes back to the folder where an app is, or was before it was cut off', async () => {
      // Never the real /Applications.
      const shared = join(home, 'Shared');
      const text = source.replaceAll(/(?<=[ =])\/Applications(?=[ ;/\n])/g, `"${shared}"`);
      assert(!/[ =]\/Applications/.test(text.replaceAll(/^ *#.*$/gm, '')));
      const env = { APPLIANCE_APP_DIR: '' };
      for (const [folder, name] of [
        [shared, 'Appliance.app'],
        [join(home, 'Applications'), 'Appliance.app'],
        [join(home, 'Applications'), '.appliance-install/old/Appliance.app'],
        [shared, '.appliance-install/old/Appliance.app'],
      ]) {
        rmSync(shared, { recursive: true, force: true });
        rmSync(join(home, 'Applications'), { recursive: true, force: true });
        mkdirSync(shared);
        makeApp(join(folder, name), NEW, join(root, `program-${NEW}`));
        const { output } = await run({ text, env });
        const expected = name === 'Appliance.app' ? 'is already installed in' : 'Do not delete';
        assert(output.includes(`${expected} ${folder}`), output);
      }
    });

    it('moves nothing into an app that another program puts there', async () => {
      await installOld();
      const { code, output } = await run(
        withMove(`case $1 in */Apps/Appliance.app) /bin/mv "$@"; mkdir "$1"; exit 0 ;; esac`)
      );
      assert(output.includes('could not be put back. It is here: '), output);
      assert.equal(code, 1);
      assert.deepEqual(readdirSync(app), []);
    });

    it('refuses to replace something that is not the Appliance app', async () => {
      mkdirSync(appDir);
      for (const place of [
        () => writeFileSync(app, 'a file'),
        () => mkdirSync(app),
        () => {
          makeApp(app, OLD, join(root, `program-${OLD}`));
          const info = join(app, 'Contents/Info.plist');
          writeFileSync(info, readFileSync(info, 'utf8').replace('sh.appliance.desktop', 'com.example.other'));
        },
      ]) {
        rmSync(app, { recursive: true, force: true });
        place();
        const { ino } = lstatSync(app);
        await refuses(/is not the Appliance app of Lab255/);
        assert.equal(lstatSync(app).ino, ino);
      }
      assert(!release.requests.some((request) => request.includes('/download/')));
    });
  });

  describe('on Linux', { skip: mac }, () => {
    it('refuses a receipt that it did not write', async () => {
      const receipt = join(binDir, '.appliance.sha256');
      const sum = 'a'.repeat(64);
      const places = [
        () => writeFileSync(receipt, 'my notes\n'),
        () => writeFileSync(receipt, ''),
        () => writeFileSync(receipt, `${sum}  appliance\n`),
        () => writeFileSync(receipt, `appliance-install-receipt-v1\n${sum}  appliance\nmy notes\n`),
        () => writeFileSync(receipt, 'appliance-install-receipt-v1\n'),
        () => writeFileSync(receipt, `appliance-install-receipt-v1\n`.repeat(2)),
        () => writeFileSync(receipt, `appliance-install-receipt-v1\n${`${sum}  appliance\n`.repeat(3)}`),
        () => writeFileSync(receipt, `appliance-install-receipt-v1\n${'g'.repeat(64)}  appliance\n`),
        () => mkdirSync(receipt),
        () => symlinkSync(join(home, 'elsewhere'), receipt),
      ];
      const look = () => {
        const info = lstatSync(receipt);
        return [info.ino, info.isFile() ? readFileSync(receipt, 'utf8') : info.isDirectory() && readdirSync(receipt)];
      };
      for (const place of places) {
        rmSync(binDir, { recursive: true, force: true });
        mkdirSync(binDir, { recursive: true });
        place();
        const before = look();
        release.requests.length = 0;
        await refuses(/\.appliance\.sha256 already exists, and it is not from this installer/);
        assert.deepEqual(look(), before);
        assert.deepEqual(readdirSync(binDir), ['.appliance.sha256']);
        assert.deepEqual(release.requests, []);
      }
      // The same during the download.
      for (const place of places) {
        rmSync(binDir, { recursive: true, force: true });
        let before;
        release.files[`v${NEW}/${file}`] = (_request, response) => {
          place();
          before = look();
          response.end(builds[NEW]);
        };
        await refuses(/\.appliance\.sha256 already exists, and it is not from this installer/);
        assert.deepEqual(look(), before);
        assert(!existsSync(commandFile));
      }
    });

    it('installs again when only its receipt is left', async () => {
      await installOld();
      rmSync(commandFile);
      await install();
      assert.equal(installedVersion(), `v${NEW}`);
    });

    it('refuses a program that does not start here', async () => {
      await installOld();
      release.publish(NEW, part, [[file, 'not a program']]);
      await refuses(/does not run on this computer/);
      keepsOld();
    });

    it('refuses a program that it did not install, or that was changed since', async () => {
      const other = join(root, `program-${OLD}`);
      mkdirSync(binDir, { recursive: true });
      cpSync(other, commandFile);
      await refuses(/is not from this installer, or it was changed/);
      assert.deepEqual(readFileSync(commandFile), readFileSync(other));
      rmSync(commandFile);
      await install();
      cpSync(other, commandFile);
      await refuses(/is not from this installer, or it was changed/);
      assert.deepEqual(readFileSync(commandFile), readFileSync(other));
    });

    it('refuses a program that another one puts there during the download', async () => {
      await installOld();
      release.files[`v${NEW}/${file}`] = (_request, response) => {
        writeFileSync(commandFile, 'another program');
        response.end(builds[NEW]);
      };
      await refuses(/is not from this installer, or it was changed/);
      assert.equal(readFileSync(commandFile, 'utf8'), 'another program');
    });

    it('updates after it was stopped just before the program was replaced', async () => {
      await installOld();
      const folder = join(home, 'stubs');
      mkdirSync(folder);
      writeFileSync(join(folder, 'mv'), `#!/bin/sh\ncase $2 in */appliance-*) exit 1 ;; esac\nexec /bin/mv "$@"\n`, {
        mode: 0o755,
      });
      const output = await refuses(/could not be moved to/, { env: { PATH: `${folder}:${net}:${SYSTEM}` } });
      assert(!output.includes('Nothing was changed'), output);
      keepsOld();
      await install();
      assert.equal(installedVersion(), `v${NEW}`);
    });

    it('makes the program executable again', async () => {
      await install();
      chmodSync(commandFile, 0o644);
      assert.match(await install(), /already installed/);
      assert.equal(installedVersion(), `v${NEW}`);
    });
  });

  describe('stops where Appliance does not run, before it changes or asks anything', () => {
    const DARWIN = { uname: 'case $1 in -s) echo Darwin ;; -m) echo arm64 ;; esac', id: 'echo 501' };
    const cases = [
      [
        'macOS 12',
        { ...DARWIN, sw_vers: 'echo 12.7.6' },
        'Appliance needs macOS 13 or later, but this Mac has macOS 12.7.6. Update macOS and run this again, or use a newer Mac. Nothing was changed.',
      ],
      [
        'macOS 10',
        { ...DARWIN, sw_vers: 'echo 10.15.7' },
        'Appliance needs macOS 13 or later, but this Mac has macOS 10.15.7. Update macOS and run this again, or use a newer Mac. Nothing was changed.',
      ],
      [
        'another system',
        { uname: 'case $1 in -s) echo FreeBSD ;; -m) echo amd64 ;; esac' },
        'Appliance does not support FreeBSD. Use a computer with macOS, Windows 11 or Linux. Nothing was changed.',
      ],
      [
        'another processor',
        { uname: 'case $1 in -s) echo Linux ;; -m) echo armv7l ;; esac' },
        'Appliance does not support this processor: armv7l. Use a computer with a 64-bit Intel, AMD or ARM processor. Nothing was changed.',
      ],
      [
        'a shell on Windows',
        { uname: 'case $1 in -s) echo MINGW64_NT-10.0-26100 ;; -m) echo x86_64 ;; esac' },
        'This script is for macOS and Linux. On Windows, open PowerShell and run this command: irm https://appliance.sh/install.ps1 | iex',
      ],
    ];
    for (const [what, programs, message] of cases) {
      it(what, async () => {
        const folder = join(root, `system ${number}`);
        mkdirSync(folder);
        for (const [name, text] of Object.entries(programs)) {
          writeFileSync(join(folder, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
        }
        const { code, output } = await run({ env: { PATH: `${folder}:${SYSTEM}` } });
        assert.equal(output, `Error: ${message}\n`);
        assert.equal(code, 1);
        assert.deepEqual(readdirSync(home), ['.curlrc']);
        assert.deepEqual(release.requests, []);
      });
    }

    const docker = !mac && spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
    it('Alpine Linux', { skip: !docker && 'needs Docker on Linux' }, () => {
      const run = spawnSync('docker', ['run', '--rm', '-i', '--network=none', 'alpine', 'sh'], {
        input: source,
        encoding: 'utf8',
      });
      assert.equal(
        run.stderr.split('\n').at(-2),
        'Error: Appliance does not support Alpine Linux and other systems without glibc. Use Debian, Ubuntu or Fedora, for example in a container. Nothing was changed.'
      );
      assert.equal(run.status, 1);
    });
  });

  it('refuses sudo', async () => {
    const folder = join(home, 'root');
    mkdirSync(folder);
    writeFileSync(join(folder, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
    await refuses(/without sudo/, {
      env: { SUDO_USER: 'somebody', PATH: `${folder}:${SYSTEM}` },
    });
    assert.deepEqual(release.requests, []);
  });
});
