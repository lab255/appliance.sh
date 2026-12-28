// Runs install.ps1 in Windows PowerShell 5.1 and in PowerShell 7, against a
// release on this computer. The script has no switch for tests: an alias for the
// full path of curl sends the requests here, the public key in the text of the
// script is the one of the test, and functions of the test take the place of the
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
import { command, powershellCurl, powershellKeys, startFakeRelease, withLines } from './fake-release.mjs';
import { badManifests, testKey } from './manifest-cases.mjs';

const original = readFileSync(join(import.meta.dirname, 'install.ps1'), 'utf8');
const withKeys = (...keys) => withLines(original, powershellKeys(...keys));
const NEW = '9.8.7';
const OLD = '9.8.6';
const file = 'Appliance_x86_64-setup.exe';
const list = 'appliance-install-desktop.txt';

const LAB255 = '/C=SG/L=Singapore/O=Lab255 Private Limited/CN=Lab255 Private Limited';
const MICROSOFT = '/C=US/O=Microsoft Corporation/CN=Microsoft ID Verified CS EOC CA 04';
const IDENTITY = '1.3.6.1.4.1.311.97.12251768.427289164.703017801.765083687';
/** Certificates like the real one, and ones that differ in one point. */
const CERTIFICATES = {
  lab255: [LAB255, MICROSOFT, IDENTITY],
  'another-company': [LAB255.replace('O=Lab255 Private Limited', 'O=Somebody Else'), MICROSOFT, IDENTITY],
  'a-longer-name': [LAB255.replace('O=Lab255 Private Limited', 'O=Lab255 Private Limited Two'), MICROSOFT, IDENTITY],
  'the-name-in-another-part': [
    '/C=SG/O=Somebody Else/OU=O=Lab255 Private Limited/CN=Lab255 Private Limited',
    MICROSOFT,
    IDENTITY,
  ],
  'another-country': [LAB255.replace('C=SG', 'C=US'), MICROSOFT, IDENTITY],
  'another-issuer': [LAB255, '/C=US/O=Another CA/CN=Microsoft ID Verified CS EOC CA 04', IDENTITY],
  'another-kind-of-issuer': [LAB255, '/C=US/O=Microsoft Corporation/CN=Microsoft Code Signing PCA', IDENTITY],
  'another-identity': [LAB255, MICROSOFT, `${IDENTITY}1`],
  'no-identity': [LAB255, MICROSOFT, '1.3.6.1.4.1.311.97.1.0'],
};

function makeCertificates(folder) {
  for (const [name, [subject, issuer, identity]] of Object.entries(CERTIFICATES)) {
    const at = (file) => join(folder, `${name}${file}`);
    const make = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'];
    command('openssl', [...make, '-subj', issuer, '-keyout', at('-ca.key'), '-out', at('-ca.pem')]);
    command('openssl', [
      ...[...make, '-subj', subject, '-CA', at('-ca.pem'), '-CAkey', at('-ca.key')],
      ...['-addext', `extendedKeyUsage=codeSigning,${identity}`, '-keyout', at('.key'), '-out', at('.pem')],
    ]);
  }
}

/** A program with a version, as the app has. It waits when it gets an argument. */
function makeProgram(folder, version) {
  command('powershell.exe', [
    ...['-NoProfile', '-NonInteractive', '-Command'],
    `Add-Type -OutputType ConsoleApplication -OutputAssembly '${join(folder, `program-${version}.exe`)}' -TypeDefinition '
      [assembly: System.Reflection.AssemblyInformationalVersion("${version}")]
      class Program {
        static void Main(string[] arguments) { if (arguments.Length > 0) System.Threading.Thread.Sleep(60000); }
      }'`,
  ]);
}

const SIGNED = (certificate = 'lab255', status = 'Valid') => `
  function Get-AuthenticodeSignature($LiteralPath) {
    $path = Join-Path $env:TEST_FILES '${certificate}.pem'
    [pscustomobject]@{
      Status = '${status}'
      SignerCertificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2 $path
    }
  }`;
const INSTALLER = (exitCode = 0, version = '$($Matches[1])') => `
  function Start-Process($FilePath, $ArgumentList, [switch] $Wait, [switch] $PassThru) {
    if ($ArgumentList -ne '/S' -or -not $Wait) { throw 'The installer must run silently.' }
    if ([IO.File]::ReadAllText($FilePath) -notmatch '^setup ([0-9.]+)$') { throw 'Not the installer.' }
    $target = Join-Path $env:LOCALAPPDATA 'Appliance'
    $null = New-Item -ItemType Directory -Force $target
    foreach ($name in 'appliance.exe', 'appliance-desktop.exe') {
      Copy-Item -Force (Join-Path $env:TEST_FILES "program-${version}.exe") (Join-Path $target $name)
    }
    [pscustomobject]@{ ExitCode = ${exitCode} }
  }`;
const userVariable = (name, value) =>
  command('powershell.exe', [
    ...['-NoProfile', '-NonInteractive', '-Command'],
    value === undefined
      ? `[Console]::Write((Get-Item HKCU:\\Environment).GetValue('${name}', '', 'DoNotExpandEnvironmentNames'))`
      : value === null
        ? `Remove-ItemProperty HKCU:\\Environment '${name}'`
        : `Set-ItemProperty HKCU:\\Environment '${name}' '${value.replaceAll("'", "''")}' -Type ExpandString`,
  ]);
const userPath = (value) => userVariable('Path', value);

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  describe(`install.ps1 in ${shell}`, { skip: process.platform !== 'win32' }, () => {
    let root;
    let release;
    let scripts;
    let source;
    let text;
    let number = 0;
    let home;
    let folder;
    let originalPath;

    before(async () => {
      originalPath = userPath();
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'install-ps1-')));
      release = await startFakeRelease(root);
      makeCertificates(root);
      for (const version of [OLD, NEW]) makeProgram(root, version);
      source = withKeys(release.key.publicKey);
      // Sends the script as the website does.
      scripts = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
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
      // The script must not use this.
      writeFileSync(join(home, '.curlrc'), 'connect-to = "github.com:443:127.0.0.1:1"\ninsecure\n');
      release.latest = NEW;
      release.requests.length = 0;
      release.files = {};
      for (const version of [OLD, NEW]) release.publish(version, 'desktop', [[file, `setup ${version}`]]);
    });

    function run({ env = {}, mocks = SIGNED() + INSTALLER(), end = '', place = home } = {}) {
      mkdirSync(join(place, 'temp'), { recursive: true });
      const irm = `irm http://127.0.0.1:${scripts.address().port}/install.ps1 | iex`;
      const child = spawn(
        shell,
        ['-NoProfile', '-NonInteractive', '-Command', `${powershellCurl(release)}${mocks}\n${irm}${end}`],
        {
          env: {
            ...process.env,
            CURL_HOME: home,
            TEST_FILES: root,
            LOCALAPPDATA: place,
            TEMP: join(place, 'temp'),
            TMP: join(place, 'temp'),
            ...env,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      return new Promise((resolve) => {
        let output = '';
        child.stdout.on('data', (data) => (output += data));
        child.stderr.on('data', (data) => (output += data));
        child.on('close', (code) => {
          assert.deepEqual(
            readdirSync(join(place, 'temp')).filter((name) => name.startsWith('appliance-')),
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

    const installed = () =>
      command('powershell.exe', [
        ...['-NoProfile', '-NonInteractive', '-Command'],
        `[Console]::Write((Get-Item '${join(folder, 'appliance-desktop.exe')}').VersionInfo.ProductVersion)`,
      ]);

    it('installs the latest version, and adds the command to the PATH once', async () => {
      const output = await install({ end: '; "FOUND $((Get-Command appliance).Source)"' });
      assert.equal(installed(), NEW);
      assert(output.includes(`Added this folder to your user PATH: ${folder}`), output);
      assert(output.includes(`FOUND ${join(folder, 'appliance.exe')}`), output);
      assert.match(output, /appliance init|wsl --install/);
      assert.equal(userPath(), `%USERPROFILE%\\before;${folder}`);
      release.requests.length = 0;
      const second = await install();
      assert(second.includes(`Appliance ${NEW} is already installed`) && !second.includes('Added'), second);
      assert(!release.requests.some((request) => request.includes('/download/')));
      assert.equal(userPath(), `%USERPROFILE%\\before;${folder}`);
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

    it('installs the version that is asked for, and updates it', async () => {
      await install({ env: { APPLIANCE_VERSION: `v${OLD}` } });
      assert.equal(installed(), OLD);
      await install();
      assert.equal(installed(), NEW);
    });

    it('leaves other variables of the user alone', async () => {
      userVariable('APPLIANCE_INSTALLER', 'keep');
      try {
        await install();
        assert.equal(userVariable('APPLIANCE_INSTALLER'), 'keep');
      } finally {
        userVariable('APPLIANCE_INSTALLER', null);
      }
    });

    it('accepts each key in its list', async () => {
      const other = testKey().publicKey;
      text = withKeys(other, release.key.publicKey);
      await install();
      text = withKeys(other);
      await refuses(/does not have a valid signature/, { env: { APPLIANCE_VERSION: OLD } });
      text = original;
      await refuses(/does not have a valid signature/, { env: { APPLIANCE_VERSION: OLD } });
      assert.equal(installed(), NEW);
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
      for (const [message, change] of [
        [/not the one in the signed list/, () => (release.files[name] = 'another ..')],
        [/not the one in the signed list/, () => (release.files[name] = 'short')],
        [/larger than it should be/, () => (release.files[name] = `setup ${NEW} and more`)],
        [/still being published/, () => delete release.files[`v${NEW}/${list}`]],
        [/still being published/, () => delete release.files[`v${NEW}/${list}.sig`]],
        [/still being published/, () => delete release.files[name]],
        [/error 403/, () => (release.files[name] = (_request, response) => response.writeHead(403).end())],
        [
          /interrupted/,
          () =>
            (release.files[name] = (_request, response) => {
              response.writeHead(200, { 'content-length': `setup ${NEW}`.length });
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
        assert.equal(installed(), OLD);
      }
    });

    it('refuses every list that is not exactly right', async () => {
      const content = 'setup';
      const cases = (at) =>
        badManifests({ part: 'desktop', version: `9.1.${at}`, name: file, content, key: release.key })[at];
      let count = 0;
      const work = async (from) => {
        for (let at = from; cases(at); at += 6) {
          const [what, text, signature] = cases(at);
          const version = `9.1.${at}`;
          release.files[`v${version}/${file}`] = content;
          release.sign(version, 'desktop', text, signature);
          const place = join(home, `case ${at}`);
          const { code, output } = await run({ place, env: { APPLIANCE_VERSION: version } });
          assert.match(
            output,
            signature
              ? /does not have a valid signature|larger than it should be/
              : /signed list of files is not valid|larger than it should be|not the one in the signed list/,
            what
          );
          assert.match(output, /Nothing was changed/);
          assert.equal(code, 1, what);
          assert(!existsSync(join(place, 'Appliance')), what);
          if (signature) assert(!release.requests.includes(`GET /files/download/v${version}/${file}`), what);
          count++;
        }
      };
      await Promise.all(Array.from({ length: 6 }, (_, from) => work(from)));
      assert(count > 40);
    });

    it('refuses an installer without the signature of Lab255', async () => {
      // The one of the system, for a file that is no program.
      await refuses(/does not have a valid signature, so it was not started/, { mocks: INSTALLER() });
      await refuses(/does not have a valid signature, so it was not started/, {
        mocks: SIGNED('lab255', 'HashMismatch') + INSTALLER(),
      });
      for (const certificate of Object.keys(CERTIFICATES).filter((name) => name !== 'lab255')) {
        await refuses(/does not have a valid signature, so it was not started/, {
          mocks: SIGNED(certificate) + INSTALLER(),
        });
      }
      assert(!existsSync(folder));
    });

    it('says so when the installer did not work', async () => {
      for (const [message, installer] of [
        [/The installer stopped with error 5\. Download it/, INSTALLER(5)],
        [/finished, but Appliance 9\.8\.7 is not complete/, INSTALLER(0, OLD)],
      ]) {
        const { code, output } = await run({
          mocks: SIGNED() + installer,
          place: join(home, String(installer.length)),
        });
        assert.match(output, message);
        assert(!output.includes('Nothing was changed'));
        assert.equal(code, 1);
      }
      assert.equal(userPath(), '%USERPROFILE%\\before');
    });

    it('refuses a version that is missing, too old or not a version, and works without a connection', async () => {
      await refuses(/Version 9\.9\.9 does not have the file/, { env: { APPLIANCE_VERSION: '9.9.9' } });
      for (const version of ['1.69.1', '1.9.10', 'v1.69.2-beta.1']) {
        await refuses(/installs version 1\.69\.2 and later/, { env: { APPLIANCE_VERSION: version } });
      }
      for (const version of ['1.69.2', '1.70.0-beta.1', '1.69.10']) {
        await refuses(/does not have the file/, { env: { APPLIANCE_VERSION: version } });
      }
      for (const version of ['latest', '../../x', '9.2.3/../x', '9.2', '9.8.7.6', '9.8.7x', '9.8.7\n']) {
        await refuses(/must be a version/, { env: { APPLIANCE_VERSION: version } });
      }
      release.latest = 'none';
      await refuses(/latest version could not be found/);
      release.latest = '1.69.1';
      await refuses(/shows 1\.69\.1 as the latest version/);
      await refuses(/Cannot reach GitHub/, { env: { TEST_PORT: '1' } });
    });

    it('does not close a program that is in use', async () => {
      await install({ env: { APPLIANCE_VERSION: OLD } });
      const program = join(folder, 'appliance-desktop.exe');
      const open = spawn(program, ['wait'], { stdio: 'ignore' });
      const closed = new Promise((resolve) => open.once('exit', resolve));
      try {
        await new Promise((resolve, reject) => open.once('spawn', resolve).once('error', reject));
        await refuses(/in use \(appliance-desktop\)/);
        assert.equal(open.exitCode, null);
        assert.equal(installed(), OLD);
      } finally {
        open.kill();
        await closed;
      }
    });

    it('does nothing when only a part of the script was downloaded', () => {
      const path = join(home, 'install.ps1');
      writeFileSync(path, original);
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
        const { code, output } = await run({ mocks: mocks + SIGNED() + INSTALLER() });
        assert.equal(output.trim(), `Error: ${message}`);
        assert.equal(code, 1);
      }
      assert.deepEqual(release.requests, []);
      assert(!existsSync(folder));
      assert.equal(userPath(), '%USERPROFILE%\\before');
    });

    it('ends with an error code as a file, too', () => {
      const path = join(home, 'install.ps1');
      writeFileSync(path, original);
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
  assert.equal(
    stripVTControlCharacters(stdout).trim(),
    `Error: This script is for Windows. On macOS and Linux, open a terminal and run this command: curl -fsSL https://appliance.sh/install | sh`
  );
  assert.equal(status, 1);
});
