import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicaliseJson, type CatalogueTrustPolicy } from '@appliance.sh/sdk';

/*
 * Opening an app that runs already, or did, with a stand-in for the engine.
 * As in appliance-runtime-open-evidence.spec.ts, the pinned key, the home and
 * the Keychain are replaced, and no process is started.
 */

const pin = vi.hoisted(() => ({
  policy: { keys: {} as Record<string, string>, generationFloor: 2 },
  home: '',
  engine: null as unknown as (
    args: string[],
    options?: object
  ) => { status: number | null; stdout: string; error?: Error },
  question: null as unknown as () => Promise<string>,
  isDiskFull: false,
}));
vi.mock('@appliance.sh/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@appliance.sh/sdk')>()),
  PINNED_CATALOGUE_TRUST: pin.policy,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => `${pin.home}/home`,
}));
vi.mock('./utils/runtime-registry.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./utils/runtime-registry.js')>();
  const file = () => `${pin.home}/state/registry.json`;
  type Update = Parameters<typeof original.updateRuntimeRecord>[1];
  return {
    ...original,
    runtimeRoot: () => `${pin.home}/state/runtime`,
    readRuntimeRegistry: () => original.readRuntimeRegistry(file()),
    writeRuntimeRegistry: (apps: Parameters<typeof original.writeRuntimeRegistry>[0], to = file()) =>
      original.writeRuntimeRegistry(apps, to),
    upsertRuntimeRecord: (record: Parameters<typeof original.upsertRuntimeRecord>[0]) =>
      original.upsertRuntimeRecord(record, file()),
    removeRuntimeRecord: (appId: string) => original.removeRuntimeRecord(appId, file()),
    updateRuntimeRecord: (appId: string, update: Update) => original.updateRuntimeRecord(appId, update, file()),
  };
});
vi.mock('./utils/entitlements.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/entitlements.js')>()),
  applianceHome: () => `${pin.home}/state`,
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const refuse = (command: string) => {
    throw new Error(`this test must not start ${command}`);
  };
  const spawnSync = ((command: string, args: string[], options: object) => {
    if (process.platform === 'win32' && ['whoami', 'icacls'].includes(command))
      return original.spawnSync(command, args, options);
    return /appliance-vm(\.exe)?$/.test(command) ? pin.engine(args, options) : refuse(command);
  }) as unknown as typeof original.spawnSync;
  return { ...original, exec: refuse, execFile: refuse, execFileSync: refuse, fork: refuse, spawn: refuse, spawnSync };
});
vi.mock('./utils/microvm-up.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/microvm-up.js')>()),
  vmBinary: () => 'appliance-vm',
  resolveVmBinary: () => 'appliance-vm',
  vmDir: () => `${pin.home}/vm`,
}));
vi.mock('./utils/bundle-read.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./utils/bundle-read.js')>();
  const unpackBundle: typeof original.unpackBundle = (...args) => {
    original.unpackBundle(...args);
    if (pin.isDiskFull) throw Object.assign(new Error('ENOSPC: no space left on device'), { syscall: 'write' });
  };
  return { ...original, unpackBundle };
});
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question: () => pin.question(), close: () => undefined }),
}));
vi.mock('./utils/fs-acl.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/fs-acl.js')>()),
  restrictWindowsAcl: vi.fn(),
}));

import { runRuntimeCommand } from './appliance-runtime';
import {
  installBundle,
  loadBlacklist,
  runRuntimeListCommand,
  runRuntimeUninstallCommand,
  uninstallInstalledApp,
} from './appliance-runtime-install';
import { runRuntimeOpen } from './appliance-runtime-open';
import { tinyOciTar } from './utils/bundle-oci-fixture';
import { writeBundle } from './utils/bundle-write';
import { readEntitlementStore, revokeEntitlementGrant } from './utils/entitlements';
import { withInstallLock } from './utils/install-lock';
import {
  installedAppDataDirectory,
  readInstalledApps,
  upsertInstalledApp,
  writeInstalledApps,
} from './utils/installed-apps';
import { readRuntimeRegistry, writeRuntimeRegistry } from './utils/runtime-registry';

const TARGET = 'local';
const NOW = new Date('2026-10-04T00:00:00Z');
const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
const root = () => path.join(pin.home, 'state', 'runtime');
const row = () => readInstalledApps(TARGET, root())[0]!;

/** What the engine has: the version that runs of each app. */
let running: Map<string, string>;
let listeners: net.Server[];
/** `fails`: it exits with an error and stops nothing. `silent`: from then on it says nothing at all. */
let stopping: 'works' | 'fails' | 'silent';
let silent: boolean;
/** The VM runs, but does not say yet what runs in it. With `never`, also not once it is up. */
let booting: 'no' | 'until up' | 'never';
/** It says why, or nothing that can be read, or its pool cannot be restarted. */
let starting: 'works' | 'fails' | 'breaks' | 'waits' | 'is late';
let poolRuns: boolean;
/** Another one after each start of the pool. */
let poolProcess: number;
let takesPolicy: boolean;
/** The next `prepare` says that the pool has to be restarted, once. */
let hasNewShare: boolean;
/** What someone else does while the engine prepares an app. */
let duringPrepare: () => unknown;
/** With `virtiofs`, the VM keeps the folders that it was started with. */
let transport: 'drvfs' | 'virtiofs';
/** What someone else does while the block list is read, or while the engine is asked. */
let duringFetch: () => unknown;
let duringStatus: () => unknown;
/** What the engine says of an app that does not run. */
let ended: object;
/** Whether another program reads what it writes. */
let asksInJson: boolean;
/** What it was told to do since the last time. */
let told: string[];
/** Of the block list. */
let generation: number;
let blocked: Array<Record<string, string>> | 'unreadable';
let fetched: number;
let catalogueKey: KeyObject;
const { isTTY: wasTTY } = process.stderr;

function engine([group, verb, , about, offset]: string[], options: { stdio?: unknown } = {}) {
  // Its own output may not get into the one of the command.
  if (['up', 'stop'].includes(group!)) expect(options.stdio).toEqual(['inherit', asksInJson ? 'ignore' : 2, 'inherit']);
  const say = (answer: object) => ({ status: 0, stdout: JSON.stringify(answer) });
  if (silent) return { status: 1, stdout: '' };
  if (group === 'stop') {
    told.push('restart the pool');
    if (starting === 'waits') return { status: 1, stdout: '' };
    poolRuns = false;
  }
  if (group === 'up') {
    if (!poolRuns) poolProcess += 1;
    poolRuns = true;
    if (starting === 'is late') return { status: 1, stdout: '' };
    if (booting === 'until up') booting = 'no';
    else if (booting === 'never') told.push('wait for the VM');
  }
  // Only Windows asks. What it does under WSL has tests of its own.
  if (group === 'egress') return say({ enforcement: { backend: 'stand-in' } });
  if (group === 'runtime-policy' && !takesPolicy) return { status: 1, stdout: '' };
  if (group !== 'runtime') return say({ running: poolRuns, ...(poolRuns ? { pid: poolProcess } : {}) });
  if (verb === 'status') {
    duringStatus();
    if (booting !== 'no') return { status: 1, stdout: '' };
    return say(running.has(about!) ? { state: 'running' } : ended);
  }
  if (verb === 'stop') {
    told.push(`stop ${running.get(about!)}`);
    if (stopping !== 'works') {
      silent = stopping === 'silent';
      return { status: 1, stdout: '' };
    }
    return say({ state: running.delete(about!) ? 'stopped' : 'missing' });
  }
  if (verb === 'logs') return say({ offset: 1, data: offset === '0' ? btoa('ready') : '' });
  const plan = JSON.parse(about!) as { appId: string; version: string };
  told.push(`${verb} ${plan.version}`);
  if (verb === 'prepare') {
    duringPrepare();
    const restartRequired = hasNewShare;
    hasNewShare = false;
    return say({ restartRequired, shareTransport: transport });
  }
  if (verb !== 'start') return say({});
  if (starting === 'fails') return say({ state: 'failed', message: 'out of memory' });
  if (starting === 'breaks') return { status: 1, stdout: '' };
  running.set(plan.appId, plan.version);
  serve();
  return say({ state: 'running' });
}

/** Makes what is in the registry reachable. */
function serve() {
  const ports = readRuntimeRegistry().flatMap(({ hostPorts }) => hostPorts.map(({ host }) => host));
  // Another test can have the port, which is as good.
  listeners.push(
    ...ports.map((port) =>
      net
        .createServer()
        .on('error', () => undefined)
        .listen(port, '127.0.0.1')
    )
  );
}
const unserve = () => Promise.all(listeners.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));

function signedBlockList(entries: Array<Record<string, string>>) {
  const payload = {
    schema: 'appliance.blacklist/v1',
    generation,
    issuedAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
    expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
    entries,
  };
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from('appliance/blacklist\0'), digest]), catalogueKey);
  const [keyId] = Object.keys(pin.policy.keys);
  const envelope = { alg: 'ed25519', keyId, role: 'blacklist', sig: sig.toString('base64url') };
  return { json: JSON.stringify(payload), signature: JSON.stringify(envelope) };
}

beforeEach(() => {
  pin.home = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-open-running-'));
  pin.engine = engine;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  catalogueKey = privateKey;
  pin.policy.keys = {
    [`ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`]: `ed25519:${raw.toString('base64url')}`,
  };
  running = new Map();
  listeners = [];
  stopping = 'works';
  silent = false;
  booting = 'no';
  starting = 'works';
  poolRuns = true;
  poolProcess = 100;
  takesPolicy = true;
  hasNewShare = false;
  transport = 'drvfs';
  duringFetch = duringStatus = duringPrepare = () => undefined;
  ended = { state: 'missing' };
  pin.question = async () => '';
  pin.isDiskFull = false;
  told = [];
  blocked = [];
  generation = 3;
  fetched = 0;
  fs.mkdirSync(path.join(pin.home, 'vm'), { recursive: true });
  fs.writeFileSync(path.join(pin.home, 'vm', 'vm.json'), '{}');
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/catalogue/blacklist.json')) throw new Error(`unexpected request: ${url}`);
    fetched += 1;
    await duringFetch();
    if (blocked === 'unreadable') return new Response('', { status: 503 });
    const { json, signature } = signedBlockList(blocked);
    return url.includes('.sig?')
      ? new Response(signature)
      : new Response(json, { headers: { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) } });
  });
});
afterEach(async () => {
  process.stderr.isTTY = wasTTY;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await unserve();
  fs.rmSync(pin.home, { recursive: true, force: true });
});

async function install(
  version: string,
  {
    publisher = 'Someone',
    keyId,
    page = true,
    target = TARGET,
  }: { publisher?: string; keyId?: string; page?: boolean; target?: string | null } = {}
): Promise<string> {
  const { outputPath } = await writeBundle({
    outputPath: path.join(pin.home, `journal-${version}.appliance.zip`),
    manifest: {
      manifest: 'v2',
      kind: 'runnable',
      type: 'container',
      name: 'journal',
      version,
      license: 'MIT',
      publisher: { name: publisher, ...(keyId ? { keyId } : {}) },
      payload: { images: { [platform]: { path: 'payload/image.tar' } } },
      env: {},
      ...(page
        ? {
            ports: [{ name: 'http', guest: 8080, protocol: 'tcp', expose: 'host' }],
            ui: { type: 'web', port: 'http', path: '/' },
          }
        : {}),
    },
    files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
  });
  await installBundle(outputPath, {
    target: target ?? undefined,
    root: root(),
    now: new Date(),
    verifiedBlacklist: null,
    acceptUnknownPublisher: true,
    grantAll: true,
  });
  return outputPath;
}

interface Opened {
  url?: string;
  written?: string;
  question?: { subject: Record<string, unknown>; shown: Record<string, unknown> };
  said: string;
  told: string[];
}
/** `appliance runtime open journal --print`, or `run`, as another program runs it. */
async function open(
  options: {
    answer?: object;
    accept?: boolean;
    remember?: boolean;
    /** Null: nothing says which workspace. */
    target?: string | null;
    with?: typeof runRuntimeOpen;
    isTTY?: boolean;
  } = { accept: true }
): Promise<Opened> {
  const out: string[] = [];
  const said: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => void out.push(`${line}`));
  vi.spyOn(console, 'error').mockImplementation((line = '') => void said.push(`${line}`));
  vi.spyOn(process.stdout, 'write').mockImplementation(((text: string, done?: () => void) => {
    out.push(text.trimEnd());
    done?.();
    return true;
  }) as never);
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);
  const input = options.answer ? [Buffer.from(JSON.stringify(options.answer))] : [];
  const stdin = Object.assign(Readable.from(input), { isTTY: options.isTTY });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as never);
  process.stdout.isTTY = Boolean(options.isTTY);
  asksInJson = !options.isTTY;
  const args = ['journal', ...(options.target === null ? [] : ['--target', options.target ?? TARGET]), '--print'];
  if (asksInJson) args.push('--json-question');
  if (options.answer) args.push('--answer-stdin');
  if (options.accept) args.push('--accept-unknown-publisher');
  if (options.remember) args.push('--remember-unknown-publisher');
  told = [];
  const ended = await (options.with ?? runRuntimeOpen)(args).then(
    () => true,
    (error: Error) => {
      if (error.message !== 'exit') said.push(error.message);
      return false;
    }
  );
  // Other programs read it, so it is the question or the result, and nothing else.
  const written = out.join('\n');
  return {
    ...(ended
      ? { url: written }
      : written.startsWith('{')
        ? { question: JSON.parse(written) }
        : written
          ? { written }
          : {}),
    said: stripVTControlCharacters(said.join('\n')),
    told,
  };
}
/** `--print` is for `open` only. */
const withoutPrint = (args: string[]) => args.filter((argument) => argument !== '--print');
const run = (args: string[]) => runRuntimeCommand('run', [...withoutPrint(args), '--detach']);
const runFile = (file: string) => open({ accept: true, with: ([, ...args]) => run([file, ...args]) });
/** What an earlier version left in the registry. */
const forgetOrigin = () =>
  writeRuntimeRegistry(
    readRuntimeRegistry().map((record) => ({ ...record, startedFrom: undefined })),
    path.join(pin.home, 'state', 'registry.json')
  );
/** Changes what is saved of the installed bundle. */
const damage = (change: (file: string) => void, target = TARGET) => {
  const { bundlePath } = readInstalledApps(target, root())[0]!;
  fs.chmodSync(bundlePath, 0o600);
  change(bundlePath);
};
const PAGE = /^http:\/\/127\.0\.0\.1:\d+\/$/;

describe('opening an app that runs', () => {
  beforeEach(async () => {
    await install('1.0.0');
    expect(await open()).toMatchObject({ url: expect.stringMatching(PAGE), told: ['prepare 1.0.0', 'start 1.0.0'] });
    vi.setSystemTime(NOW.getTime() + 7 * 3_600_000);
    fetched = 0;
  });

  it('checks it as if it did not run, and shows it', async () => {
    expect(await open()).toEqual({ url: expect.stringMatching(PAGE), said: '', told: [] });
    expect(fetched).toBeGreaterThan(0);
  });

  it.each([
    ['open', undefined],
    ['run', run],
  ])('stops a blocked one, and says so (%s)', async (_, command) => {
    blocked = [{ appId: 'journal', reason: 'malware' }];
    const { said, ...others } = await open({ accept: true, with: command });
    expect(others).toEqual({ told: ['stop 1.0.0'] });
    expect(said).toContain('unsafe-app blacklist (malware');
    expect(said).toContain("'journal' was running and has been stopped because of this. Its data was kept.");
    expect(running.size).toBe(0);
    expect(readRuntimeRegistry()).toEqual([]);
    expect(row().version).toBe('1.0.0');
    // From now on there is nothing to stop.
    expect(await open()).toEqual({ said: expect.not.stringContaining('was running'), told: [] });
  });

  it('stops one that names a blocked publisher, also without a signature, and also as the earlier version', async () => {
    const keyId = `ed25519:sha256:${'a'.repeat(64)}`;
    await install('2.0.0', { keyId });
    expect(await open()).toMatchObject({ told: ['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0'] });
    vi.setSystemTime(NOW.getTime() + 14 * 3_600_000);
    blocked = [{ publisherKeyId: keyId, reason: 'key-compromise' }];
    stopping = 'fails';
    const { said, told: tried } = await open();
    expect(tried).toEqual(['stop 2.0.0']);
    expect(said).toContain("'journal' is still running");
    stopping = 'works';
    await install('3.0.0');
    const after = await open();
    expect(after.told).toEqual(['stop 2.0.0', 'prepare 3.0.0', 'start 3.0.0']);
    expect(after.said).toContain("'journal' 2.0.0, which ran until now, is blocked (key-compromise)");
  });

  it('stops a blocked one also if the files that it runs from cannot be read', async () => {
    blocked = [{ digest: row().digest, reason: 'malware' }];
    fs.rmSync(path.join(root(), 'apps', 'journal', '1.0.0', 'digest'));
    expect(await open()).toMatchObject({ said: expect.stringContaining('has been stopped'), told: ['stop 1.0.0'] });
  });

  it.each([
    ['fails', 'is still running'],
    ['silent', 'may still be running'],
  ] as const)('refuses a blocked one also if it cannot be stopped (%s)', async (how, now) => {
    blocked = [{ appId: 'journal', reason: 'withdrawn' }];
    stopping = how;
    const { said, ...others } = await open();
    expect(others).toEqual({ told: ['stop 1.0.0'] });
    expect(said).toContain('unsafe-app blacklist (withdrawn');
    expect(said).toContain(`'journal' ${now}: it could not be stopped. To try again: appliance runtime stop journal`);
    expect(readRuntimeRegistry()).toHaveLength(1);
  });

  it.each([
    ['other bytes', (file: string) => fs.appendFileSync(file, 'x')],
    ['another bundle', (file: string) => fs.copyFileSync(path.join(pin.home, 'journal-2.0.0.appliance.zip'), file)],
    ['nothing', (file: string) => fs.rmSync(file)],
  ])('stops one whose installed copy has become %s', async (_, change) => {
    const before = row();
    await install('2.0.0');
    const file = path.join(root(), 'installed', TARGET, 'apps.json');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...store, apps: [before] }));
    damage(change);
    stopping = 'fails';
    expect(await open()).toEqual({ said: expect.stringContaining("'journal' is still running"), told: ['stop 1.0.0'] });
    stopping = 'works';
    expect(await open()).toEqual({ said: expect.stringContaining('has been stopped'), told: ['stop 1.0.0'] });
    expect(running.size).toBe(0);
  });

  it('does not stop one because its installed copy cannot be read now', async () => {
    const copies = path.join(root(), 'preopen');
    fs.rmSync(copies, { recursive: true });
    fs.writeFileSync(copies, '');
    expect(await open()).toEqual({ said: expect.stringMatching(/^E/), told: [] });
    expect(running.size).toBe(1);
  });

  it('restarts it as the installed version, once nothing speaks against that one', async () => {
    await install('2.0.0', { publisher: 'Someone Else' });
    const { question, told: before } = await open({});
    expect(question!.subject).toMatchObject({ version: '2.0.0', publisher: 'Someone Else' });
    expect(before).toEqual([]);
    expect(running.get('journal')).toBe('1.0.0');
    const { url, told: after } = await open({ answer: { subject: question!.subject, remember: false } });
    expect(url).toMatch(PAGE);
    expect(after).toEqual(['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0']);
    expect(await open()).toMatchObject({ url, told: [] });
  });

  it('also restarts it if another bundle of that version was installed', async () => {
    await install('1.0.0', { publisher: 'Someone Else' });
    expect(await open()).toMatchObject({ told: ['stop 1.0.0', 'prepare 1.0.0', 'start 1.0.0'] });
    expect(await open()).toMatchObject({ told: [] });
  });

  it('does not start the installed version while the earlier one cannot be stopped', async () => {
    await install('2.0.0');
    stopping = 'fails';
    expect(await open()).toEqual({
      said: expect.stringMatching(
        /^The installed 2\.0\.0 was not started\. journal 1\.0\.0 is still running: it could/
      ),
      told: ['stop 1.0.0'],
    });
    expect(running.get('journal')).toBe('1.0.0');
  });

  it('leaves the earlier version alone if only the installed one is blocked', async () => {
    await install('2.0.0');
    blocked = [{ appId: 'journal', version: '2.0.0', reason: 'compromised' }];
    const { said, ...others } = await open();
    expect(others).toEqual({ told: [] });
    expect(said).toContain('unsafe-app blacklist (compromised');
    expect(said).toContain("'journal' 1.0.0, which runs, is not blocked.");
  });

  it('stops the earlier version if that is the blocked one, before it asks about the installed one', async () => {
    await install('2.0.0', { publisher: 'Someone Else' });
    blocked = [{ appId: 'journal', version: '1.0.0', reason: 'compromised' }];
    const { question, said, told: before } = await open({});
    expect(question!.subject).toMatchObject({ version: '2.0.0' });
    expect(said).toContain("'journal' 1.0.0, which ran until now, is blocked (compromised)");
    expect(before).toEqual(['stop 1.0.0']);
    expect(await open()).toMatchObject({ told: ['prepare 2.0.0', 'start 2.0.0'] });
  });

  it('asks the same about its publisher as if it did not run, and does not stop it', async () => {
    const warm = await open({});
    expect(warm.question!.subject).toMatchObject({ version: '1.0.0', digest: row().digest });
    expect(warm.question!.shown).toMatchObject({ license: 'MIT', source: 'file' });
    expect(warm.told).toEqual([]);
    expect(running.size).toBe(1);
    running.clear();
    const cold = await open({});
    expect(warm.question!.subject.running).toBe(row().digest);
    warm.question!.subject.running = null;
    expect(cold).toEqual(warm);
    warm.question!.subject.running = row().digest;
    running.set('journal', '1.0.0');
    const { url, told: after } = await open({ answer: { subject: warm.question!.subject, remember: false } });
    expect([url, after]).toEqual([expect.stringMatching(PAGE), cold.told]);
  });

  it.each([
    ['a while after it was read', 7],
    ['once it has expired', 48],
    ['long after', 24 * 40],
  ])('treats a block list that cannot be refreshed as if the app did not run, %s', async (_, hours) => {
    blocked = 'unreadable';
    vi.setSystemTime(NOW.getTime() + hours * 3_600_000);
    const warm = await open();
    expect(running.size).toBe(1);
    running.clear();
    const cold = await open();
    expect(warm.said).toBe(cold.said);
    expect(Boolean(warm.url)).toBe(Boolean(cold.url));
    expect(Boolean(cold.url)).toBe(cold.told.length > 0);
    expect(warm.told).toEqual([]);
  });

  it('starts it again if it has stopped by itself', async () => {
    running.clear();
    expect(await open()).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
  });

  it('says in a code what it needs that is not allowed any more, and only to another program', async () => {
    revokeEntitlementGrant('journal', 'port:http', { home: path.join(pin.home, 'state') });
    const grant = { id: 'port:http', control: 'published-port', value: { name: 'http', guest: 8080, protocol: 'tcp' } };
    const refused = { said: expect.stringContaining('required control is not granted'), told: [] };
    for (const command of [undefined, run]) {
      expect(await open({ accept: true, with: command })).toEqual({
        question: { error: { code: 'not-granted', grant } },
        ...refused,
      });
    }
    expect(await open({ accept: true, isTTY: true })).toEqual(refused);
  });

  it('is still not started twice by run', async () => {
    const { said, ...others } = await open({ accept: true, with: run });
    expect(others).toEqual({ told: [] });
    expect(said).toContain("runtime instance 'journal' is already running");
  });

  describe('while its VM starts, which does not say yet whether it runs', () => {
    // It ran before the computer was restarted, or its start was cut off.
    const cutOff = async (state: 'running' | 'starting') => {
      running.clear();
      await unserve();
      writeRuntimeRegistry(
        readRuntimeRegistry().map((record) => ({ ...record, state })),
        path.join(pin.home, 'state', 'registry.json')
      );
      booting = 'until up';
    };

    it.each([
      ['running', undefined],
      ['starting', undefined],
      ['starting', run],
    ] as const)('starts it, if it does not run (%s)', async (state, command) => {
      await cutOff(state);
      const { url, told } = await open({ accept: true, with: command });
      expect([url, told]).toEqual([expect.any(String), ['prepare 1.0.0', 'start 1.0.0']]);
      expect(readRuntimeRegistry()).toMatchObject([{ state: 'running' }]);
    });

    it('shows it, if it runs', async () => {
      booting = 'until up';
      expect(await open()).toEqual({ url: expect.stringMatching(PAGE), said: '', told: [] });
    });

    it('stops a blocked one', async () => {
      booting = 'until up';
      blocked = [{ appId: 'journal', reason: 'malware' }];
      expect(await open()).toEqual({
        said: expect.stringContaining('was running and has been stopped because of this'),
        told: ['stop 1.0.0'],
      });
    });

    it('does not start it twice if the VM never says, and says so', async () => {
      await cutOff('running');
      booting = 'never';
      const said = expect.stringMatching(
        /^It is not known whether 'journal' runs, .* It was not started a second time\. Try again, or stop it first: appliance runtime stop journal$/
      );
      expect(await open({ accept: true, with: run })).toEqual({ said, told: ['wait for the VM'] });
      const opening = open();
      // The page has its time, from whenever it is waited for.
      const clock = setInterval(() => vi.setSystemTime(Date.now() + 20_000), 300);
      expect(await opening.finally(() => clearInterval(clock))).toEqual({ said, told: ['wait for the VM'] });
      // It can run, and its page can be there.
      serve();
      expect(await open()).toMatchObject({ url: expect.stringMatching(PAGE), told: ['wait for the VM'] });
    });

    it('does not say that a blocked one is stopped if the VM never says', async () => {
      booting = 'never';
      stopping = 'fails';
      blocked = [{ appId: 'journal', reason: 'malware' }];
      const { url, said } = await open();
      expect(url).toBeUndefined();
      expect(said).toContain('(malware');
      expect(said).toContain("'journal' may still be running: it could not be stopped.");
    });
  });

  it.each([
    ['stops it', false],
    ['does not stop one that was started since', true],
  ])('%s with Ctrl-C in the terminal that started it', async (_, isReplaced) => {
    running.clear();
    const attached = open({ accept: true, with: (args) => runRuntimeCommand('run', withoutPrint(args)) });
    // It follows the logs by then.
    await vi.waitFor(() => expect(told).toContain('start 1.0.0'));
    await vi.waitFor(() => expect(process.stdout.write).toHaveBeenCalledWith('ready\n'));
    if (isReplaced) {
      const startedAt = new Date(NOW.getTime() + 8 * 3_600_000).toISOString();
      const records = readRuntimeRegistry().map((record) => ({ ...record, startedAt }));
      writeRuntimeRegistry(records, path.join(pin.home, 'state', 'registry.json'));
    }
    await expect((process.listeners('SIGINT').at(-1) as () => Promise<void>)()).rejects.toThrow('exit');
    expect(running.size).toBe(isReplaced ? 1 : 0);
    writeRuntimeRegistry([], path.join(pin.home, 'state', 'registry.json'));
    await attached;
  });

  it('restarts the pool at the next start if that has failed', async () => {
    await install('2.0.0');
    transport = 'virtiofs';
    hasNewShare = true;
    starting = 'waits';
    expect(await open()).toMatchObject({ told: ['stop 1.0.0', 'prepare 2.0.0', 'restart the pool'] });
    starting = 'works';
    expect(await open()).toMatchObject({ told: ['prepare 2.0.0', 'restart the pool', 'start 2.0.0'] });
    running.clear();
    expect(await open()).toMatchObject({ told: ['prepare 2.0.0', 'start 2.0.0'] });
  });

  it.each([
    ['restarts the pool', 'virtiofs', true, ['prepare 1.0.0', 'restart the pool', 'start 1.0.0']],
    ['needs no restart of a VM that is off', 'virtiofs', false, ['prepare 1.0.0', 'start 1.0.0']],
    ['needs no restart of a VM that finds it by its path', 'drvfs', true, ['prepare 1.0.0', 'start 1.0.0']],
  ] as const)('%s for another file with the same version', async (_, shares, isOn, steps) => {
    await install('1.0.0', { publisher: 'Someone else' });
    transport = shares;
    running.clear();
    poolRuns = isOn;
    expect(await open({ accept: true })).toMatchObject({ url: expect.stringMatching(PAGE), told: steps });
    running.clear();
    expect(await open({ accept: true })).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
  });

  describe('for another file with the same version, when the start was cut off', () => {
    const again = () => open({ accept: true });
    beforeEach(async () => {
      await install('1.0.0', { publisher: 'Someone else' });
      transport = 'virtiofs';
      running.clear();
    });

    it('restarts no pool that has started since, but was late', async () => {
      starting = 'is late';
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'restart the pool'] });
      expect(row().appId).toBe('journal');
      starting = 'works';
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
    });

    it('restarts no pool that someone else has restarted', async () => {
      starting = 'waits';
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'restart the pool'] });
      starting = 'works';
      poolProcess += 1;
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
    });

    it('restarts a pool that has just started, and still at the next open if that failed', async () => {
      poolRuns = false;
      starting = 'waits';
      duringPrepare = () => {
        poolRuns = true;
        poolProcess += 1;
        hasNewShare = true;
        duringPrepare = () => undefined;
      };
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'restart the pool'] });
      starting = 'works';
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'restart the pool', 'start 1.0.0'] });
    });

    it('stops no pool that has just stopped', async () => {
      duringPrepare = () => {
        poolRuns = false;
      };
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
    });

    it('still restarts it after the app was stopped', async () => {
      starting = 'waits';
      await again();
      await open({ with: () => runRuntimeCommand('stop', ['journal']) });
      expect(readRuntimeRegistry()).toEqual([]);
      starting = 'works';
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'restart the pool', 'start 1.0.0'] });
      running.clear();
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
    });

    it('still restarts it if the engine did not take the policy', async () => {
      running.clear();
      await again();
      running.clear();
      // The engine says it only at the first of the two.
      hasNewShare = true;
      takesPolicy = false;
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0'] });
      takesPolicy = true;
      expect(await again()).toMatchObject({ told: ['prepare 1.0.0', 'restart the pool', 'start 1.0.0'] });
    });
  });

  it('is not stopped by an update that has no page', async () => {
    await install('2.0.0', { page: false });
    expect(await open()).toEqual({ said: expect.stringContaining('has no web UI'), told: [] });
    expect(running.get('journal')).toBe('1.0.0');
  });

  describe.each([
    ['noted', () => undefined],
    ['not noted, by an earlier version', forgetOrigin],
  ])('in another workspace, which is %s', (_, note) => {
    const inOther = { accept: true, target: 'other' };
    beforeEach(async () => {
      await install('2.0.0', { target: 'other' });
      note();
    });
    afterEach(() => expect(running.get('journal')).toBe('1.0.0'));

    it('is not stopped because the one here is not what was installed', async () => {
      damage((file) => fs.appendFileSync(file, 'x'), 'other');
      expect(await open(inOther)).toEqual({ said: expect.not.stringContaining('stopped'), told: [] });
    });

    it('is not stopped because the one here is blocked, or both are', async () => {
      blocked = [{ appId: 'journal', version: '2.0.0', reason: 'malware' }];
      expect(await open(inOther)).toEqual({ said: expect.stringContaining('(malware'), told: [] });
      vi.setSystemTime(NOW.getTime() + 14 * 3_600_000);
      blocked = [{ appId: 'journal', reason: 'withdrawn' }];
      const { said, ...others } = await open(inOther);
      expect(others).toEqual({ told: [] });
      expect(said).toContain('(withdrawn');
      expect(said).toContain("'journal' 1.0.0, which runs in another workspace, was not stopped.");
    });

    it('is not replaced by the one here', async () => {
      const { said, ...others } = await open(inOther);
      expect(others).toEqual({ told: [] });
      expect(said).toContain('1.0.0 runs in appliance-runtime for another workspace. Stop it first');
      expect(await open()).toMatchObject({ url: expect.stringMatching(PAGE), told: [] });
    });
  });

  describe('when the files that it runs from cannot be read', () => {
    let digest: string;
    beforeEach(async () => {
      ({ digest } = row());
      await install('2.0.0');
      fs.rmSync(path.join(root(), 'apps', 'journal', '1.0.0', 'digest'));
    });

    it('checks it by what was noted at its start', async () => {
      blocked = [{ appId: 'journal', version: '2.0.0', reason: 'compromised' }];
      expect(await open()).toEqual({ said: expect.stringContaining('1.0.0, which runs, is not blocked'), told: [] });
      vi.setSystemTime(NOW.getTime() + 14 * 3_600_000);
      blocked = [{ digest, reason: 'malware' }];
      const { said, told: after } = await open();
      expect(said).toContain("'journal' 1.0.0, which ran until now, is blocked (malware)");
      expect(after).toEqual(['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0']);
    });

    it('also if they are of another version by now', async () => {
      const file = path.join(root(), 'apps', 'journal', '1.0.0', 'digest');
      fs.writeFileSync(file, row().digest);
      blocked = [{ digest, reason: 'malware' }];
      const { said, told: after } = await open();
      expect(said).toContain("'journal' 1.0.0, which ran until now, is blocked (malware)");
      expect(after).toEqual(['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0']);
    });

    it('stops it if nothing was noted either', async () => {
      forgetOrigin();
      blocked = [{ appId: 'journal', version: '2.0.0', reason: 'compromised' }];
      expect(await open()).toEqual({ said: expect.stringContaining('has been stopped'), told: ['stop 1.0.0'] });
    });
  });

  it.each([
    ['blocked', [{ appId: 'journal', version: '2.0.0', reason: 'malware' }]],
    ['one to ask about', []],
  ])('starts again if another one is installed during the check, which is %s', async (_, entries) => {
    duringFetch = async () => {
      duringFetch = () => undefined;
      blocked = entries;
      await install('2.0.0', { publisher: 'Someone Else' });
    };
    const { url, question, said, told: after } = await open();
    expect([url, after]).toEqual([undefined, []]);
    if (entries.length) expect(said).toContain('(malware');
    else expect(question!.subject).toMatchObject({ version: '2.0.0', publisher: 'Someone Else' });
    expect(running.get('journal')).toBe('1.0.0');
  });

  it('asks again about another one that was installed during the question, which holds up nothing', async () => {
    const asked: string[] = [];
    pin.question = async () => {
      asked.push(row().version);
      if (asked.length === 1) await install('2.0.0', { publisher: 'Someone Else' });
      return 'y';
    };
    const { said, ...others } = await open({ isTTY: true });
    expect(others).toEqual({
      url: expect.stringMatching(PAGE),
      told: ['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0'],
    });
    expect(asked).toEqual(['1.0.0', '2.0.0']);
    expect(said).toContain('» journal 1.0.0 is running; restarting it as the installed 2.0.0');
  });

  it.each([
    ['before it is answered', false],
    ['while the block list is read', true],
  ])('does not count an answer, nor remember it, if another version is started %s', async (_, isLate) => {
    const before = readRuntimeRegistry();
    const registry = path.join(pin.home, 'state', 'registry.json');
    await install('2.0.0', { publisher: 'Someone Else' });
    running.clear();
    writeRuntimeRegistry([], registry);
    const { question } = await open({});
    vi.setSystemTime(NOW.getTime() + 14 * 3_600_000);
    const start = () => {
      running.set('journal', '1.0.0');
      writeRuntimeRegistry(before, registry);
    };
    if (isLate) duringFetch = start;
    else start();
    const subject = { ...question!.subject, running: before[0]!.startedFrom!.digest };
    for (const remember of [false, true]) {
      const asked = await open({ answer: { subject: question!.subject, remember } });
      expect(asked).toMatchObject({ question: { subject }, told: [] });
    }
    expect(running.get('journal')).toBe('1.0.0');
    expect(row().lastWarnedAt).toBeUndefined();
    expect(await open({ answer: { subject, remember: true } })).toMatchObject({
      url: expect.stringMatching(PAGE),
      told: ['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0'],
    });
    expect(row().lastWarnedAt).toBeDefined();
  });

  it('is decided with the newest block list that was saved while it waited for another command', async () => {
    await open();
    const time = NOW.getTime() + (7 + 6) * 3_600_000;
    vi.setSystemTime(time - 60_000);
    fetched = 0;
    let opened!: ReturnType<typeof open>;
    await withInstallLock(path.join(pin.home, 'state'), 'installing notes', async () => {
      opened = open();
      // It waits, so it has read the block list, which is not due yet.
      await new Promise((resolve) => setTimeout(resolve, 200));
      vi.setSystemTime(time - 50_000);
      await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Waiting for')));
      expect(fetched).toBe(0);
      vi.setSystemTime(time + 60_000);
      generation = 4;
      blocked = [{ appId: 'journal', reason: 'malware' }];
      const policy = pin.policy as CatalogueTrustPolicy;
      await loadBlacklist({ fetcher: fetch, policy, now: new Date(), root: root(), networkInstall: false });
    });
    const { said, ...others } = await opened;
    expect(others).toEqual({ told: ['stop 1.0.0'] });
    expect(said).toContain('(malware');
  });

  it.each([
    ['once a minute in a terminal', true],
    ['once to another program', false],
  ])('waits 20 minutes to stop it while it is starting, and says so %s', async (_, isTTY) => {
    process.stderr.isTTY = isTTY;
    const minutes = (count: number) => vi.setSystemTime(NOW.getTime() + 8 * 3_600_000 + count * 60_000);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await withInstallLock(path.join(pin.home, 'state'), 'starting journal', async () => {
      minutes(0);
      const stop = runRuntimeCommand('stop', ['journal']);
      const ended = expect(stop).rejects.toThrow(
        /waited too long for .* that is starting journal\. Nothing was changed/
      );
      for (let minute = 1; minute < 20; minute += 1) {
        minutes(minute);
        await vi.waitFor(() => expect(said).toHaveBeenCalledTimes(isTTY ? minute : 1));
      }
      await pause();
      expect(said).toHaveBeenCalledTimes(isTTY ? 19 : 1);
      expect(new Set(said.mock.calls.flat())).toEqual(
        new Set([
          "'journal' is still starting; it will be stopped after that. Ctrl+C stops the waiting, and changes nothing.",
        ])
      );
      minutes(20);
      await ended;
    });
    expect(running.get('journal')).toBe('1.0.0');
    expect(readRuntimeRegistry()).toMatchObject([{ state: 'running' }]);
  });

  it('does not stop one of an earlier version if another workspace has got it since', async () => {
    forgetOrigin();
    await install('2.0.0');
    duringFetch = async () => {
      duringFetch = () => undefined;
      await install('1.0.0', { target: 'other' });
    };
    expect(await open()).toEqual({ said: expect.stringContaining('for another workspace'), told: [] });
    expect(running.get('journal')).toBe('1.0.0');
  });

  it.each([
    ['ends', false],
    ['is replaced', true],
  ])('does not show one that %s while its page is awaited', async (_, isReplaced) => {
    await unserve();
    const change = () => {
      const records = readRuntimeRegistry();
      if (isReplaced) records[0]!.startedAt = new Date().toISOString();
      else {
        ended = { state: 'exited', exitCode: 7 };
        running.clear();
        Object.assign(records[0]!, ended);
      }
      writeRuntimeRegistry(records, path.join(pin.home, 'state', 'registry.json'));
      serve();
    };
    // The page is awaited by then: nothing else is, once the engine was asked.
    duringStatus = () => {
      duringStatus = () => undefined;
      setTimeout(change, 50);
    };
    expect(await open()).toEqual({
      said: "'journal' was stopped or replaced, or has ended, while it was being opened. Try again.",
      told: [],
    });
  });

  describe('given by the name of a file', () => {
    it.each([
      ['its installed bundle', () => row().bundlePath],
      ['a copy of that', () => path.join(pin.home, 'journal-1.0.0.appliance.zip')],
    ])('is refused and stopped if it is blocked (%s)', async (_, file) => {
      blocked = [{ appId: 'journal', reason: 'malware' }];
      const { said, ...others } = await runFile(file());
      expect(others).toEqual({ told: ['stop 1.0.0'] });
      expect(said).toContain('(malware');
      expect(said).toContain("'journal' was running and has been stopped because of this.");
    });

    it('is so also if it runs and is not installed any more', async () => {
      const file = path.join(pin.home, 'journal-1.0.0.appliance.zip');
      await install('2.0.0');
      blocked = [{ appId: 'journal', version: '1.0.0', reason: 'malware' }];
      expect(await runFile(file)).toEqual({ said: expect.stringContaining('has been stopped'), told: ['stop 1.0.0'] });
    });

    it.each([
      ['other bytes', (file: string) => fs.appendFileSync(file, 'x')],
      ['another bundle', (file: string) => fs.copyFileSync(path.join(pin.home, 'journal-2.0.0.appliance.zip'), file)],
    ])('is so also if its installed bundle has become %s', async (_, change) => {
      const before = row();
      await install('2.0.0', { target: 'other' });
      damage(change);
      expect(await runFile(before.bundlePath)).toEqual({
        said: expect.stringContaining('has been stopped'),
        told: ['stop 1.0.0'],
      });
    });

    it('is not stopped because of a bundle that is neither', async () => {
      const file = await install('2.0.0', { target: 'other' });
      blocked = [{ appId: 'journal', version: '2.0.0', reason: 'malware' }];
      expect(await runFile(file)).toEqual({ said: expect.not.stringContaining('stopped'), told: [] });
      expect(running.get('journal')).toBe('1.0.0');
    });
  });

  it('keeps running if the installed version cannot be unpacked', async () => {
    await install('2.0.0');
    pin.isDiskFull = true;
    expect(await open()).toEqual({ said: expect.stringContaining('ENOSPC'), told: [] });
    expect(running.get('journal')).toBe('1.0.0');
    expect(readRuntimeRegistry()).toMatchObject([{ version: '1.0.0', state: 'running' }]);
    expect(fs.readdirSync(path.join(root(), 'apps', 'journal'))).toEqual(['1.0.0']);
    pin.isDiskFull = false;
    expect(await open()).toMatchObject({ told: ['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0'] });
  });

  it.each([
    ['fails', "runtime supervisor did not start 'journal': out of memory"],
    ['breaks', 'appliance-vm runtime start failed'],
  ] as const)(
    'is noted as stopped, with the reason, if the installed version does not start (%s)',
    async (how, reason) => {
      await install('2.0.0');
      starting = how;
      expect(await open()).toEqual({
        said: expect.stringContaining(reason),
        told: ['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0'],
      });
      expect(readRuntimeRegistry()).toMatchObject([{ version: '2.0.0', state: 'stopped', reason }]);
      starting = 'works';
      expect(await open({ accept: true, with: run })).toMatchObject({ told: ['prepare 2.0.0', 'start 2.0.0'] });
      expect(readRuntimeRegistry()).toMatchObject([{ version: '2.0.0', state: 'running' }]);
      expect(readRuntimeRegistry()[0]).not.toHaveProperty('reason');
    }
  );
});

describe('running a file with the name of an installed app', () => {
  const file = async (version: string, signed: boolean, more: object = {}) => {
    const signingKeyPath = path.join(pin.home, 'publisher.pem');
    const { privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(signingKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const { outputPath } = await writeBundle({
      outputPath: path.join(pin.home, `file-${version}.appliance.zip`),
      manifest: {
        manifest: 'v2',
        kind: 'runnable',
        type: 'container',
        name: 'journal',
        version,
        license: 'MIT',
        publisher: { name: 'Someone' },
        payload: { images: { [platform]: { path: 'payload/image.tar' } } },
        env: {},
        ...more,
      },
      files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
      ...(signed && { signingKeyPath }),
    });
    return outputPath;
  };

  it('is refused if it is from another publisher, also with the option for unknown ones', async () => {
    await install('1.0.0', { target: 'other' });
    const { said, told, url } = await runFile(await file('2.0.0', true));
    expect({ told, url }).toEqual({ told: [], url: undefined });
    expect(said).toContain("It was not started. An app with the name 'journal' from another publisher is installed");
    expect(said).toContain("in workspace 'other'. That one is not signed, and this one is.");
    expect(readRuntimeRegistry()).toEqual([]);
  });

  it('starts if neither is signed, or if it is the installed one', async () => {
    const same = await install('1.0.0');
    expect((await runFile(same)).told).toEqual(['prepare 1.0.0', 'start 1.0.0']);
    running.clear();
    expect((await runFile(await file('2.0.0', false))).told).toContain('start 2.0.0');
  });

  it('has none of the permissions of the installed one if neither is signed', async () => {
    await install('1.0.0');
    const asks = {
      ports: [{ name: 'http', guest: 8080, protocol: 'tcp', expose: 'host' }],
      ui: { type: 'web', port: 'http', path: '/' },
    };
    const { said, told } = await runFile(await file('2.0.0', false, asks));
    expect(told).toEqual([]);
    expect(said).toContain('required control is not granted: published port http');
    expect(said).toContain('Install it first, which asks for what it needs: appliance runtime install <file>');
  });
});

describe('`ps` notes what the engine says', () => {
  const ps = async () => {
    const { url: written } = await open({ with: () => runRuntimeCommand('ps', ['--json']) });
    return JSON.parse(written!);
  };
  beforeEach(async () => {
    await install('1.0.0');
    await open();
  });

  it.each([
    ['does not answer', () => (silent = true)],
    ['does not know yet what runs in the VM', () => (booting = 'never')],
    [
      'ran out of time, also if it said something and ended well by then',
      () => {
        pin.engine = () => ({
          status: 0,
          stdout: '{"running":false,"state":"stopped"}',
          error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        });
      },
    ],
  ])('and nothing else, if that %s', async (_, happens) => {
    const before = readRuntimeRegistry();
    happens();
    expect(await ps()).toMatchObject([{ state: 'running', confirmed: false }]);
    expect(await ps()).toMatchObject([{ state: 'running', confirmed: false }]);
    expect(readRuntimeRegistry()).toEqual(before);
  });

  it('within one time limit for all that it asks', async () => {
    const { engine } = pin;
    const limits: number[] = [];
    pin.engine = (args, options) => {
      limits.push((options as { timeout: number }).timeout);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      return engine(args, options);
    };
    expect(await ps()).toMatchObject([{ state: 'running', confirmed: true }]);
    expect(limits).toHaveLength(2);
    expect(limits[0]).toBeLessThanOrEqual(15_000);
    expect(limits[1]).toBeLessThanOrEqual(limits[0] - 49);
  });

  it('that it ended, or that its VM does not run', async () => {
    expect(await ps()).toMatchObject([{ state: 'running', confirmed: true }]);
    running.clear();
    ended = { state: 'exited', exitCode: 7 };
    expect(await ps()).toMatchObject([{ state: 'exited', exitCode: 7, confirmed: true }]);
    expect(readRuntimeRegistry()).toMatchObject([{ state: 'exited', exitCode: 7 }]);
    await open();
    poolRuns = false;
    expect(await ps()).toMatchObject([{ state: 'stopped', confirmed: true }]);
    expect(readRuntimeRegistry()).toMatchObject([{ state: 'stopped' }]);
  });
});

describe('an installed app after another machine became the active one', () => {
  beforeEach(async () => {
    await install('1.0.0');
    vi.stubEnv('APPLIANCE_PROFILE', 'second');
  });
  afterEach(() => vi.unstubAllEnvs());

  const list = (...args: string[]) => {
    const out: string[] = [];
    const said: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void out.push(`${line}`));
    vi.spyOn(console, 'error').mockImplementation((line) => void said.push(stripVTControlCharacters(`${line}`)));
    runRuntimeListCommand([...args, '--json']);
    const rows = JSON.parse(out.join('\n')) as { target: string; app: { appId: string; version: string } }[];
    return { rows: rows.map(({ target, app }) => `${app.appId} ${app.version} in ${target}`), said };
  };
  const deleted: string[] = [];
  const revoked: string[] = [];
  const told: string[] = [];
  /** What the person at the terminal is asked and answers. Without one there is no terminal. */
  let person: (() => Promise<string>) | null;
  beforeEach(() => void (person = null));
  const uninstall = (...args: string[]) => {
    deleted.length = revoked.length = told.length = 0;
    for (const method of ['log', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((line) => void told.push(stripVTControlCharacters(`${line}`)));
    }
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(Object.assign(Readable.from([]), { isTTY: !!person }) as never);
    process.stdout.isTTY = Boolean(person);
    if (person) pin.question = person;
    return runRuntimeUninstallCommand(
      args,
      () => undefined,
      (appId) => void revoked.push(appId),
      (appId) => void deleted.push(appId)
    );
  };
  /** Another app, as if it had been installed. */
  const other = (appId: string, name: string, target = TARGET, like = row()) =>
    upsertInstalledApp(target, { ...like, appId, name }, root());

  it('is listed, and opens', async () => {
    expect(list().rows).toEqual(['journal 1.0.0 in local']);
    expect(list('--target', 'second').rows).toEqual([]);
    expect(await open({ accept: true, target: null })).toMatchObject({ told: ['prepare 1.0.0', 'start 1.0.0'] });
    vi.stubEnv('APPLIANCE_PROFILE', 'third');
    expect(await open({ accept: true, target: null })).toMatchObject({ url: expect.stringMatching(PAGE), told: [] });
    expect((await open({ accept: true, target: 'second' })).said).toContain("was not found in workspace 'second'");
  });

  it('starts by its name', async () => {
    const started = await open({ accept: true, target: null, with: ([, ...args]) => run(['journal', ...args]) });
    expect(started.told).toEqual(['prepare 1.0.0', 'start 1.0.0']);
  });

  it('is updated where it is, and restarts', async () => {
    await open({ accept: true, target: null });
    vi.setSystemTime(NOW.getTime() + 1000);
    await install('2.0.0', { target: null });
    expect(list('--all-targets').rows).toEqual(['journal 2.0.0 in local']);
    expect((await open({ accept: true, target: null })).told).toEqual(['stop 1.0.0', 'prepare 2.0.0', 'start 2.0.0']);
  });

  it('is listed and opened once, as it was installed last, if several workspaces have it', async () => {
    vi.setSystemTime(NOW.getTime() + 1000);
    await install('2.0.0', { target: 'a name with spaces' });
    vi.setSystemTime(NOW.getTime() + 2000);
    const [one] = list().rows;
    expect(one).toMatch(/^journal 2\.0\.0 in target-/);
    expect(list().rows).toHaveLength(1);
    expect(list('--all-targets').rows).toHaveLength(2);
    expect((await open({ accept: true, target: 'a name with spaces' })).told).toEqual(['prepare 2.0.0', 'start 2.0.0']);
    // The same workspace, found by the name of its folder.
    vi.setSystemTime(NOW.getTime() + 3000);
    await install('3.0.0', { target: null });
    expect((await open({ accept: true, target: null })).told).toEqual(['stop 2.0.0', 'prepare 3.0.0', 'start 3.0.0']);
  });

  describe('in two workspaces, with something saved', () => {
    const both = ['journal 1.0.0 in local', 'journal 2.0.0 in second', 'journal-two 1.0.0 in local'];
    let bundle: string;
    beforeEach(async () => {
      const mounts = [{ name: 'data', source: 'volume' as const, guest: '/data', readOnly: false }];
      const first = row();
      bundle = first.bundlePath;
      vi.setSystemTime(NOW.getTime() + 1000);
      await install('2.0.0', { target: 'second' });
      // Only the earlier one saved something.
      writeInstalledApps(TARGET, [{ ...first, controlsSummary: { ...first.controlsSummary, mounts } }], root());
      other('journal-two', 'Journal Two');
    });
    const all = () => list('--all-targets').rows.sort();
    const isUntouched = () => {
      expect(all()).toEqual(both);
      expect([...deleted, ...revoked]).toEqual([]);
    };
    const isGone = () => {
      expect(all()).toEqual(['journal-two 1.0.0 in local']);
      expect(revoked).toEqual(['journal']);
      // The other one has the same file here.
      expect(fs.existsSync(bundle)).toBe(true);
    };

    it('stays without a terminal, and is told how to go', async () => {
      const { message } = await uninstall('journal').then(
        () => new Error('uninstalled'),
        (error: Error) => error
      );
      expect(message).toContain("Nothing was uninstalled. 'journal' is installed in 2 workspaces: local, second.");
      for (const way of ['--all-targets', '--keep-data', '--target local'])
        expect(message).toContain(`appliance runtime uninstall journal ${way}`);
      isUntouched();
    });

    it('stays when another part of Appliance names a workspace without a name', async () => {
      await expect(uninstallInstalledApp('journal', { root: root(), target: ' ', allTargets: true })).rejects.toThrow(
        'must not be empty'
      );
      isUntouched();
    });

    it('goes with --all-targets, which is a yes', async () => {
      await uninstall('journal', '--all-targets');
      expect(deleted).toEqual(['journal']);
      expect(told.join('\n')).toContain('uninstalled journal from 2 workspaces: local, second');
      isGone();
      await expect(uninstall('journal')).rejects.toThrow("Installed app 'journal' was not found.");
    });

    it('goes without a question with --keep-data', async () => {
      await uninstall('journal', '--keep-data');
      expect(deleted).toEqual([]);
      expect(told.join('\n')).toContain('from 2 workspaces: local, second; app data kept');
      isGone();
    });

    it.each(['', 'n'])('stays if the person says %j', async (answer) => {
      person = async () => answer;
      await expect(uninstall('journal')).rejects.toThrow(/^Nothing was uninstalled\.$/);
      expect(told.join('\n')).toContain('in 2 workspaces: local, second. If you uninstall it, what it has saved');
      isUntouched();
    });

    it('goes if the person says yes', async () => {
      person = async () => 'y';
      await uninstall('journal');
      expect(deleted).toEqual(['journal']);
      isGone();
    });

    it.each<[string, () => unknown]>([
      ['another workspace got it', () => install('3.0.0', { target: 'third' })],
      ['one of the two lost it', () => uninstallInstalledApp('journal', { root: root(), target: 'second' })],
      ['it was updated', () => install('3.0.0', { target: 'second' })],
      ['it went everywhere', () => uninstallInstalledApp('journal', { root: root(), allTargets: true })],
    ])('stays as it is then if %s during the question', async (_, change) => {
      let then: string[] = [];
      person = async () => {
        await change();
        then = all();
        return 'y';
      };
      await expect(uninstall('journal')).rejects.toThrow("because 'journal' changed during the question");
      expect(all()).toEqual(then);
      expect([...deleted, ...revoked]).toEqual([]);
    });

    it('goes, and not a new app that has its name for an id by then', async () => {
      const like = readInstalledApps('second', root())[0]!;
      const diary = { ...like, appId: 'old-diary', name: 'Journal' };
      const mounts = [{ name: 'data', source: 'volume' as const, guest: '/data', readOnly: false }];
      const saved = { ...diary, controlsSummary: { ...diary.controlsSummary, mounts } };
      for (const target of [TARGET, 'second']) writeInstalledApps(target, [saved], root());
      person = async () => {
        other('journal', 'Journal', 'third', like);
        return 'y';
      };
      await uninstall('journal');
      expect([deleted, revoked]).toEqual([['old-diary'], ['old-diary']]);
      expect(all()).toEqual(['journal 2.0.0 in third']);
    });

    it.each([[['--all-targets']], [['--target', 'third']]])(
      'is never another one that has its id for a name, for a program that says --by-id: %j',
      async (args) => {
        const like = row();
        for (const target of [TARGET, 'second']) writeInstalledApps(target, [], root());
        other('different', 'journal', 'third', like);
        await expect(uninstall('journal', '--by-id', ...args)).rejects.toThrow('was not found');
        expect([...deleted, ...revoked]).toEqual([]);
        expect(all()).toEqual(['different 1.0.0 in third']);
        await uninstall('journal', ...args);
        expect(revoked).toEqual(['different']);
      }
    );

    it.each([
      [['--target=second'], 'Unknown option: --target=second'],
      [['--targt', 'second'], 'Unknown option: --targt'],
      [['--target'], '--target needs a value'],
      [['--target', ' '], '--target needs a value'],
      [['--target', '--keep-data'], '--target needs a value'],
      [['--target', 'local', '--target', 'second'], '--target is there more than once'],
      [['--target', 'second', '--all-targets'], 'not both'],
      [['journal-two'], 'One app at a time'],
    ])('stays if it is not clear what is meant: %j', async (args, why) => {
      person = async () => 'y';
      await expect(uninstall('journal', ...args)).rejects.toThrow(why);
      await expect(uninstall(...args, 'journal')).rejects.toThrow();
      isUntouched();
      if (args[0] !== 'journal-two') expect(() => list(...args)).toThrow(why);
      if (args.includes('--all-targets')) return;
      // Nor is another copy opened or started.
      for (const command of [undefined, run]) {
        const opened = await open({
          accept: true,
          target: null,
          with: (given) => (command ?? runRuntimeOpen)([...withoutPrint(given), ...args]),
        });
        expect(opened).toEqual({ said: expect.stringContaining(why), told: [] });
      }
    });
  });

  it('is asked about also if it has only a folder of its own', async () => {
    await install('2.0.0', { target: 'second' });
    const folder = installedAppDataDirectory(TARGET, 'journal', root());
    fs.mkdirSync(folder, { recursive: true });
    await expect(uninstall('journal')).rejects.toThrow('in 2 workspaces');
    expect(fs.existsSync(folder)).toBe(true);
    await uninstall('journal', '--all-targets');
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('is uninstalled from two workspaces without a question if it saved nothing', async () => {
    await install('2.0.0', { target: 'second' });
    await uninstall('journal');
    expect(list('--all-targets').rows).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it('is uninstalled from the one workspace that has it without a question, with its data', async () => {
    const mounts = [{ name: 'data', source: 'volume' as const, guest: '/data', readOnly: false }];
    writeInstalledApps(TARGET, [{ ...row(), controlsSummary: { ...row().controlsSummary, mounts } }], root());
    await uninstall('journal');
    expect(deleted).toEqual(['journal']);
    expect(told.join('\n')).toMatch(/uninstalled journal$/);
  });

  it('is uninstalled only where --target says, and its data stays for the others', async () => {
    await install('2.0.0', { target: 'second' });
    await uninstall('journal', '--target', 'second');
    expect(deleted).toEqual([]);
    expect(list('--all-targets').rows).toEqual(['journal 1.0.0 in local']);
  });

  it('is named by its id if another one has the same name', async () => {
    other('notes-a', 'Notes');
    other('notes-b', 'Notes', 'second');
    const why = "More than one installed app fits 'notes'. Use one of these instead: notes-a, notes-b";
    await expect(uninstall('notes')).rejects.toThrow(why);
    expect([...deleted, ...revoked]).toEqual([]);
    expect(list().rows).toHaveLength(3);
    // An id is never taken for a name.
    other('x', 'notes-a');
    await uninstall('notes-a');
    expect(list().rows).toEqual(['x 1.0.0 in local', 'journal 1.0.0 in local', 'notes-b 1.0.0 in second'].sort());
  });

  it('is not kept out of where it goes by one that only has its id for a name', async () => {
    other('x', 'Diary', 'third');
    other('y', 'journal', 'third');
    await install('2.0.0', { target: null });
    expect(list('--all-targets').rows).toContain('journal 2.0.0 in local');
  });

  it('never goes to the workspace of another one that has its id for a name', async () => {
    const like = row();
    writeInstalledApps(TARGET, [], root());
    other('x', 'journal', 'third', like);
    await install('2.0.0', { target: null });
    expect(list('--all-targets').rows.sort()).toEqual(['journal 2.0.0 in second', 'x 1.0.0 in third']);
  });

  it('is the one whose install ended last, and not the one whose install began last', async () => {
    writeInstalledApps(TARGET, [], root());
    const file = (version: string) => path.join(pin.home, `journal-${version}.appliance.zip`);
    await install('2.0.0', { target: 'elsewhere' });
    writeInstalledApps('elsewhere', [], root());
    const options = { root: root(), verifiedBlacklist: null, grantAll: true };
    await installBundle(file('1.0.0'), {
      ...options,
      target: 'third',
      confirmUnknownPublisher: async () => {
        vi.setSystemTime(NOW.getTime() + 60_000);
        if (readInstalledApps('second', root()).length === 0)
          await installBundle(file('2.0.0'), { ...options, target: 'second', acceptUnknownPublisher: true });
        vi.setSystemTime(NOW.getTime() + 120_000);
        return true;
      },
    });
    expect(list('--all-targets').rows).toHaveLength(2);
    expect(list().rows).toEqual(['journal 1.0.0 in third']);
  });

  it('is listed also if the records of another workspace are damaged', async () => {
    fs.mkdirSync(path.join(root(), 'installed', 'broken'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'installed', 'broken', 'apps.json'), '{');
    const { rows, said } = list();
    expect(rows).toEqual(['journal 1.0.0 in local']);
    expect(said).toEqual([expect.stringContaining('Installed-app store is unreadable')]);
    await expect(uninstall('journal')).rejects.toThrow('unreadable');
    expect([...deleted, ...revoked]).toEqual([]);
  });

  it('is listed also if the file of another one is gone', async () => {
    await install('2.0.0', { target: 'second' });
    other('gone', 'Gone', 'second');
    const gone = { ...row(), appId: 'gone', bundlePath: path.join(root(), 'bundles', 'gone.appliance.zip') };
    upsertInstalledApp('second', gone, root());
    const { rows, said } = list();
    expect(rows).toHaveLength(1);
    expect(said).toHaveLength(1);
  });

  it('is never read from the disk of a machine', async () => {
    const planted = { ...row(), appId: 'planted', name: 'Planted' };
    const body = JSON.stringify({ schema: 'appliance.installed-apps/v1', apps: [planted] });
    const places = [path.join(pin.home, 'vm'), path.join(pin.home, 'state', 'vm')].flatMap((vms) =>
      ['second', 'appliance-runtime'].flatMap((vm) => [
        path.join(vms, vm, 'installed', 'second'),
        path.join(vms, vm, 'runtime', 'installed', 'second'),
        path.join(vms, vm, 'data', '.appliance', 'runtime', 'installed', 'second'),
      ])
    );
    for (const place of places) {
      fs.mkdirSync(place, { recursive: true });
      fs.writeFileSync(path.join(place, 'apps.json'), body);
    }
    // Nor does a link among the records lead there.
    if (process.platform !== 'win32') fs.symlinkSync(places[0]!, path.join(root(), 'installed', 'linked'));
    const grants = readEntitlementStore({ home: path.join(pin.home, 'state') }).records;
    expect(list().rows).toEqual(['journal 1.0.0 in local']);
    expect(list('--all-targets').rows).toEqual(['journal 1.0.0 in local']);
    const opened = await open({ accept: true, target: null, with: () => runRuntimeOpen(['planted', '--print']) });
    expect(opened).toEqual({ said: "installed app 'planted' was not found", told: [] });
    await expect(uninstall('planted')).rejects.toThrow('was not found');
    expect([...deleted, ...revoked]).toEqual([]);
    expect(readEntitlementStore({ home: path.join(pin.home, 'state') }).records).toEqual(grants);
  });
});
