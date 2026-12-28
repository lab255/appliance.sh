import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { badManifests, manifestText, testKey } from '../../../scripts/install/manifest-cases.mjs';
import { INSTALL_PUBLIC_KEYS, isSigned, readManifest, verifyListed } from './install-manifest.mjs';

// Runs the real install script as npm does, against a release on this computer.

const TRIPLES = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
const extension = process.platform === 'win32' ? '.exe' : '';
const asset = `appliance-${TRIPLES[`${process.platform}-${process.arch}`]}${extension}`;
const program = 'the program';
const helper = 'appliance-credhelper-x86_64-pc-windows-msvc.exe';
const helperProgram = 'the helper';
const windowsAsset = 'appliance-x86_64-pc-windows-msvc.exe';
const version = '9.8.7';
const list = 'appliance-install-cli.txt';
const key = testKey();
const installed = extension ? ['appliance-bin.exe', 'appliance-credhelper.exe'] : ['appliance-bin'];
const publish = (text, signature = key.sign(text)) =>
  Object.assign(files, { [list]: text, [`${list}.sig`]: signature });

let root;
let server;
let files;
let requests;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-binary-'));
  server = createServer((request, response) => {
    const name = request.url.split('/').at(-1);
    requests.push(name);
    const answer = files[name];
    if (answer === undefined) return response.writeHead(404).end();
    if (answer.cutOff) {
      response.writeHead(200, { 'content-length': 100 });
      return response.write(answer.cutOff, () => response.destroy());
    }
    response.end(answer);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Sends the requests for GitHub to the server above, and does not wait
  // between two attempts.
  fs.writeFileSync(
    path.join(root, 'preload.mjs'),
    `import http from 'node:http';
     import fs from 'node:fs';
     import https from 'node:https';
     import { syncBuiltinESMExports } from 'node:module';
     https.get = (url, done) => {
       if (!url.startsWith('https://github.com/lab255/appliance.sh/releases/download/v9.8.7/')) throw new Error(url);
       return http.get(url.replace('https://github.com', 'http://127.0.0.1:${server.address().port}'), done);
     };
     // A slow disk: a download can fail before its file is open. The system
     // still makes the file then, also when the script has ended.
     const { open, openSync } = fs;
     const wait = setTimeout;
     fs.open = (file, ...options) => {
       const late = () => openSync(file, 'w');
       process.once('exit', late);
       wait(() => {
         process.off('exit', late);
         open(file, ...options);
       }, 20);
     };
     syncBuiltinESMExports();
     if (process.env.TEST_WINDOWS) {
       Object.defineProperty(process, 'platform', { value: 'win32' });
       Object.defineProperty(process, 'arch', { value: 'x64' });
     }
     globalThis.setTimeout = (done) => setImmediate(done);`
  );
});
afterAll(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

let bin;
beforeEach(() => {
  requests = [];
  files = { [asset]: program, [windowsAsset]: program, [helper]: helperProgram };
  publish(manifestText('cli', version, Object.entries(files)));
  const folder = path.join(root, 'node_modules', '@appliance.sh', 'cli');
  fs.rmSync(folder, { recursive: true, force: true });
  fs.cpSync(import.meta.dirname, path.join(folder, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'package.json'), '{"version":"9.8.7","type":"module"}');
  bin = path.join(folder, 'bin');
  useKeys(key.publicKey);
  usePin(helperProgram);
});

/** The checksum of the helper that the package has. */
function usePin(content) {
  const digest = createHash('sha256').update(content).digest('hex');
  const text = JSON.stringify({ digests: { 'x86_64-pc-windows-msvc': digest } });
  fs.writeFileSync(path.join(bin, '..', 'scripts', 'credential-helper-checksums.json'), text);
}

/** The published package has the key of the owner, and this one that of the test. */
function useKeys(...keys) {
  const file = path.join(bin, '..', 'scripts', 'install-manifest.mjs');
  const text = fs.readFileSync(file, 'utf8');
  const changed = text.replace(/INSTALL_PUBLIC_KEYS = \[[^\]]*\]/, `INSTALL_PUBLIC_KEYS = ${JSON.stringify(keys)}`);
  if (changed === text) throw new Error('The key was not replaced.');
  fs.writeFileSync(file, changed);
}

function install(env = {}) {
  const script = path.join(bin, '..', 'scripts', 'install-binary.mjs');
  const preload = pathToFileURL(path.join(root, 'preload.mjs')).href;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', preload, script], { env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('the install script of the npm package', () => {
  it('installs the program that is in the signed list of the release', async () => {
    const { code, output } = await install();
    expect(output).toContain(`installed ${asset} (v9.8.7)`);
    expect(code).toBe(0);
    expect(fs.readdirSync(bin)).toEqual(installed);
    expect(fs.readFileSync(path.join(bin, `appliance-bin${extension}`), 'utf8')).toBe(program);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(bin, 'appliance-bin')).mode & 0o777).toBe(0o755);
    }
  });

  it.each([
    ['the program is another one', () => (files[asset] = 'the prograM'), 'is not the file in the signed list'],
    ['the program is shorter', () => (files[asset] = 'the pro'), 'is not the file in the signed list'],
    ['the program is longer', () => (files[asset] += '!'), 'larger than 11 bytes'],
    ['the release has no list', () => delete files[list], 'HTTP 404'],
    ['the list has no signature', () => delete files[`${list}.sig`], 'HTTP 404'],
    ['the list has another key', () => useKeys(testKey().publicKey), 'does not have a valid signature'],
    ['there is no key yet', () => useKeys('PLACEHOLDER'), 'does not have a valid signature'],
    [
      'the list is for another version',
      () => publish(manifestText('cli', '9.8.6', Object.entries(files))),
      'not a valid one',
    ],
    ['the list is too long', () => publish('x'.repeat(65537)), 'larger than 65536 bytes'],
    ['the signature is too long', () => publish(files[list], 'x'.repeat(73)), 'larger than 72 bytes'],
    ['the download is cut off', () => (files[asset] = { cutOff: 'the pro' }), 'installation failed'],
  ])('fails and installs nothing when %s', async (_what, change, message) => {
    change();
    const { code, output } = await install();
    expect(output).toContain(message);
    expect(code).toBe(1);
    expect(fs.readdirSync(bin)).toEqual([]);
  });

  describe('on Windows', () => {
    const onWindows = () => install({ TEST_WINDOWS: '1' });

    it('installs the program and the helper from the signed list', async () => {
      const { code, output } = await onWindows();
      expect(output).toContain(`installed ${helper} (v9.8.7)`);
      expect(code).toBe(0);
      expect(fs.readdirSync(bin)).toEqual(['appliance-bin.exe', 'appliance-credhelper.exe']);
      expect(fs.readFileSync(path.join(bin, 'appliance-credhelper.exe'), 'utf8')).toBe(helperProgram);
    });

    const listWith = (...entries) => publish(manifestText('cli', version, [[windowsAsset, program], ...entries]));
    it.each([
      ['is not in the list', () => listWith(), `does not contain ${helper}`],
      ['is another one in the list', () => listWith([helper, 'the helpeR']), 'is not the file in the signed list'],
      ['is another one', () => (files[helper] = 'the helpeR'), 'is not the file in the signed list'],
      ['is longer', () => (files[helper] += '!'), 'larger than 10 bytes'],
      ['is missing', () => delete files[helper], 'HTTP 404'],
      ['is not the one of the package', () => usePin('another helper'), 'credential-helper SHA-256 mismatch'],
    ])('installs nothing when the helper %s', async (_what, change, message) => {
      change();
      const { code, output } = await onWindows();
      expect(output).toContain(message);
      expect(code).toBe(1);
      expect(fs.readdirSync(bin)).toEqual([]);
    });

    it('keeps both programs from before when the helper is not right', async () => {
      fs.mkdirSync(bin, { recursive: true });
      const names = ['appliance-bin.exe', 'appliance-credhelper.exe'];
      for (const name of names) fs.writeFileSync(path.join(bin, name), 'before');
      files[helper] = 'the helpeR';
      expect((await onWindows()).code).toBe(1);
      expect(names.map((name) => fs.readFileSync(path.join(bin, name), 'utf8'))).toEqual(['before', 'before']);
      expect(fs.readdirSync(bin)).toEqual(names);
    });
  });

  it('accepts each key in its list', async () => {
    useKeys(testKey().publicKey, key.publicKey);
    expect((await install()).code).toBe(0);
  });

  it('keeps the program from before when the new one is not right', async () => {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, `appliance-bin${extension}`), 'before');
    files[asset] = 'the prograM';
    expect((await install()).code).toBe(1);
    expect(fs.readFileSync(path.join(bin, `appliance-bin${extension}`), 'utf8')).toBe('before');
  });

  it('asks for the program only when the list is signed', async () => {
    publish(files[list], testKey().sign(files[list]));
    await install();
    expect(requests).toEqual([list, `${list}.sig`]);
  });

  it('waits about 20 minutes for the list of a new release', async () => {
    delete files[list];
    const { output } = await install();
    const waits = [...output.matchAll(/Retrying in (\d+)s/g)].map(([, seconds]) => Number(seconds));
    expect(waits.reduce((sum, wait) => sum + wait)).toBeGreaterThanOrEqual(20 * 60);
    expect(new Set(requests)).toEqual(new Set([list]));
  });
});

describe('the signed list', () => {
  // The same cases as for install.sh and install.ps1.
  it.each(badManifests({ part: 'cli', version, name: asset, content: program, key }))(
    'is refused: %s',
    (_what, text, signature = key.sign(text)) => {
      const read = () => {
        if (!isSigned(Buffer.from(text), signature, [key.publicKey])) throw new Error('not signed');
        verifyListed(readManifest(Buffer.from(text), { part: 'cli', version }), asset, Buffer.from(program));
      };
      expect(read).toThrow(/not signed|not a valid one|not contain|is not the file/);
    }
  );

  it('needs the key of the owner', () => {
    const text = manifestText('cli', version, [[asset, program]]);
    expect(isSigned(Buffer.from(text), key.sign(text), [key.publicKey])).toBe(true);
    expect(isSigned(Buffer.from(text), key.sign(text), INSTALL_PUBLIC_KEYS)).toBe(false);
  });
});
