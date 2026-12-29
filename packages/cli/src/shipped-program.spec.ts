import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicaliseJson } from '@appliance.sh/sdk';
import { tinyOciTar } from './utils/bundle-oci-fixture';
import { writeBundle } from './utils/bundle-write';

/*
 * The commands as they are shipped: one program made by Bun, with its own entry
 * point, home, network and processes. The other tests run the code in ways that
 * hide how such a program ends. So each test here checks the exit code, all that
 * was said and what was noted. The engine is a program that asks this test.
 */

const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
const URL_OF_APP = /^http:\/\/127\.0\.0\.1:\d+\/\n$/;
let folder: string;
const digests: string[] = [];
let home: string;
const inFolder = (name: string) => path.join(folder, name);
const inHome = (name: string) => path.join(home, '.appliance', name);
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
const keyId = `ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`;
const policy = { keys: { [keyId]: `ed25519:${raw.toString('base64url')}` }, generationFloor: 2 };

/** What runs in the engine, and what it was told. */
let runs: Record<string, { version: string; page: http.Server }>;
let told: string[];
/** The engine does not answer to this step until `letGo`. */
let held: { step: string; reached: boolean; answer?: () => void } | null;
/** The VM runs, but until it is up it does not say what runs in it. */
let isBooting: boolean;
let blockList: { json: string; signature: string } | null;
/** What the site answers to a search. */
let index: { status: number; json?: string; signature?: string } | 'nothing';
let downloads: number;
let site: http.Server;
let port: number;

function publishBlockList(generation: number, entries: Array<Record<string, string>>) {
  const payload = {
    schema: 'appliance.blacklist/v1',
    generation,
    issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    entries,
  };
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from('appliance/blacklist\0'), digest]), privateKey);
  const signature = JSON.stringify({ alg: 'ed25519', keyId, role: 'blacklist', sig: sig.toString('base64url') });
  blockList = { json: JSON.stringify(payload), signature };
}

async function engine([group, step, , about]: string[]): Promise<unknown> {
  if (group === 'status') return { running: true };
  if (group === 'up') isBooting = false;
  if (group !== 'runtime') return {};
  if (step === 'status' && isBooting) return null;
  if (step === 'status') return { state: runs[about!] ? 'running' : 'missing' };
  if (step === 'stop') {
    if (runs[about!]) told.push(`stop ${runs[about!]!.version}`);
    end(about!);
    return { state: 'stopped' };
  }
  const { appId, version, ports } = JSON.parse(about!);
  told.push(`${step} ${version}`);
  // It finds the files of an app by their path, so none needs a restart.
  if (step !== 'start') return { shareTransport: 'drvfs' };
  const page = http.createServer((request, response) => response.end(version));
  await new Promise<void>((done) => page.listen(ports[0].host, '127.0.0.1', done));
  runs[appId] = { version, page };
  return { state: 'running' };
}
function end(appId: string) {
  runs[appId]?.page.close();
  delete runs[appId];
}

async function answer(request: http.IncomingMessage, response: http.ServerResponse) {
  const url = new URL(request.url!, 'http://localhost');
  if (url.pathname === '/engine') {
    const args = url.searchParams.getAll('arg');
    if (held && args.slice(0, 2).includes(held.step)) {
      held.reached = true;
      await new Promise<void>((resolve) => (held!.answer = resolve));
    }
    return response.end(JSON.stringify(await engine(args)));
  }
  downloads += 1;
  if (url.pathname.startsWith('/catalogue/index.json')) {
    if (index === 'nothing') return request.socket.destroy();
    response.writeHead(index.status, { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) });
    return response.end(url.pathname.endsWith('.sig') ? index.signature : index.json);
  }
  if (!blockList || !url.pathname.includes('blacklist')) return response.writeHead(404).end();
  response.setHeader('X-Appliance-Catalogue-Snapshot', 'a'.repeat(64));
  return response.end(url.pathname.endsWith('.sig') ? blockList.signature : blockList.json);
}

function command(args: string[], input = '') {
  const child = spawn(inFolder('appliance'), ['runtime', ...args], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      TMPDIR: folder,
      HOME: home,
      APPLIANCE_VM: inFolder('engine.mjs'),
      APPLIANCE_CATALOGUE_URL: `http://127.0.0.1:${port}`,
      NO_COLOR: '1',
    },
  });
  child.stdin.end(input);
  const limit = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const said = { out: '', err: '' };
  child.stdout.on('data', (chunk) => (said.out += chunk));
  child.stderr.on('data', (chunk) => (said.err += stripVTControlCharacters(String(chunk))));
  const ended = new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
    child.on('close', (code) => {
      clearTimeout(limit);
      resolve({ code, ...said });
    })
  );
  return { child, said, ended };
}
const run = (...args: string[]) => command(args).ended;
const ACCEPT = '--accept-unknown-publisher';
const open = () => run('open', 'journal', '--print', ACCEPT);
const install = (version: string) => ['install', inFolder(`${version}.appliance.zip`), ACCEPT, '--grant-all'];
/** What is installed, and what is noted of what runs. */
const noted = () => ({
  installed: readJson(inHome('runtime/installed/local/apps.json')).apps.map((app: { version: string }) => app.version),
  running: (fs.existsSync(inHome('runtime/registry.json')) ? readJson(inHome('runtime/registry.json')).apps : []).map(
    (app: { version: string; state: string }) => [app.version, app.state]
  ),
});

const isWindows = process.platform === 'win32';

beforeAll(async () => {
  if (isWindows) return;
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-shipped-')));
  const script = (name: string, text: string) =>
    fs.writeFileSync(inFolder(name), `#!${process.execPath}\n${text}`, { mode: 0o755 });
  script(
    'engine.mjs',
    `const query = new URLSearchParams(process.argv.slice(2).map((arg) => ['arg', arg]));
     const answer = await fetch(process.env.APPLIANCE_CATALOGUE_URL + '/engine?' + query);
     console.log(await answer.text());`
  );
  script(
    'keys.mjs',
    `import * as fs from 'node:fs';
     const [verb, ...args] = process.argv.slice(2);
     const value = (name) => args[args.indexOf(name) + 1];
     const file = process.env.HOME + '/key-' + (value('-a') + value('-s')).replace(/[^a-z0-9]/gi, '-');
     if (verb === 'add-generic-password') fs.writeFileSync(file, value('-w'));
     else if (!fs.existsSync(file)) process.exit(44);
     else if (verb === 'find-generic-password') console.log(fs.readFileSync(file, 'utf8'));
     else fs.rmSync(file);`
  );
  const fixture = ['src/shipped-program-fixture.mjs', JSON.stringify(policy), inFolder('keys.mjs')];
  const built = spawnSync('bun', [...fixture, inFolder('appliance')], { encoding: 'utf8' });
  expect(built).toMatchObject({ status: 0 });
  for (const version of ['1.0.0', '2.0.0']) {
    const { digest } = await writeBundle({
      outputPath: inFolder(`${version}.appliance.zip`),
      manifest: {
        ...{ manifest: 'v2', kind: 'runnable', type: 'container', name: 'journal', version, license: 'MIT', env: {} },
        publisher: { name: 'Someone' },
        payload: { images: { [platform]: { path: 'payload/image.tar' } } },
        ports: [{ name: 'http', guest: 8080, protocol: 'tcp', expose: 'host' }],
        ui: { type: 'web', port: 'http', path: '/' },
      } as never,
      files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
    });
    digests.push(digest);
  }
}, 60_000);
afterAll(() => {
  if (!isWindows) fs.rmSync(folder, { recursive: true, force: true });
});

// Windows keeps the keys in another way. There, windows-open-app.mjs does this with a real VM.
describe.skipIf(isWindows)('the shipped program', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    home = fs.mkdtempSync(inFolder('home-'));
    fs.mkdirSync(inHome('vm/appliance-runtime'), { recursive: true });
    fs.writeFileSync(inHome('vm/appliance-runtime/vm.json'), '{}');
    [runs, told, held, downloads, isBooting] = [{}, [], null, 0, false];
    publishBlockList(3, []);
    index = { status: 404 };
    site = http.createServer((request, response) => void answer(request, response));
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
    ({ port } = site.address() as AddressInfo);
    expect(await run(...install('1.0.0'))).toEqual({
      code: 0,
      out: expect.stringContaining('journal'),
      err: expect.any(String),
    });
    // From here on it is known which apps are blocked, and nothing is downloaded.
    expect(readJson(inHome('catalogue/verified-blacklist.json'))).toMatchObject({ generation: 3 });
    downloads = 0;
  });
  afterEach(() => {
    Object.keys(runs).forEach(end);
    held?.answer?.();
    site.closeAllConnections();
    site.close();
  });
  const shownBy = async ({ out }: { out: string }) => (await fetch(out.trim())).text();

  it('opens an app that does not run yet, and then the one that runs', async () => {
    const first = await open();
    expect(first).toEqual({ code: 0, out: expect.stringMatching(URL_OF_APP), err: expect.any(String) });
    expect(await shownBy(first)).toBe('1.0.0');
    expect(noted()).toEqual({ installed: ['1.0.0'], running: [['1.0.0', 'running']] });
    expect(await open()).toMatchObject({ code: 0, out: first.out });
    expect(told).toEqual(['prepare 1.0.0', 'start 1.0.0']);
    expect(noted()).toEqual({ installed: ['1.0.0'], running: [['1.0.0', 'running']] });
    expect(downloads).toBe(0);
  });

  it('opens an app whose start was cut off while the VM starts', async () => {
    isBooting = true;
    held = { step: 'up', reached: false };
    const cutOff = command(['open', 'journal', '--print', ACCEPT]);
    await vi.waitFor(() => expect(held).toMatchObject({ reached: true }), { timeout: 20_000 });
    expect(noted().running).toEqual([['1.0.0', 'starting']]);
    cutOff.child.kill('SIGKILL');
    // The VM goes on, and what it says then is for nobody.
    const { answer } = held;
    held = null;
    const opened = await open();
    answer!();
    await cutOff.ended;
    expect(opened).toMatchObject({ code: 0, out: expect.stringMatching(URL_OF_APP) });
    expect(await shownBy(opened)).toBe('1.0.0');
    expect(told).toEqual(['prepare 1.0.0', 'prepare 1.0.0', 'start 1.0.0']);
    expect(noted().running).toEqual([['1.0.0', 'running']]);
  });

  it('opens an app that ran before the computer was restarted, while the VM starts', async () => {
    expect(await open()).toMatchObject({ code: 0 });
    end('journal');
    isBooting = true;
    const opened = await open();
    expect(opened).toMatchObject({ code: 0, out: expect.stringMatching(URL_OF_APP) });
    expect(await shownBy(opened)).toBe('1.0.0');
    expect(told).toEqual(['prepare 1.0.0', 'start 1.0.0', 'prepare 1.0.0', 'start 1.0.0']);
  });

  it('opens the update of an app that runs', async () => {
    expect(await open()).toMatchObject({ code: 0 });
    expect(await run(...install('2.0.0'))).toMatchObject({ code: 0, out: expect.stringContaining('2.0.0') });
    expect(noted()).toEqual({ installed: ['2.0.0'], running: [['1.0.0', 'running']] });
    const opened = await open();
    expect(opened).toMatchObject({ code: 0, out: expect.stringMatching(URL_OF_APP) });
    expect(await shownBy(opened)).toBe('2.0.0');
    expect(told).toEqual(['prepare 1.0.0', 'start 1.0.0', 'stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0']);
    expect(noted()).toEqual({ installed: ['2.0.0'], running: [['2.0.0', 'running']] });
  });

  it('asks another program, and takes its answer', async () => {
    const asked = await run('open', 'journal', '--print', '--json-question');
    expect(asked).toMatchObject({ code: 2, err: expect.stringContaining('Unknown Publisher') });
    const { subject } = JSON.parse(asked.out);
    expect([told, runs]).toEqual([[], {}]);
    const answered = `${JSON.stringify({ subject, remember: false })}\n`;
    const opened = await command(['open', 'journal', '--print', '--json-question', '--answer-stdin'], answered).ended;
    expect(opened).toMatchObject({ code: 0, out: expect.stringMatching(URL_OF_APP) });
    expect(noted().running).toEqual([['1.0.0', 'running']]);
  });

  it('runs and stops an app', async () => {
    expect(await run('run', 'journal', '--detach', ACCEPT)).toMatchObject({
      code: 0,
      out: expect.stringMatching(/http: http:\/\/127\.0\.0\.1:\d+/),
    });
    expect(noted().running).toEqual([['1.0.0', 'running']]);
    expect(await run('stop', 'journal')).toMatchObject({ code: 0, out: expect.stringContaining('stopped journal') });
    expect(noted()).toEqual({ installed: ['1.0.0'], running: [] });
    expect(told).toEqual(['prepare 1.0.0', 'start 1.0.0', 'stop 1.0.0']);
  });

  it('says in codes why there is no catalogue, and in words as before', async () => {
    const sig = Buffer.alloc(64).toString('base64url');
    const signature = JSON.stringify({ alg: 'ed25519', keyId, role: 'index', sig });
    const cases: Array<[typeof index, object, string]> = [
      ['nothing', { code: 'unreachable', reason: 'no-answer' }, ''],
      [{ status: 503 }, { code: 'unreachable', reason: 'server-error' }, 'catalogue request failed (503)\n'],
      [
        { status: 200, json: '{}', signature },
        { code: 'unverified', reason: 'bad-signature' },
        'catalogue signature could not be verified\n',
      ],
      [{ status: 404 }, { code: 'unknown', reason: 'request-refused' }, 'catalogue request failed (404)\n'],
    ];
    for (const [answers, error, words] of cases) {
      index = answers;
      const [json, plain] = await Promise.all([run('search', '--json'), run('search')]);
      expect(json).toEqual({ code: 1, out: `${JSON.stringify({ error })}\n`, err: plain.err });
      expect(plain).toEqual({ code: 1, out: '', err: words || expect.stringMatching(/./) });
    }
    site.closeAllConnections();
    await new Promise((done) => site.close(done));
    const refused = await run('search', '--json');
    expect(JSON.parse(refused.out)).toEqual({ error: { code: 'unreachable', reason: 'no-answer' } });
  });

  /** The saved block list is due for a refresh, and the new one has the app. */
  function block() {
    publishBlockList(
      4,
      digests.map((digest) => ({ digest, reason: 'malware' }))
    );
    const file = inHome('catalogue/verified-blacklist.json');
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), verifiedAt: new Date(Date.now() - 7 * 3_600_000) }));
  }
  const REFUSED = { code: 2, out: '', err: expect.stringContaining('(malware') };

  it('does not open or install an app that is blocked', async () => {
    block();
    expect(await open()).toEqual(REFUSED);
    expect(await run(...install('2.0.0'))).toEqual({ ...REFUSED, code: 1 });
    // Now from the saved one.
    expect(await open()).toEqual(REFUSED);
    expect(told).toEqual([]);
    expect(noted()).toEqual({ installed: ['1.0.0'], running: [] });
  });

  it('stops an app that runs and is blocked', async () => {
    expect(await open()).toMatchObject({ code: 0 });
    block();
    const { code, out, err } = await open();
    expect([code, out]).toEqual([2, '']);
    expect(err).toContain('(malware');
    expect(err).toContain('has been stopped because of this');
    expect(told).toEqual(['prepare 1.0.0', 'start 1.0.0', 'stop 1.0.0']);
    expect(noted().running).toEqual([]);
  });

  /** `args` waits while the engine is at `step` of `first`, and both come to their end. */
  async function waits(first: string[], step: string, doing: string, args: string[]) {
    held = { step, reached: false };
    const running = command(first);
    await vi.waitFor(() => expect(held).toMatchObject({ reached: true }), { timeout: 20_000 });
    const waiting = command(args);
    const what = `Waiting for another Appliance command (process ${running.child.pid}) that is ${doing}`;
    await vi.waitFor(() => expect(waiting.said.err).toContain(what), { timeout: 20_000 });
    const { answer } = held;
    held = null;
    answer!();
    return Promise.all([running.ended, waiting.ended]);
  }

  it('commands wait for each other, and all come to their end', async () => {
    const opening = ['open', 'journal', '--print', ACCEPT];
    const [one, other] = await waits(opening, 'start', 'starting journal', opening);
    expect(one).toMatchObject({ code: 0, out: expect.stringMatching(URL_OF_APP) });
    expect(other).toMatchObject({ code: 0, out: one.out });
    expect(told).toEqual(['prepare 1.0.0', 'start 1.0.0']);
    expect(noted()).toEqual({ installed: ['1.0.0'], running: [['1.0.0', 'running']] });

    const [stopped, installed] = await waits(['stop', 'journal'], 'stop', 'stopping journal', install('2.0.0'));
    expect(stopped).toMatchObject({ code: 0, out: expect.stringContaining('stopped journal') });
    expect(installed).toMatchObject({ code: 0, out: expect.stringContaining('2.0.0') });
    expect(noted()).toEqual({ installed: ['2.0.0'], running: [] });
  });
});
