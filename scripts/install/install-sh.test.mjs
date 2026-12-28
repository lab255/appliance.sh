// Runs install.sh against a release on this computer. The script has no switch
// for tests: a .curlrc in the test's own home folder sends curl here.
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
import { command, sha256, startFakeRelease } from './fake-release.mjs';

const script = join(import.meta.dirname, 'install.sh');
const source = readFileSync(script, 'utf8');
const mac = process.platform === 'darwin';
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
let checksums;
let stubs;
const builds = {};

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
  checksums = mac ? `checksums-${arch}.txt` : 'checksums-cli.txt';
  // The test can't sign as Lab255. The real app is tested in install-real.sh,
  // and that a wrong signature is refused is tested here without this.
  stubs = join(root, 'stubs');
  mkdirSync(stubs);
  writeFileSync(join(stubs, 'codesign'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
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
  writeFileSync(
    join(home, '.curlrc'),
    `connect-to = "github.com:443:127.0.0.1:${release.port}"\ncacert = "${release.certificate}"\n`
  );
  release.latest = NEW;
  release.requests.length = 0;
  release.files = {};
  for (const version of [OLD, NEW]) {
    release.files[`v${version}/${file}`] = builds[version];
    release.files[`v${version}/${checksums}`] = `${'0'.repeat(64)}  other\n${sha256(builds[version])}  ${
      mac ? './' : ''
    }${file}\n`;
  }
});

function start({ text = source, env = {}, genuine = true, shell = 'sh', before = '' } = {}) {
  const path = `${genuine ? `${stubs}:` : ''}/usr/bin:/bin:/usr/sbin:/sbin`;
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

  it('asks only for the version, the checksums and the file', async () => {
    await install();
    const base = '/lab255/appliance.sh/releases';
    assert.deepEqual(release.requests, [
      `HEAD ${base}/latest`,
      `HEAD ${base}/tag/v${NEW}`,
      ...[checksums, file].flatMap((name) => [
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
      ['a file with a wrong checksum', /wrong checksum/, () => (release.files[`v${NEW}/${file}`] = 'another file')],
      [
        'a release without this checksum',
        /no valid checksum/,
        () => (release.files[`v${NEW}/${checksums}`] = 'x  y\n'),
      ],
      [
        'a list with two checksums for the file',
        /no valid checksum/,
        () => (release.files[`v${NEW}/${checksums}`] += `${'1'.repeat(64)}  ${file}\n`),
      ],
      ['a release that is not complete yet', /still being published/, () => delete release.files[`v${NEW}/${file}`]],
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

    it('a version that does not exist', async () => {
      await installOld();
      await refuses(/Version 1\.2\.3 does not have the file/, { env: { APPLIANCE_VERSION: '1.2.3' } });
      keepsOld();
    });

    it('a version that is not a version', async () => {
      for (const version of ['latest', '../../x', '1.2.3/../x', '1.2']) {
        await refuses(/must be a version/, { env: { APPLIANCE_VERSION: version } });
      }
      assert.deepEqual(release.requests, []);
    });

    it('to go on without a connection', async () => {
      await installOld();
      writeFileSync(join(home, '.curlrc'), 'connect-to = "github.com:443:127.0.0.1:1"\n');
      await refuses(/Cannot reach GitHub/);
      keepsOld();
    });

    it('to go on when the disk is full', async () => {
      await installOld();
      // A limit for the size of a file gives curl the same kind of error.
      release.files[`v${NEW}/${file}`] = Buffer.alloc(3_000_000);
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
      await install({ env: { PATH: `${stubs}:/usr/bin:/bin:/usr/sbin:/sbin:${binDir}` } });
      assert(!existsSync(shellFile()));
    });

    it('does not get a line with APPLIANCE_NO_PATH, but the user sees it', async () => {
      assert((await install({ env: { APPLIANCE_NO_PATH: '1' } })).includes(line));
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
      const output = await install({ env: { PATH: `${other}:${stubs}:/usr/bin:/bin:/usr/sbin:/sbin:${binDir}` } });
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
      release.files[`v${NEW}/${file}`] = builds[OLD];
      release.files[`v${NEW}/${checksums}`] = `${sha256(builds[OLD])}  ./${file}\n`;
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

    it('puts the old app back when the new one cannot be moved', async () => {
      await installOld();
      const broken = join(home, 'stubs');
      mkdirSync(broken);
      // Fails only for the new app.
      writeFileSync(join(broken, 'mv'), '#!/bin/sh\ncase $1 in */new/*) exit 1 ;; esac\nexec /bin/mv "$@"\n');
      chmodSync(join(broken, 'mv'), 0o755);
      await refuses(/Cannot write to/, { env: { PATH: `${broken}:${stubs}:/usr/bin:/bin:/usr/sbin:/sbin` } });
      keepsOld();
    });
  });

  describe('on Linux', { skip: mac }, () => {
    it('refuses a program that does not start here', async () => {
      await installOld();
      release.files[`v${NEW}/${file}`] = 'not a program';
      release.files[`v${NEW}/${checksums}`] = `${sha256('not a program')}  ${file}\n`;
      await refuses(/does not run on this computer/);
      keepsOld();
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
        'This script is for macOS and Linux. On Windows, open PowerShell and run this command: irm https://github.com/lab255/appliance.sh/releases/latest/download/install.ps1 | iex',
      ],
    ];
    for (const [what, programs, message] of cases) {
      it(what, async () => {
        const folder = join(root, `system ${number}`);
        mkdirSync(folder);
        for (const [name, text] of Object.entries(programs)) {
          writeFileSync(join(folder, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
        }
        const { code, output } = await run({ env: { PATH: `${folder}:/usr/bin:/bin:/usr/sbin:/sbin` } });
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
      env: { SUDO_USER: 'somebody', PATH: `${folder}:/usr/bin:/bin:/usr/sbin:/sbin` },
    });
    assert.deepEqual(release.requests, []);
  });
});
