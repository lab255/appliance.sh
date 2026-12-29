import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicaliseJson } from '@appliance.sh/sdk';
import { tinyOciTar } from './utils/bundle-oci-fixture';
import { writeBundle } from './utils/bundle-write';
import { installLockFile, unlessLocked, withInstallLock } from './utils/install-lock';
import { readRuntimeRegistry } from './utils/runtime-registry';

/*
 * Commands that run at the same time, each in a process of its own. See
 * runtime-process-fixture.mjs for what stands in for the engine and the network.
 */

const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
let folder: string;
let children: Array<ReturnType<typeof spawn>>;
/** What the next commands download. */
let blockList: (generation: number, entries: Array<Record<string, string>>) => void;
const inFolder = (name: string) => path.join(folder, name);
const home = () => inFolder('state');
const engine = () => JSON.parse(fs.readFileSync(inFolder('engine.json'), 'utf8'));
const records = () => readRuntimeRegistry(inFolder('state/registry.json'));
const installed = () =>
  JSON.parse(fs.readFileSync(inFolder('state/runtime/installed/local/apps.json'), 'utf8')).apps.map(
    ({ version }: { version: string }) => version
  );

/** Makes the engine stop at this step, in whichever process. */
const hold = (step: string) => fs.writeFileSync(inFolder(`hold-${step}`), '');
const held = (step: string) => vi.waitFor(() => fs.statSync(inFolder(`at-${step}`)), WAITING);
const letGo = (step: string) => fs.rmSync(inFolder(`hold-${step}`));
const WAITING = { timeout: 20_000, interval: 20 };

function command(...args: string[]) {
  const fixture = fileURLToPath(new URL('./runtime-process-fixture.mjs', import.meta.url));
  const child = spawn('bun', [fixture, folder, ...args], {
    env: { ...process.env, HOME: inFolder('home'), USERPROFILE: inFolder('home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const said = { out: '', err: '' };
  child.stdout.on('data', (chunk) => (said.out += chunk));
  child.stderr.on('data', (chunk) => (said.err += stripVTControlCharacters(String(chunk))));
  const ended = new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
    child.on('close', (code) => resolve({ code, out: said.out.trim(), err: said.err.trim() }))
  );
  return { child, said, ended };
}
const open = (...options: string[]) =>
  command('open', 'journal', '--print', '--json-question', '--accept-unknown-publisher', ...options);
const install = (version: string) =>
  command('install', inFolder(`journal-${version}.appliance.zip`), '--accept-unknown-publisher', '--grant-all');
/** Until it says that it waits, for whom, and for what. */
const waits = ({ said }: ReturnType<typeof command>, { child }: ReturnType<typeof command>, what: string) =>
  vi.waitFor(
    () => expect(said.err).toContain(`another Appliance command (process ${child.pid}) that is ${what}`),
    WAITING
  );

beforeEach(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-runtime-lock-'));
  children = [];
  fs.mkdirSync(inFolder('home/.appliance/vm/appliance-runtime'), { recursive: true });
  fs.writeFileSync(inFolder('home/.appliance/vm/appliance-runtime/vm.json'), '{}');
  fs.writeFileSync(inFolder('engine.json'), JSON.stringify({ runs: {}, told: [] }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  const keyId = `ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`;
  blockList = (generation, entries) => {
    const payload = {
      schema: 'appliance.blacklist/v1',
      generation,
      issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      entries,
    };
    const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
    const sig = sign(null, Buffer.concat([Buffer.from('appliance/blacklist\0'), digest]), privateKey);
    const settings = {
      policy: { keys: { [keyId]: `ed25519:${raw.toString('base64url')}` }, generationFloor: 2 },
      blockList: {
        json: JSON.stringify(payload),
        signature: JSON.stringify({ alg: 'ed25519', keyId, role: 'blacklist', sig: sig.toString('base64url') }),
      },
    };
    fs.writeFileSync(inFolder('settings.json'), JSON.stringify(settings));
  };
  blockList(3, []);
  for (const version of ['1.0.0', '2.0.0']) {
    await writeBundle({
      outputPath: inFolder(`journal-${version}.appliance.zip`),
      manifest: {
        ...{ manifest: 'v2', kind: 'runnable', type: 'container', name: 'journal', version, license: 'MIT', env: {} },
        publisher: { name: 'Someone' },
        payload: { images: { [platform]: { path: 'payload/image.tar' } } },
        ports: [{ name: 'http', guest: 8080, protocol: 'tcp', expose: 'host' }],
        ui: { type: 'web', port: 'http', path: '/' },
      } as never,
      files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
    });
  }
});
afterEach(async () => {
  const running = children.filter(({ exitCode, signalCode }) => exitCode === null && signalCode === null);
  await Promise.all(
    running.map((child) => new Promise((resolve) => child.once('close', resolve) && child.kill('SIGKILL')))
  );
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('while an app is being started', { timeout: 60_000 }, () => {
  let starting: ReturnType<typeof command>;
  const start = async (step: string, begin = open) => {
    hold(step);
    starting = begin();
    await held(step);
  };
  // It runs the CLI, which can take over 10 seconds on a slow Windows runner.
  beforeEach(async () => {
    expect(await install('1.0.0').ended).toMatchObject({ code: 0 });
  }, 60_000);

  it('an update waits, and what runs is what was noted', async () => {
    await start('prepare');
    const update = install('2.0.0');
    await waits(update, starting, 'starting journal');
    expect(installed()).toEqual(['1.0.0']);
    letGo('prepare');
    expect(await update.ended).toMatchObject({ code: 0 });
    const { code, out, err } = await starting.ended;
    // The update can come before the page is there.
    if (code) expect([out, err]).toEqual(['', expect.stringContaining('replaced')]);
    else expect(out).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(engine().runs).toEqual({ journal: '1.0.0' });
    expect(records()).toMatchObject([{ version: '1.0.0', state: 'running' }]);
    expect(await open().ended).toMatchObject({ code: 0 });
    expect(engine().runs).toEqual({ journal: '2.0.0' });
  });

  it('`stop` waits, and then stops it', async () => {
    await start('prepare', () => command('run', 'journal', '--detach', '--accept-unknown-publisher'));
    const stop = command('stop', 'journal');
    await vi.waitFor(
      () => expect(stop.said.err).toMatch(/^'journal' is still starting; it will be stopped after that\..*\n$/),
      WAITING
    );
    letGo('prepare');
    expect(await starting.ended).toMatchObject({ code: 0 });
    expect(await stop.ended).toMatchObject({ code: 0, out: expect.stringContaining('stopped journal') });
    expect(engine()).toEqual({ runs: {}, told: ['prepare 1.0.0', 'start 1.0.0', 'stop 1.0.0'] });
    expect(records()).toEqual([]);
  });

  // Windows has no signals to send to another program.
  it.skipIf(process.platform === 'win32')('Ctrl-C ends the waiting of `stop`, and it is not stopped', async () => {
    await start('prepare', () => command('run', 'journal', '--detach', '--accept-unknown-publisher'));
    const stop = command('stop', 'journal');
    await vi.waitFor(() => expect(stop.said.err).toContain('Ctrl+C stops the waiting'), WAITING);
    stop.child.kill('SIGINT');
    expect(await stop.ended).toMatchObject({ code: null, out: '' });
    letGo('prepare');
    expect(await starting.ended).toMatchObject({ code: 0 });
    expect(engine()).toEqual({ runs: { journal: '1.0.0' }, told: ['prepare 1.0.0', 'start 1.0.0'] });
    expect(records()).toMatchObject([{ state: 'running' }]);
  });

  /** Another command downloads and saves a newer block list with it, and so refuses to install it. */
  async function block() {
    blockList(4, [{ appId: 'journal', reason: 'malware' }]);
    // The saved one is due for a refresh.
    const file = inFolder('state/catalogue/verified-blacklist.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...saved, verifiedAt: new Date(Date.now() - 7 * 3_600_000) }));
    expect(await install('2.0.0').ended).toMatchObject({ code: 1, err: expect.stringContaining('(malware') });
  }

  it('it is not started if it is blocked until the VM is ready', async () => {
    await start('up');
    await block();
    letGo('up');
    expect(await starting.ended).toEqual({ code: 1, out: '', err: expect.stringContaining('(malware') });
    expect(engine()).toEqual({ runs: {}, told: ['prepare 1.0.0'] });
    expect(records()).toMatchObject([{ state: 'stopped', reason: expect.stringContaining('(malware') }]);
  });

  it('it is stopped, and not shown, if it is blocked until its page is there', async () => {
    await start('page');
    await block();
    const server = net.createServer((socket) => socket.end());
    server.listen(records()[0]!.hostPorts[0]!.host, '127.0.0.1');
    const { code, out, err } = await starting.ended;
    server.close();
    expect([code, out]).toEqual([2, '']);
    expect(err).toContain('(malware');
    expect(err).toContain("'journal' was running and has been stopped because of this. Its data was kept.");
    expect(engine()).toEqual({ runs: {}, told: ['prepare 1.0.0', 'start 1.0.0', 'stop 1.0.0'] });
    expect(records()).toEqual([]);
  });

  it('an uninstall and a withdrawal wait', async () => {
    await start('prepare');
    const others = [
      command('uninstall', 'journal'),
      command('entitlements', 'revoke', 'journal', 'port:http', '--yes', '--home', home()),
    ];
    for (const other of others) await waits(other, starting, 'starting journal');
    expect(installed()).toEqual(['1.0.0']);
    letGo('prepare');
    await Promise.all(others.map(({ ended }) => ended));
    expect(engine().runs).toEqual({});
    expect(records()).toEqual([]);
  });

  it('`ps` does not wait, and notes nothing', async () => {
    await start('prepare');
    expect(await command('ps').ended).toMatchObject({ code: 0 });
    expect(records()).toMatchObject([{ state: 'starting' }]);
    letGo('prepare');
    expect(await starting.ended).toMatchObject({ code: 0 });
  });

  it('a second one waits, and shows the same', async () => {
    await start('prepare');
    const second = open();
    await waits(second, starting, 'starting journal');
    letGo('prepare');
    const [one, other] = await Promise.all([starting.ended, second.ended]);
    expect(one).toMatchObject({ code: 0, out: expect.stringMatching(/^http/) });
    expect(other).toMatchObject({ code: 0, out: one.out });
    expect(engine().told).toEqual(['prepare 1.0.0', 'start 1.0.0']);
  });

  it('the next command goes on if that one is killed', async () => {
    await start('prepare');
    starting.child.kill('SIGKILL');
    await starting.ended;
    expect(fs.existsSync(installLockFile(home()))).toBe(true);
    letGo('prepare');
    const { code, err } = await open().ended;
    expect([code, err]).toEqual([0, expect.not.stringContaining('Waiting')]);
    expect(fs.existsSync(installLockFile(home()))).toBe(false);
  });
});

it('an app that is followed in its terminal does not hold up the others', { timeout: 60_000 }, async () => {
  await install('1.0.0').ended;
  const attached = command('run', 'journal', '--accept-unknown-publisher');
  await vi.waitFor(() => expect(attached.said.out).toContain('ready'), WAITING);
  expect(await install('2.0.0').ended).toMatchObject({ code: 0, err: expect.not.stringContaining('Waiting') });
  expect(await command('stop', 'journal').ended).toMatchObject({ code: 0 });
  expect(await attached.ended).toMatchObject({ code: 0 });
});

it('a command says for whom and for what it waits, and gives up after a while', async () => {
  const told: string[] = [];
  const waiting = { waitMs: 200, tell: (message: string) => void told.push(message) };
  const other = `another Appliance command (process ${process.pid}) that is stopping journal.`;
  await withInstallLock(home(), 'stopping journal', async () => {
    expect(unlessLocked(home(), (isFree) => isFree)).toBe(false);
    await expect(withInstallLock(home(), 'starting it', async () => 1, waiting)).rejects.toThrow(
      `Appliance waited too long for ${other} Nothing was changed.`
    );
    expect(told).toEqual([`Waiting for ${other} Ctrl+C stops the waiting, and changes nothing.`]);
  });
  await expect(withInstallLock(home(), 'starting it', async () => 1, waiting)).resolves.toBe(1);
  expect(unlessLocked(home(), (isFree) => isFree)).toBe(true);
});
