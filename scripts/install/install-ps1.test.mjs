// Runs install.ps1 in Windows PowerShell 5.1 and in PowerShell 7, against a
// release on this computer. The script has no switch for tests: CURL_HOME has a
// .curlrc that sends curl here, and functions of the test take the place of the
// commands that check the signature and start the installer.
// Changes the PATH of the user and puts it back, so run it only on a test machine.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { command, sha256, startFakeRelease } from './fake-release.mjs';

const source = readFileSync(join(import.meta.dirname, 'install.ps1'), 'utf8');
const NEW = '9.8.7';
const OLD = '9.8.6';
const file = 'Appliance_x86_64-setup.exe';
const checksums = 'checksums-windows-x86_64.txt';

const SIGNATURE = (subject, status = 'Valid') => `
  function Get-AuthenticodeSignature($LiteralPath) {
    [pscustomobject]@{ Status = '${status}'; SignerCertificate = [pscustomobject]@{ Subject = '${subject}' } }
  }`;
const LAB255 = SIGNATURE('CN=Lab255 Private Limited, O=Lab255 Private Limited, L=Singapore, S=Singapore, C=SG');
const INSTALLER = `
  function Start-Process($FilePath, $ArgumentList, [switch] $Wait, [switch] $PassThru) {
    if ($ArgumentList -ne '/S' -or -not $Wait) { throw 'The installer must run silently.' }
    $target = Join-Path $env:LOCALAPPDATA 'Appliance'
    $null = New-Item -ItemType Directory -Force $target
    Copy-Item -LiteralPath $FilePath (Join-Path $target 'installed.txt')
    Copy-Item "$env:SystemRoot\\System32\\where.exe" (Join-Path $target 'appliance.exe')
    [pscustomobject]@{ ExitCode = 0 }
  }`;

const userPath = (value) =>
  command('powershell.exe', [
    ...['-NoProfile', '-NonInteractive', '-Command'],
    value === undefined
      ? "[Console]::Write((Get-Item HKCU:\\Environment).GetValue('Path', '', 'DoNotExpandEnvironmentNames'))"
      : `Set-ItemProperty HKCU:\\Environment Path '${value.replaceAll("'", "''")}' -Type ExpandString`,
  ]);

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  describe(`install.ps1 in ${shell}`, { skip: process.platform !== 'win32' }, () => {
    let root;
    let release;
    let scripts;
    let text;
    let number = 0;
    let home;
    let folder;
    let originalPath;

    before(async () => {
      originalPath = userPath();
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'install-ps1-')));
      release = await startFakeRelease(root);
      // Sends the script as GitHub does.
      scripts = createServer((_request, response) => {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename=install.ps1',
        });
        response.end(text);
      });
      await new Promise((resolve) => scripts.listen(0, '127.0.0.1', resolve));
    });
    after(() => {
      userPath(originalPath);
      release.stop();
      scripts.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    beforeEach(() => {
      userPath('%USERPROFILE%\\before');
      text = source;
      home = join(root, `home ${++number}`);
      folder = join(home, 'Appliance');
      mkdirSync(join(home, 'temp'), { recursive: true });
      writeFileSync(
        join(home, '.curlrc'),
        `connect-to = "github.com:443:127.0.0.1:${release.port}"\n` +
          `cacert = "${release.certificate.replaceAll('\\', '/')}"\nssl-no-revoke\n`
      );
      release.latest = NEW;
      release.requests.length = 0;
      release.files = {};
      for (const version of [OLD, NEW]) {
        const content = `setup ${version}`;
        release.files[`v${version}/${file}`] = content;
        release.files[`v${version}/${checksums}`] =
          `${sha256('x')} *./other.exe\n${sha256(content)} *./${file}\n${sha256('y')} *./${file}.sig\n`;
      }
    });

    function run({ env = {}, mocks = LAB255 + INSTALLER, end = '' } = {}) {
      const irm = `irm http://127.0.0.1:${scripts.address().port}/install.ps1 | iex`;
      const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', `${mocks}\n${irm}${end}`], {
        env: {
          ...process.env,
          CURL_HOME: home,
          LOCALAPPDATA: home,
          TEMP: join(home, 'temp'),
          TMP: join(home, 'temp'),
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return new Promise((resolve) => {
        let output = '';
        child.stdout.on('data', (data) => (output += data));
        child.stderr.on('data', (data) => (output += data));
        child.on('close', (code) => {
          assert.deepEqual(
            readdirSync(join(home, 'temp')).filter((name) => name.startsWith('appliance-')),
            [],
            output
          );
          resolve({ code, output });
        });
      });
    }

    async function install(options) {
      const { code, output } = await run(options);
      assert.equal(code, 0, output);
      return output;
    }

    async function refuses(message, options) {
      const { code, output } = await run(options);
      assert.match(output, message);
      assert.match(output, /Nothing was changed/);
      assert.equal(code, 1, output);
    }

    const installed = () => readFileSync(join(folder, 'installed.txt'), 'utf8');

    it('installs the latest version, and adds the command to the PATH once', async () => {
      const output = await install({ end: '; "FOUND $((Get-Command appliance).Source)"' });
      assert.equal(installed(), `setup ${NEW}`);
      assert(output.includes(`Added this folder to your user PATH: ${folder}`), output);
      assert(output.includes(`FOUND ${join(folder, 'appliance.exe')}`), output);
      assert.match(output, /appliance init|wsl --install/);
      assert.equal(userPath(), `%USERPROFILE%\\before;${folder}`);
      assert(!(await install()).includes('Added'));
      assert.equal(userPath(), `%USERPROFILE%\\before;${folder}`);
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

    it('installs the version that is asked for, and updates it', async () => {
      await install({ env: { APPLIANCE_VERSION: `v${OLD}` } });
      assert.equal(installed(), `setup ${OLD}`);
      await install();
      assert.equal(installed(), `setup ${NEW}`);
    });

    it('leaves the PATH alone with APPLIANCE_NO_PATH', async () => {
      const output = await install({ env: { APPLIANCE_NO_PATH: '1' } });
      assert(output.includes(`Add this folder to your PATH to use the command by its name: ${folder}`), output);
      assert.equal(userPath(), '%USERPROFILE%\\before');
    });

    it('refuses a file or a release that is not right, and keeps the installed version', async () => {
      await install({ env: { APPLIANCE_VERSION: OLD } });
      const good = { ...release.files };
      const name = `v${NEW}/${file}`;
      const list = `v${NEW}/${checksums}`;
      for (const [message, change] of [
        [/wrong checksum/, () => (release.files[name] = 'another setup')],
        [/no valid checksum/, () => (release.files[list] = 'x *./y\n')],
        [/no valid checksum/, () => (release.files[list] += `${sha256('z')} *./${file}\n`)],
        [/still being published/, () => delete release.files[name]],
        [/error 403/, () => (release.files[name] = (_request, response) => response.writeHead(403).end())],
        [
          /interrupted/,
          () =>
            (release.files[name] = (_request, response) => {
              response.writeHead(200, { 'content-length': 1000 });
              response.write('a part', () => response.destroy());
            }),
        ],
        [
          /Cannot reach GitHub/,
          () =>
            (release.files[name] = (_request, response) =>
              response.writeHead(302, { location: `http://127.0.0.1:${release.port}/file` }).end()),
        ],
      ]) {
        release.files = { ...good };
        change();
        await refuses(message);
        assert.equal(installed(), `setup ${OLD}`);
      }
    });

    it('refuses an installer without the signature of Lab255', async () => {
      for (const mocks of [
        INSTALLER,
        SIGNATURE('CN=Lab255 Private Limited, O=Lab255 Private Limited', 'HashMismatch') + INSTALLER,
        SIGNATURE('CN=Lab255 Private Limited, O=Somebody Else, C=SG') + INSTALLER,
      ]) {
        await refuses(/does not have a valid signature/, { mocks });
      }
      assert(!existsSync(folder));
    });

    it('refuses a version that is missing or is not a version, and works without a connection', async () => {
      await refuses(/Version 1\.2\.3 does not have the file/, { env: { APPLIANCE_VERSION: '1.2.3' } });
      for (const version of ['latest', '../../x', '1.2.3/../x', '1.2']) {
        await refuses(/must be a version/, { env: { APPLIANCE_VERSION: version } });
      }
      release.latest = 'none';
      await refuses(/latest version could not be found/);
      writeFileSync(join(home, '.curlrc'), 'connect-to = "github.com:443:127.0.0.1:1"\n');
      await refuses(/Cannot reach GitHub/);
    });

    it('does not close a program that is in use', async () => {
      await install({ env: { APPLIANCE_VERSION: OLD } });
      const program = join(folder, 'appliance-desktop.exe');
      writeFileSync(program, readFileSync(join(process.env.SystemRoot, 'System32/PING.EXE')));
      const open = spawn(program, ['-n', '60', '127.0.0.1'], { stdio: 'ignore' });
      const closed = new Promise((resolve) => open.once('exit', resolve));
      try {
        await new Promise((resolve, reject) => open.once('spawn', resolve).once('error', reject));
        await refuses(/in use \(appliance-desktop\)/);
        assert.equal(open.exitCode, null);
        assert.equal(installed(), `setup ${OLD}`);
      } finally {
        open.kill();
        await closed;
      }
    });

    it('does nothing when only a part of the script was downloaded', () => {
      const path = join(home, 'install.ps1');
      writeFileSync(path, source);
      const ran = command(
        shell,
        [
          ...['-NoProfile', '-NonInteractive', '-Command'],
          `$text = [IO.File]::ReadAllText('${path}')
           $start = $text.LastIndexOf('Install-Appliance')
           $ran = 0
           for ($at = $text.IndexOf('function Install') + 1; $at -lt $start + 'Install-Appliance'.Length; $at += 41) {
             try { Invoke-Expression $text.Substring(0, $at); $ran++ } catch { }
           }
           foreach ($part in 1..('Install-Appliance'.Length - 1)) {
             try { $null = Invoke-Expression $text.Substring(0, $start + $part) } catch { }
           }
           "ran $ran"`,
        ],
        { env: { ...process.env, CURL_HOME: home, LOCALAPPDATA: home } }
      );
      assert.equal(ran.trim(), 'ran 0');
      assert.deepEqual(release.requests, []);
      assert(!existsSync(folder));
    });

    it('stops where Appliance does not run, before it changes or asks anything', async () => {
      const registry = (name, value) => `
        function Get-ItemProperty { [CmdletBinding()] param($Path)
          $item = Microsoft.PowerShell.Management\\Get-ItemProperty @PSBoundParameters
          if ($item.PSObject.Properties['${name}']) { $item.${name} = '${value}' }
          $item
        }`;
      for (const [mocks, message] of [
        [
          registry('PROCESSOR_ARCHITECTURE', 'ARM64'),
          'Appliance does not support Windows on ARM. Use a PC with an Intel or AMD processor. Nothing was changed.',
        ],
        [
          registry('PROCESSOR_ARCHITECTURE', 'x86'),
          'Appliance does not support this processor: x86. Use a PC with a 64-bit Intel or AMD processor. Nothing was changed.',
        ],
        [
          registry('CurrentBuildNumber', '19045'),
          'Appliance needs Windows 11, but this PC has an older version. Update Windows and run this again, or use a newer PC. Nothing was changed.',
        ],
      ]) {
        const { code, output } = await run({ mocks: mocks + LAB255 + INSTALLER });
        assert.equal(output.trim(), `Error: ${message}`);
        assert.equal(code, 1);
      }
      assert.deepEqual(release.requests, []);
      assert(!existsSync(folder));
      assert.equal(userPath(), '%USERPROFILE%\\before');
    });

    it('ends with an error code as a file, too', () => {
      const path = join(home, 'install.ps1');
      writeFileSync(path, source);
      assert.throws(
        () =>
          command(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path], {
            env: { ...process.env, APPLIANCE_VERSION: 'none' },
          }),
        /1 !== 0|must be a version/
      );
    });
  });
}

const pwsh = process.platform !== 'win32' && spawnSync('pwsh', ['-Version'], { stdio: 'ignore' }).status === 0;
it('install.ps1 names install.sh on macOS and Linux', { skip: !pwsh && 'needs PowerShell on macOS or Linux' }, () => {
  const { status, stdout } = spawnSync('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'install.ps1')], {
    encoding: 'utf8',
  });
  const address = 'https://github.com/lab255/appliance.sh/releases/latest/download/install.sh';
  assert.equal(
    stripVTControlCharacters(stdout).trim(),
    `Error: This script is for Windows. On macOS and Linux, open a terminal and run this command: curl -fsSL ${address} | sh`
  );
  assert.equal(status, 1);
});
