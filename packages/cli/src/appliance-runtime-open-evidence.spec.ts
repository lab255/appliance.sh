import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicaliseJson, type CatalogueEntry, type CatalogueTrustPolicy } from '@appliance.sh/sdk';

// The command under test reads the pinned key, the real home and, for the
// default home, the login Keychain. All are replaced: a throwaway key pair, and
// two temporary directories. The runtime root is not under the home, which is
// what makes entitlements use files; and nothing here may start a process, so
// a mistake in that fails the test before it reaches `security`. Windows needs
// its own tools to make a file private, and those may run.
const pin = vi.hoisted(() => ({
  policy: { keys: {} as Record<string, string>, generationFloor: 2 },
  home: '',
}));
vi.mock('@appliance.sh/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@appliance.sh/sdk')>()),
  PINNED_CATALOGUE_TRUST: pin.policy,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => `${pin.home}/home`,
}));
vi.mock('./utils/runtime-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/runtime-registry.js')>()),
  runtimeRoot: () => `${pin.home}/state/runtime`,
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const refuse = (command: string) => {
    throw new Error(`this test must not start ${command}`);
  };
  const spawnSync = ((command: string, ...rest: [string[]]) =>
    process.platform === 'win32' && ['whoami', 'icacls'].includes(command)
      ? original.spawnSync(command, ...rest)
      : refuse(command)) as typeof original.spawnSync;
  return {
    ...original,
    exec: refuse,
    execSync: refuse,
    execFile: refuse,
    execFileSync: refuse,
    fork: refuse,
    spawn: refuse,
    spawnSync,
  };
});
vi.mock('./utils/fs-acl.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/fs-acl.js')>()),
  restrictWindowsAcl: vi.fn(),
}));
// The first step after the publisher check. Reaching it is what "opens" means
// here; no engine and no VM is ever asked for anything.
const REACHED_START = 'reached the start of the app';
vi.mock('./utils/runtime-wsl-egress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/runtime-wsl-egress.js')>()),
  runtimeEgressCapability: () => {
    throw new Error(REACHED_START);
  },
}));

import { runRuntimeCommand } from './appliance-runtime';
import { installBundle } from './appliance-runtime-install';
import { tinyOciTar } from './utils/bundle-oci-fixture';
import { writeBundle } from './utils/bundle-write';
import { readDevSigningKey } from './utils/bundle-sign';
import { readInstalledApps } from './utils/installed-apps';

const TARGET = 'local';
const INSTALLED_AT = new Date('2026-10-02T00:00:00Z');
const WARNING = 'Unknown Publisher acknowledgement required';
const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';

let catalogueKey: KeyObject;
let catalogueKeyId: string;
let blocked: Array<Record<string, string>>;

function signed(payload: object, role: 'index' | 'blacklist') {
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from(`appliance/${role}\0`), digest]), catalogueKey);
  return {
    json: JSON.stringify(payload),
    signature: JSON.stringify({ alg: 'ed25519', keyId: catalogueKeyId, role, sig: sig.toString('base64url') }),
  };
}

/** What a fetch at `now` leaves on disk: a signed index, valid from the 1st for 14 days. */
function saveIndex(generation: number, entries: CatalogueEntry[]) {
  const { json, signature } = signed(
    {
      schema: 'appliance.catalogue-index/v1',
      generation,
      issuedAt: '2026-10-01T00:00:00Z',
      expiresAt: '2026-10-15T00:00:00Z',
      entries,
    },
    'index'
  );
  const directory = path.join(pin.home, 'state', 'catalogue');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'verified-cli-index.json'),
    JSON.stringify({
      indexJson: json,
      signatureJson: signature,
      highestGeneration: generation,
      maxSeenWallClock: '2026-10-01T00:00:00Z',
    })
  );
}

const runtime = () => path.join(pin.home, 'state', 'runtime');
const row = () => readInstalledApps(TARGET, runtime())[0]!;

/** `appliance runtime run journal`, and how it ended. */
async function open(at: string, ...args: string[]): Promise<string> {
  vi.setSystemTime(new Date(at));
  const said: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line) => void said.push(String(line)));
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);
  await expect(runRuntimeCommand('run', ['journal', '--target', TARGET, '--json', ...args])).rejects.toThrow('exit');
  return stripVTControlCharacters(said.join('\n'));
}

/** A signed Journal, listed at generation 8 and installed from that listing. */
async function installListed(tier: CatalogueEntry['publisher']['tier'] = 'first-party'): Promise<CatalogueEntry> {
  const { privateKey } = generateKeyPairSync('ed25519');
  const signingKeyPath = path.join(pin.home, 'publisher.pem');
  fs.writeFileSync(signingKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const { keyId, publicKeyWire: publicKey } = readDevSigningKey(signingKeyPath);
  const { outputPath, digest, manifest } = await writeBundle({
    outputPath: path.join(pin.home, 'journal.appliance.zip'),
    manifest: {
      manifest: 'v2',
      kind: 'runnable',
      type: 'container',
      name: 'journal',
      version: '1.2.0',
      license: 'MIT',
      description: 'Private daily notes.',
      publisher: { name: 'Appliance' },
      payload: { images: { [platform]: { path: 'payload/image.tar' } } },
      env: {},
    },
    files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
    signingKeyPath,
  });
  const entry: CatalogueEntry = {
    appId: 'journal',
    name: 'Journal',
    version: manifest.version,
    description: 'Private daily notes.',
    license: 'MIT',
    paid: false,
    categories: [],
    bundle: { url: 'https://journal.example.test/', digest },
    publisher: { name: 'Appliance', tier, keyId, publicKey },
  };
  saveIndex(8, [entry]);
  const policy: CatalogueTrustPolicy = pin.policy;
  const installed = await installBundle(outputPath, {
    target: TARGET,
    root: runtime(),
    policy,
    now: INSTALLED_AT,
    verifiedBlacklist: null,
    acceptUnknownPublisher: tier === 'unknown',
  });
  expect(installed).toMatchObject({
    publisher: { tier },
    verification: { signature: 'valid', indexBound: { generation: 8 } },
  });
  return entry;
}

beforeEach(() => {
  pin.home = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-open-evidence-'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  catalogueKey = privateKey;
  catalogueKeyId = `ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`;
  pin.policy.keys = { [catalogueKeyId]: `ed25519:${raw.toString('base64url')}` };
  blocked = [];
  vi.useFakeTimers({ toFake: ['Date'], now: INSTALLED_AT });
  // Only the blacklist is ever fetched on open, dated by the test's clock.
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/catalogue/blacklist.json')) throw new Error(`unexpected request: ${url}`);
    const { json, signature } = signed(
      {
        schema: 'appliance.blacklist/v1',
        generation: 3,
        issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        entries: blocked,
      },
      'blacklist'
    );
    return url.includes('.sig?')
      ? new Response(signature)
      : new Response(json, { headers: { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) } });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(pin.home, { recursive: true, force: true });
});

describe('opening an app that was installed from the catalogue', () => {
  it('opens without a warning at the generation it was installed at, and at a later one', async () => {
    const entry = await installListed();
    expect(await open('2026-10-03T00:00:00Z')).toBe(REACHED_START);
    saveIndex(9, [entry]);
    expect(await open('2026-10-04T00:00:00Z')).toBe(REACHED_START);
    expect(row().lastWarnedAt).toBeUndefined();
  });

  it.each([
    ['a newer version replaced it', '2026-10-04T00:00:00Z', 'newer'],
    ['it was taken down', '2026-10-04T00:00:00Z', 'gone'],
    ['the saved index has expired', '2026-10-16T00:00:00Z', 'expired'],
    ['there is no saved index', '2026-10-04T00:00:00Z', 'no index'],
  ])('warns, and opens once that is accepted, when %s', async (_, at, change) => {
    const entry = await installListed();
    if (change === 'newer') {
      const bundle = { ...entry.bundle, digest: `sha256:${'9'.repeat(64)}` };
      saveIndex(9, [{ ...entry, version: '1.3.0', bundle }]);
    }
    if (change === 'gone') saveIndex(9, []);
    if (change === 'no index') fs.rmSync(path.join(pin.home, 'state', 'catalogue'), { recursive: true });

    expect(await open(at)).toContain(WARNING);
    expect(await open(at, '--accept-unknown-publisher')).toBe(REACHED_START);
    // Accepted for that one run. Remembered, it is not asked again for 30 days.
    expect(await open(at)).toContain(WARNING);
    expect(await open(at, '--remember-unknown-publisher')).toBe(REACHED_START);
    expect(await open(at)).toBe(REACHED_START);
    const days = (count: number) => new Date(Date.parse(at) + count * 86_400_000).toISOString();
    expect(await open(days(29))).toBe(REACHED_START);
    expect(await open(days(30))).toContain(WARNING);
    // What was recorded at install is not rewritten.
    expect(row()).toMatchObject({
      publisher: { tier: 'first-party' },
      verification: { indexBound: { generation: 8 } },
    });
  });

  it('warns when the index no longer vouches for the publisher', async () => {
    const entry = await installListed();
    saveIndex(9, [{ ...entry, publisher: { ...entry.publisher, tier: 'unknown' } }]);
    expect(await open('2026-10-04T00:00:00Z')).toContain(WARNING);
  });

  it('stops warning when the evidence is back', async () => {
    const entry = await installListed();
    saveIndex(9, []);
    expect(await open('2026-10-04T00:00:00Z')).toContain(WARNING);
    saveIndex(10, [entry]);
    expect(await open('2026-10-05T00:00:00Z')).toBe(REACHED_START);
  });

  it('still refuses a blocked app, whatever is accepted', async () => {
    await installListed();
    saveIndex(9, []);
    blocked = [{ appId: 'journal', reason: 'malware' }];
    expect(await open('2026-10-04T00:00:00Z', '--accept-unknown-publisher')).toContain('unsafe-app blacklist (malware');
  });

  it.each([
    ['', { license: 'GPL-3.0' }],
    [', when it became a paid one', { license: 'LicenseRef-Proprietary', paid: true }],
  ])('still refuses an entry for these bytes that contradicts them%s', async (_, change) => {
    const entry = await installListed();
    saveIndex(9, [{ ...entry, ...change }]);
    for (const accept of [[], ['--accept-unknown-publisher'], ['--remember-unknown-publisher']]) {
      expect(await open('2026-10-04T00:00:00Z', ...accept)).toContain(
        'does not match its current catalogue index entry'
      );
    }
  });

  it('warns when the entry became a paid one that says the same', async () => {
    const entry = await installListed();
    saveIndex(9, [{ ...entry, paid: true }]);
    expect(await open('2026-10-04T00:00:00Z')).toContain(WARNING);
  });

  it('still refuses changed bytes', async () => {
    await installListed();
    const file = path.join(runtime(), 'installed', TARGET, 'apps.json');
    const other = `sha256:${'0'.repeat(64)}`;
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    store.apps[0].digest = other;
    fs.writeFileSync(file, JSON.stringify(store));
    expect(await open('2026-10-04T00:00:00Z', '--accept-unknown-publisher')).toContain('integrity check failed');
  });
});
