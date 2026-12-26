import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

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
  const child = spawn('bun', [cli, 'build', '--json', '--upload-url', url], {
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

const left = () => fs.readdirSync(temp).filter((name) => name.startsWith('appliance-'));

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
    await withTempFolder('appliance-', async (folder) => { console.log(folder); process.exit(3); });`;
  const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
  const result = spawnSync('bun', ['-e', script], { env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(3);
  expect(path.basename(result.stdout.trim())).toMatch(/^appliance-/);
  expect(left()).toEqual([]);
});
