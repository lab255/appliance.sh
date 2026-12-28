// Runs the install scripts with the real files of published versions, in the
// places that they use for everybody. Only for a test machine:
//   APPLIANCE_TEST_REAL=1 node --test scripts/install/install-real.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { command, sha256, startFakeRelease } from './fake-release.mjs';

const OLD = '1.68.1';
const NEW = '1.69.1';
const REAL = process.env.APPLIANCE_TEST_REAL === '1';
const folder = import.meta.dirname;

describe('with the real files on macOS', { skip: !REAL || process.platform !== 'darwin' }, () => {
  const install = (version) =>
    command('sh', [], {
      input: readFileSync(join(folder, 'install.sh')),
      env: { ...process.env, APPLIANCE_VERSION: version },
    });
  const app = '/Applications/Appliance.app';
  const program = join(homedir(), '.local/bin/appliance');

  it('installs the app and the command, updates them, and then changes nothing', () => {
    assert(!existsSync(app), 'This machine has the app already.');
    for (const version of [OLD, NEW]) {
      assert.match(install(version), new RegExp(`Installed Appliance ${version.replaceAll('.', '\\.')}`));
      assert.equal(command(program, ['--version']).trim(), `v${version}`);
      command('spctl', ['-a', '-t', 'exec', app]);
    }
    assert.match(install(NEW), /already installed/);
  });
});

describe('with the real files on Linux', { skip: !REAL || process.platform !== 'linux' }, () => {
  const name = `appliance-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-gnu`;
  const program = join(homedir(), '.local/bin/appliance');
  const run = (env) =>
    spawnSync('sh', {
      input: readFileSync(join(folder, 'install.sh')),
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });

  it('refuses a published version that has no checksums', () => {
    const { status, stderr } = run({ APPLIANCE_VERSION: NEW });
    assert.match(stderr, /does not have the file checksums-cli\.txt/);
    assert.equal(status, 1);
    assert(!existsSync(program));
  });

  // These versions have no checksums, so the test adds them.
  it('installs the published programs and updates them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'install-real-'));
    const release = await startFakeRelease(root);
    try {
      for (const version of [OLD, NEW]) {
        const url = `https://github.com/lab255/appliance.sh/releases/download/v${version}/${name}`;
        const response = await fetch(url);
        assert.equal(response.status, 200, url);
        const content = Buffer.from(await response.arrayBuffer());
        release.files[`v${version}/${name}`] = content;
        release.files[`v${version}/checksums-cli.txt`] = `${sha256(content)}  ${name}\n`;
      }
      writeFileSync(
        join(root, '.curlrc'),
        `connect-to = "github.com:443:127.0.0.1:${release.port}"\ncacert = "${release.certificate}"\n`
      );
      for (const [version, message] of [
        [OLD, /Installed the appliance command 1\.68\.1/],
        [NEW, /Installed the appliance command 1\.69\.1/],
        [NEW, /already installed/],
      ]) {
        release.latest = version;
        assert.match(await start(root), message);
        assert.equal(command(program, ['--version']).trim(), `v${version}`);
      }
    } finally {
      release.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Not spawnSync: the release is in this process.
  async function start(curlHome) {
    const { promisify } = await import('node:util');
    const { execFile } = await import('node:child_process');
    const child = promisify(execFile)('sh', [join(folder, 'install.sh')], {
      env: { ...process.env, CURL_HOME: curlHome },
    });
    return (await child).stdout;
  }
});

describe('with the real files on Windows', { skip: !REAL || process.platform !== 'win32' }, () => {
  const target = join(process.env.LOCALAPPDATA ?? '', 'Appliance');
  const install = (shell, version) =>
    command(
      shell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(folder, 'install.ps1')],
      {
        env: { ...process.env, APPLIANCE_VERSION: version },
      }
    );

  it('installs the app and the command, updates them, and then changes nothing', () => {
    assert(!existsSync(target), 'This machine has the app already.');
    try {
      assert.match(install('powershell.exe', OLD), /Installed Appliance 1\.68\.1/);
      assert.equal(command(join(target, 'appliance.exe'), ['--version']).trim(), `v${OLD}`);
      assert.match(install('pwsh.exe', NEW), /Installed Appliance 1\.69\.1/);
      assert.equal(command(join(target, 'appliance.exe'), ['--version']).trim(), `v${NEW}`);
      assert.match(install('powershell.exe', NEW), /already installed/);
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
