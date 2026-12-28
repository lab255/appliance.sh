// Runs the install scripts with the real files of published versions, in the
// places that they use for everybody. Only for a test machine:
//   APPLIANCE_TEST_REAL=1 node --test scripts/install/install-real.test.mjs
//
// These versions have no signed list. So a release on this computer has their real
// files, and a list that the test signs. The scripts get the key of the test, and a
// minimum that allows these versions; everything else in them is the same.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  command,
  powershellCurl,
  powershellKeys,
  shellCurl,
  shellKeys,
  startFakeRelease,
  withLines,
} from './fake-release.mjs';

const OLD = '1.68.1';
const NEW = '1.69.1';
const REAL = process.env.APPLIANCE_TEST_REAL === '1';
const system = process.platform;
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const [part, name] = {
  darwin: ['desktop', `Appliance_${arch}.app.tar.gz`],
  linux: ['cli', `appliance-${arch}-unknown-linux-gnu`],
  win32: ['desktop', 'Appliance_x86_64-setup.exe'],
}[system];
const original = readFileSync(join(import.meta.dirname, system === 'win32' ? 'install.ps1' : 'install.sh'), 'utf8');
const minimum = (version) => ({ 'minimum=': `minimum=${version}` });

let root;
let release;

before(async () => {
  if (!REAL) return;
  root = mkdtempSync(join(tmpdir(), 'install-real-'));
  release = await startFakeRelease(root);
  await Promise.all(
    [OLD, NEW].map(async (version) => {
      const url = `https://github.com/lab255/appliance.sh/releases/download/v${version}/${name}`;
      const response = await fetch(url);
      assert.equal(response.status, 200, url);
      release.publish(version, part, [[name, Buffer.from(await response.arrayBuffer())]]);
    })
  );
  if (system !== 'win32') {
    mkdirSync(join(root, 'net'));
    shellCurl(join(root, 'net'), release);
  }
});
after(() => {
  if (!REAL) return;
  release.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Not spawnSync: the release is in this process. */
function run(program, args, { input, env }) {
  const child = spawn(program, args, {
    env: { ...process.env, ...env },
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  child.stdin?.end(input);
  return new Promise((resolve) => {
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
}

const shell = (text, env = {}) => run('sh', [], { input: text, env });

async function installShell(latest) {
  release.latest = latest;
  const text = withLines(original, { ...shellKeys(release.key.publicKey), ...minimum(OLD) });
  const { code, output } = await shell(text, { PATH: `${join(root, 'net')}:${process.env.PATH}` });
  assert.equal(code, 0, output);
  return output;
}

const installed = (version) => new RegExp(`Installed .*${version.replaceAll('.', '\\.')}`);

describe('with the real GitHub', { skip: !REAL || system === 'win32' }, () => {
  it('finds the latest version', async () => {
    const { code, output } = await shell(withLines(original, minimum('999.0.0')));
    assert.match(output, /GitHub shows \d+\.\d+\.\d+ as the latest version, but this script needs 999\.0\.0/);
    assert.equal(code, 1);
  });

  it('refuses a published version without a signed list', async () => {
    const { code, output } = await shell(withLines(original, minimum(NEW)), { APPLIANCE_VERSION: NEW });
    assert.match(output, new RegExp(`does not have the file appliance-install-${part}\\.txt`));
    assert.equal(code, 1);
  });
});

describe('with the real files on macOS', { skip: !REAL || system !== 'darwin' }, () => {
  const app = '/Applications/Appliance.app';
  const program = join(homedir(), '.local/bin/appliance');

  it('installs the app and the command, updates them, and then changes nothing', async () => {
    assert(!existsSync(app), 'This machine has the app already.');
    for (const version of [OLD, NEW]) {
      assert.match(await installShell(version), installed(version));
      assert.equal(command(program, ['--version']).trim(), `v${version}`);
      command('spctl', ['-a', '-t', 'exec', app]);
    }
    assert.match(await installShell(NEW), /already installed/);
  });
});

describe('with the real files on Linux', { skip: !REAL || system !== 'linux' }, () => {
  const program = join(homedir(), '.local/bin/appliance');

  it('installs the program, updates it, and then changes nothing', async () => {
    assert(!existsSync(program), 'This machine has the program already.');
    for (const version of [OLD, NEW]) {
      assert.match(await installShell(version), installed(version));
      assert.equal(command(program, ['--version']).trim(), `v${version}`);
    }
    assert.match(await installShell(NEW), /already installed/);
  });
});

describe('with the real files on Windows', { skip: !REAL || system !== 'win32' }, () => {
  const target = join(process.env.LOCALAPPDATA ?? '', 'Appliance');
  const start = (program, lines, mocks, env) =>
    run(
      program,
      [
        ...['-NoProfile', '-NonInteractive', '-Command'],
        `${mocks}\nInvoke-Expression ([IO.File]::ReadAllText($env:TEST_SCRIPT))`,
      ],
      { env: { ...env, TEST_SCRIPT: save(withLines(original, lines)) } }
    );
  function save(text) {
    const path = join(root, 'install.ps1');
    writeFileSync(path, text);
    return path;
  }
  async function install(program, version) {
    release.latest = version;
    const lines = { ...powershellKeys(release.key.publicKey), '  $minimum = ': `  $minimum = '${OLD}'` };
    const { code, output } = await start(program, lines, powershellCurl(release), {});
    assert.equal(code, 0, output);
    return output;
  }

  for (const program of ['powershell.exe', 'pwsh.exe']) {
    it(`uses the real GitHub in ${program}`, async () => {
      const newest = await start(program, { '  $minimum = ': "  $minimum = '999.0.0'" }, '', {});
      assert.match(newest.output, /GitHub shows \d+\.\d+\.\d+ as the latest version, but this script needs 999\.0\.0/);
      assert.equal(newest.code, 1);
      const old = await start(program, { '  $minimum = ': `  $minimum = '${NEW}'` }, '', { APPLIANCE_VERSION: NEW });
      assert.match(old.output, /does not have the file appliance-install-desktop\.txt/);
      assert.equal(old.code, 1);
    });
  }

  it('installs the app and the command, updates them, and then changes nothing', async () => {
    assert(!existsSync(target), 'This machine has the app already.');
    try {
      assert.match(await install('powershell.exe', OLD), installed(OLD));
      assert.equal(command(join(target, 'appliance.exe'), ['--version']).trim(), `v${OLD}`);
      assert.match(await install('pwsh.exe', NEW), installed(NEW));
      assert.equal(command(join(target, 'appliance.exe'), ['--version']).trim(), `v${NEW}`);
      assert.match(await install('powershell.exe', NEW), /already installed/);
      // A new window finds the command.
      const path = command('powershell.exe', [
        ...['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('Path', 'User')"],
      ]);
      assert.equal(path.split(';').filter((entry) => entry.trim() === target).length, 1);
    } finally {
      const uninstall = join(target, 'uninstall.exe');
      if (existsSync(uninstall)) spawnSync(uninstall, ['/S']);
    }
  });
});
