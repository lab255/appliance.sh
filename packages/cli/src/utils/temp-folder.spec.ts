import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileBehind, replaceFile } from './temp-folder.js';

// The CLI's temporary folders are gone when it ends, however it ends.

const cli = path.resolve('src/appliance.ts');
let project: string;
let temp: string;
let server: http.Server;
/** What the server does with an upload. */
let onUpload: (response: http.ServerResponse) => void;

beforeEach(async () => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-folder-project-'));
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-folder-'));
  const manifest = { manifest: 'v1', type: 'container', name: 'demo', port: 80 };
  fs.writeFileSync(path.join(project, 'appliance.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(project, 'Dockerfile'), 'FROM scratch\n');
  server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => onUpload(response));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  for (const each of [project, temp]) fs.rmSync(each, { recursive: true, force: true });
});

function build() {
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return run('build', '--json', '--upload-url', url);
}

function run(...args: string[]) {
  const child = spawn('bun', [cli, ...args], {
    cwd: project,
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const ended = new Promise<{ code: number | null; output: string }>((resolve) =>
    child.on('close', (code) => resolve({ code, output }))
  );
  return { child, ended };
}

const left = () => fs.readdirSync(temp).filter((name) => name.startsWith('.appliance-tmp-'));

it('after a failed upload', async () => {
  let during: string[] = [];
  onUpload = (response) => {
    during = left();
    response.writeHead(500).end('no space');
  };
  const { code, output } = await build().ended;
  expect(code).toBe(1);
  expect(output).toContain('upload failed: HTTP 500: no space');
  expect(during).toHaveLength(1);
  expect(left()).toEqual([]);
});

// Windows has no signals to send to another program.
it.skipIf(process.platform === 'win32')('after Ctrl+C', async () => {
  const { child, ended } = build();
  // Never answered.
  await new Promise<void>((resolve) => (onUpload = () => resolve()));
  expect(left()).toHaveLength(1);
  child.kill('SIGINT');
  expect((await ended).code).toBe(130);
  expect(left()).toEqual([]);
});

it.skipIf(process.platform === 'win32')('after Ctrl+C while packaging', async () => {
  const scripts = { build: 'kill -INT $PPID' };
  const manifest = { manifest: 'v1', type: 'container', name: 'demo', port: 80, scripts };
  fs.writeFileSync(path.join(project, 'appliance.json'), JSON.stringify(manifest));
  expect((await build().ended).code).toBe(130);
  expect(left()).toEqual([]);
});

// As when the command handles Ctrl+C itself, like `appliance deploy`.
it('after process.exit()', () => {
  const script = `import { withTempFolder } from ${JSON.stringify(path.resolve('src/utils/temp-folder.ts'))};
    await withTempFolder(async (folder) => { console.log(folder); process.exit(3); });`;
  const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
  const result = spawnSync('bun', ['-e', script], { env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(3);
  expect(path.basename(result.stdout.trim())).toMatch(/^\.appliance-tmp-/);
  expect(left()).toEqual([]);
});

describe('the file that is replaced', () => {
  let file: string;
  beforeEach(() => {
    file = path.join(project, 'out.zip');
    fs.writeFileSync(file, 'before', { mode: 0o600 });
  });
  const text = () => fs.readFileSync(file, 'utf8');
  const write = async (temporary: string) => fs.writeFileSync(temporary, 'after');

  it('stays as it is until the new one is whole', async () => {
    await replaceFile(file, async (temporary) => {
      await write(temporary);
      expect(text()).toBe('before');
      expect(path.dirname(temporary)).toBe(fs.realpathSync(project));
    });
    expect(text()).toBe('after');
    const failure = replaceFile(file, async (temporary) => {
      fs.writeFileSync(temporary, 'partly');
      throw new Error('no space');
    });
    await expect(failure).rejects.toThrow('no space');
    expect(text()).toBe('after');
    expect(fs.readdirSync(project).sort()).toEqual(['Dockerfile', 'appliance.json', 'out.zip']);
  });

  it.skipIf(process.platform === 'win32')('keeps its rights, its links and its protection', async () => {
    const link = path.join(project, 'link.zip');
    fs.symlinkSync('out.zip', link);
    await replaceFile(link, write);
    expect(fs.readlinkSync(link)).toBe('out.zip');
    expect(text()).toBe('after');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const later = path.join(project, 'later.zip');
    fs.mkdirSync(path.join(project, 'dist'));
    fs.symlinkSync('dist/2.zip', path.join(project, '1.zip'));
    fs.symlinkSync('../later.zip', path.join(project, 'dist/2.zip'));
    await replaceFile(path.join(project, '1.zip'), async (temporary) => {
      expect(path.dirname(temporary)).toBe(fs.realpathSync(project));
      await write(temporary);
    });
    expect(fs.readFileSync(later, 'utf8')).toBe('after');
    expect(fs.lstatSync(later).isFile()).toBe(true);
    expect(fs.readlinkSync(path.join(project, '1.zip'))).toBe('dist/2.zip');
    expect(fs.readlinkSync(path.join(project, 'dist/2.zip'))).toBe('../later.zip');
    fs.mkdirSync(path.join(temp, 'inner'));
    fs.symlinkSync(path.join(temp, 'inner'), path.join(project, 'folder'));
    fs.symlinkSync('../3.zip', path.join(temp, 'inner/3.zip'));
    await replaceFile(path.join(project, 'folder/3.zip'), write);
    expect(fs.readFileSync(path.join(temp, '3.zip'), 'utf8')).toBe('after');
    fs.symlinkSync('circle.zip', path.join(project, 'circle.zip'));
    await expect(replaceFile(path.join(project, 'circle.zip'), write)).rejects.toThrow('ELOOP');

    fs.chmodSync(file, 0o400);
    await expect(replaceFile(file, write)).rejects.toThrow('EACCES');
    // Written to, and never replaced.
    await replaceFile('/dev/null', async (given) => expect(given).toBe('/dev/null'));
    fs.symlinkSync('/dev/null', path.join(project, 'null.zip'));
    expect(fileBehind(path.join(project, 'null.zip'))).toBe(path.join(project, 'null.zip'));
  });

  // Windows has no signals to send to another program.
  it.skipIf(process.platform === 'win32').each(['build', 'package'])('stays after Ctrl+C in %s', async (command) => {
    fs.mkdirSync(path.join(project, 'payload/tool'), { recursive: true });
    // Takes a while to compress.
    for (const name of ['a', 'b', 'c'])
      fs.writeFileSync(path.join(project, 'payload/tool', name), randomBytes(30_000_000));
    if (command === 'package') {
      const targets = { 'linux/amd64': { root: 'payload/tool', entrypoint: 'a' } };
      const about = { name: 'demo', version: '1.0.0', license: 'MIT', publisher: { name: 'Fixture' } };
      const manifest = { manifest: 'v2', kind: 'runnable', type: 'binary', ...about, payload: { targets } };
      fs.writeFileSync(path.join(project, 'appliance.json'), JSON.stringify(manifest));
    }
    const before = fs.readdirSync(project).sort();
    const { child, ended } = run(command, command === 'build' ? '--output' : '--out', 'out.zip');
    const temporary = () => fs.readdirSync(project).some((name) => name.startsWith('.appliance-tmp-'));
    await expect.poll(temporary, { timeout: 10_000, interval: 5 }).toBe(true);
    child.kill('SIGINT');
    expect((await ended).code).toBe(130);
    expect(text()).toBe('before');
    expect(fs.readdirSync(project).sort()).toEqual(before);
    expect(left()).toEqual([]);
  });
});
