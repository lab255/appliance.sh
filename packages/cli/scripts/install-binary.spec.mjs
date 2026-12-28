import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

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
     import https from 'node:https';
     import { syncBuiltinESMExports } from 'node:module';
     https.get = (url, done) => {
       if (!url.startsWith('https://github.com/lab255/appliance.sh/releases/download/v9.8.7/')) throw new Error(url);
       return http.get(url.replace('https://github.com', 'http://127.0.0.1:${server.address().port}'), done);
     };
     syncBuiltinESMExports();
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
  files = { [asset]: program, 'checksums-cli.txt': `${sha256(program)}  ${asset}\n` };
  const folder = path.join(root, 'node_modules', '@appliance.sh', 'cli');
  fs.rmSync(folder, { recursive: true, force: true });
  fs.cpSync(import.meta.dirname, path.join(folder, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'package.json'), '{"version":"9.8.7","type":"module"}');
  bin = path.join(folder, 'bin');
});

function install() {
  const script = path.join(bin, '..', 'scripts', 'install-binary.mjs');
  const preload = pathToFileURL(path.join(root, 'preload.mjs')).href;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', preload, script]);
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('the install script of the npm package', () => {
  it('installs the program that has the checksum of the release', async () => {
    const { code, output } = await install();
    expect(output).toContain(`installed ${asset} (v9.8.7)`);
    expect(code).toBe(0);
    expect(fs.readdirSync(bin)).toEqual([`appliance-bin${extension}`]);
    expect(fs.readFileSync(path.join(bin, `appliance-bin${extension}`), 'utf8')).toBe(program);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(bin, 'appliance-bin')).mode & 0o777).toBe(0o755);
    }
  });

  it.each([
    ['the program has another checksum', () => (files[asset] = 'another program'), 'SHA-256 mismatch'],
    ['the program has no checksum', () => (files['checksums-cli.txt'] = 'x  y\n'), 'no valid SHA-256 checksum'],
    ['the release has no checksums', () => delete files['checksums-cli.txt'], 'HTTP 404'],
    ['the download is cut off', () => (files[asset] = { cutOff: 'the pro' }), 'installation failed'],
  ])('fails and installs nothing when %s', async (_what, change, message) => {
    change();
    const { code, output } = await install();
    expect(output).toContain(message);
    expect(code).toBe(1);
    expect(fs.readdirSync(bin)).toEqual([]);
  });

  it('asks for the program only when the release has its checksums', async () => {
    delete files['checksums-cli.txt'];
    await install();
    expect(new Set(requests)).toEqual(new Set(['checksums-cli.txt']));
  });
});
