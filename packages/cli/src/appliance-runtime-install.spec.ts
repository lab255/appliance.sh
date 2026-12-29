import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PINNED_CATALOGUE_TRUST,
  type CatalogueBlacklist,
  type CatalogueIndex,
  type InstalledApp,
  type VerifiedCatalogue,
} from '@appliance.sh/sdk';
import {
  BlacklistedBundleError,
  OtherBundleError,
  installProblem,
  readLocal,
  UnknownPublisherError,
  assertBlacklistStaleness,
  blacklistRefreshDue,
  formatInstalledAppsTable,
  installBundle,
  runRuntimeInstallCommand,
  unknownPublisherWarningDue,
  uninstallInstalledApp,
} from './appliance-runtime-install';
import { EntitlementGrantRequiredError, wslCooperativeGrantWarning } from './appliance-runtime-entitlements';
import { describeRuntimeApp } from './appliance-runtime-open';
import { readDevSigningKey } from './utils/bundle-sign';
import { latestEntitlement, readEntitlementStore } from './utils/entitlements';
import {
  immutableBundlePath,
  listInstalledTargets,
  readInstalledApps,
  upsertInstalledApp,
} from './utils/installed-apps';
import { tinyOciTar } from './utils/bundle-oci-fixture';
import { writeBundle } from './utils/bundle-write';

vi.mock('./utils/fs-acl.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./utils/fs-acl.js')>();
  return { ...original, restrictWindowsAcl: vi.fn() };
});

const roots: string[] = [];

it('shows the WSL bypass warning only for cooperative egress grants', () => {
  const details = {
    appId: 'journal',
    version: '1.0.0',
    license: 'MIT',
    upgrade: false,
    grants: [
      {
        id: 'egress:api.example.test',
        control: 'egress-host' as const,
        value: { host: 'api.example.test', ports: [443] },
        approvedAt: '2026-08-29T00:00:00.000Z',
      },
    ],
    requiredGrantIds: ['egress:api.example.test'],
  };
  expect(wslCooperativeGrantWarning(details, 'win32', 'cooperative')).toContain('WSL cooperative mode is bypassable');
  expect(wslCooperativeGrantWarning(details, 'win32', 'strict')).toBeNull();
  expect(wslCooperativeGrantWarning(details, 'darwin', 'cooperative')).toBeNull();
});

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function unsignedBundle(directory: string) {
  const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  return writeBundle({
    outputPath: path.join(directory, 'journal.appliance.zip'),
    manifest: {
      manifest: 'v2',
      kind: 'runnable',
      type: 'container',
      name: 'journal',
      version: '1.2.0',
      license: 'MIT',
      description: 'Private daily notes.',
      publisher: { name: 'Local developer' },
      payload: { images: { [platform]: { path: 'payload/image.tar' } } },
      env: {},
    },
    files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
  });
}

async function controlledBundle(directory: string, version: string, hosts: string[]) {
  const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  return writeBundle({
    outputPath: path.join(directory, `journal-${version}.appliance.zip`),
    manifest: {
      manifest: 'v2',
      kind: 'runnable',
      type: 'container',
      name: 'journal',
      version,
      license: 'MIT',
      description: 'Private daily notes.',
      publisher: { name: 'Local developer' },
      payload: { images: { [platform]: { path: 'payload/image.tar' } } },
      env: {},
      network: { egress: hosts.map((host) => ({ host, ports: [443] })) },
      mounts: [{ name: 'data', source: 'volume', guest: '/data', readOnly: false }],
    },
    files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
  });
}

function blacklist(appId: string): VerifiedCatalogue<CatalogueBlacklist> {
  return {
    payload: {
      schema: 'appliance.blacklist/v1',
      generation: 4,
      issuedAt: '2026-08-27T00:00:00.000Z',
      expiresAt: '2026-09-03T00:00:00.000Z',
      entries: [{ appId, reason: 'compromised' }],
    },
    envelope: { alg: 'ed25519', keyId: `ed25519:sha256:${'1'.repeat(64)}`, role: 'blacklist', sig: 'x' },
    stale: false,
    verifiedAt: '2026-08-28T00:00:00.000Z',
  };
}

describe('runtime install', () => {
  it('stores a fresh install under the NTFS-safe immutable bundle name', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const bundle = await unsignedBundle(directory);
    const installed = await installBundle(bundle.outputPath, {
      root,
      target: 'local',
      acceptUnknownPublisher: true,
      verifiedBlacklist: null,
    });
    const expected = immutableBundlePath(bundle.digest, root);
    const stored = JSON.parse(fs.readFileSync(path.join(root, 'installed', 'local', 'apps.json'), 'utf8')) as {
      apps: InstalledApp[];
    };
    expect(path.basename(installed.bundlePath)).toBe(`sha256-${bundle.digest.slice('sha256:'.length)}.appliance.zip`);
    expect(installed.bundlePath).toBe(expected);
    expect(fs.existsSync(expected)).toBe(true);
    expect(stored.apps[0]?.bundlePath).toBe(expected);
  });

  it('requires explicit acceptance for an unsigned local bundle', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const bundle = await unsignedBundle(directory);
    await expect(
      installBundle(bundle.outputPath, { root: path.join(directory, 'runtime'), verifiedBlacklist: null })
    ).rejects.toBeInstanceOf(UnknownPublisherError);
    expect(fs.existsSync(immutableBundlePath(bundle.digest, path.join(directory, 'runtime')))).toBe(false);
  });

  it('refuses a bundle selected by the verified blacklist', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const bundle = await unsignedBundle(directory);
    await expect(
      installBundle(bundle.outputPath, {
        root: path.join(directory, 'runtime'),
        acceptUnknownPublisher: true,
        verifiedBlacklist: blacklist('journal'),
      })
    ).rejects.toBeInstanceOf(BlacklistedBundleError);
  });

  it('reports a valid signature without current index evidence as valid Unknown Publisher', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const { privateKey } = generateKeyPairSync('ed25519');
    const keyFile = path.join(directory, 'publisher.pem');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const key = readDevSigningKey(keyFile);
    const unsigned = await unsignedBundle(directory);
    const signed = await writeBundle({
      outputPath: path.join(directory, 'signed.appliance.zip'),
      manifest: unsigned.manifest,
      files: [
        {
          path: 'payload/image.tar',
          data: tinyOciTar(process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64'),
        },
      ],
      signingKeyPath: keyFile,
    });
    const policy = {
      ...PINNED_CATALOGUE_TRUST,
      keys: { ...PINNED_CATALOGUE_TRUST.keys, [key.keyId]: key.publicKeyWire },
    };
    const signerOnly = await installBundle(signed.outputPath, {
      root: path.join(directory, 'runtime'),
      verifiedBlacklist: null,
      policy,
    }).catch((cause: unknown) => cause);
    expect(signerOnly).toBeInstanceOf(UnknownPublisherError);
    expect((signerOnly as UnknownPublisherError).details.signature).toBe('invalid');
    const error = await installBundle(signed.outputPath, {
      root: path.join(directory, 'runtime'),
      verifiedBlacklist: null,
      policy,
      bundlePublicKeys: { [key.keyId]: key.publicKeyWire },
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(UnknownPublisherError);
    expect((error as UnknownPublisherError).details.signature).toBe('valid');
  });

  it('refreshes the block list after six hours, installs with none that expired, and opens for seven more days', () => {
    const verified = blacklist('journal');
    expect(blacklistRefreshDue(verified, new Date('2026-08-28T05:59:59.000Z'))).toBe(false);
    expect(blacklistRefreshDue(verified, new Date('2026-08-28T06:00:00.000Z'))).toBe(true);
    const at = (when: string, networkInstall: boolean, preOpen: boolean) => () =>
      assertBlacklistStaleness(verified, new Date(when), networkInstall, preOpen);
    expect(at('2026-09-03T00:00:00.000Z', true, false)).not.toThrow();
    expect(at('2026-09-03T00:00:00.001Z', true, false)).toThrow(
      "The saved list of blocked apps has expired, and no new one could be read. Check the internet connection and the computer's clock, and try again."
    );
    expect(at('2026-09-10T00:00:00.000Z', false, true)).not.toThrow();
    expect(at('2026-09-10T00:00:00.001Z', false, true)).toThrow('more than seven days stale');
    // An install from a file has never had such a limit.
    expect(at('2026-12-01T00:00:00.000Z', false, false)).not.toThrow();
  });

  it('accepts HTTPS only for URL installs', async () => {
    await expect(installBundle('http://journal.appliance.zip', { verifiedBlacklist: null })).rejects.toThrow(
      'must use HTTPS'
    );
  });

  it('refuses a catalogue digest mismatch before recording the app', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const bundle = await unsignedBundle(directory);
    const url = 'https://journal.appliance.zip/';
    const entry = {
      appId: 'journal',
      name: 'Journal',
      version: '1.2.0',
      description: 'Private daily notes.',
      license: 'MIT',
      publisher: { name: 'Local developer', tier: 'known' as const },
      paid: false,
      categories: [],
      bundle: { url, digest: `sha256:${'9'.repeat(64)}` },
    };
    const index: VerifiedCatalogue<CatalogueIndex> = {
      payload: {
        schema: 'appliance.catalogue-index/v1',
        generation: 8,
        issuedAt: '2026-08-27T00:00:00.000Z',
        expiresAt: '2026-09-03T00:00:00.000Z',
        entries: [entry],
      },
      envelope: { alg: 'ed25519', keyId: `ed25519:sha256:${'1'.repeat(64)}`, role: 'index', sig: 'x' },
      stale: false,
      verifiedAt: '2026-08-28T00:00:00.000Z',
    };
    const bytes = fs.readFileSync(bundle.outputPath);
    await expect(
      installBundle(url, {
        root: path.join(directory, 'runtime'),
        verifiedIndex: index,
        verifiedBlacklist: null,
        fetcher: async () => new Response(bytes, { status: 200 }),
      })
    ).rejects.toThrow('Catalogue digest mismatch');
  });

  it('requires a grant prompt before installing controlled bytes', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const bundle = await controlledBundle(directory, '1.0.0', ['api.example.test']);
    await expect(
      installBundle(bundle.outputPath, { root, acceptUnknownPublisher: true, verifiedBlacklist: null })
    ).rejects.toBeInstanceOf(EntitlementGrantRequiredError);
    expect(readInstalledApps('local', root)).toEqual([]);
    expect(fs.existsSync(immutableBundlePath(bundle.digest, root))).toBe(false);
  });

  it('uses an isolated runtime home for Windows install validation without a credential helper', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-win32-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const unsigned = await unsignedBundle(directory);
    const controlled = await controlledBundle(directory, '1.0.0', ['api.example.test']);
    // Seed the key while the host platform is still active so this regression
    // can mock backend selection without invoking host-incompatible ACL tools.
    readEntitlementStore({ home: root });

    const { privateKey } = generateKeyPairSync('ed25519');
    const keyFile = path.join(directory, 'publisher-win32.pem');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const key = readDevSigningKey(keyFile);
    const signed = await writeBundle({
      outputPath: path.join(directory, 'signed-win32.appliance.zip'),
      manifest: unsigned.manifest,
      files: [
        {
          path: 'payload/image.tar',
          data: tinyOciTar(process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64'),
        },
      ],
      signingKeyPath: keyFile,
    });
    const policy = {
      ...PINNED_CATALOGUE_TRUST,
      keys: { ...PINNED_CATALOGUE_TRUST.keys, [key.keyId]: key.publicKeyWire },
    };
    const url = 'https://journal.appliance.zip/';
    const index: VerifiedCatalogue<CatalogueIndex> = {
      payload: {
        schema: 'appliance.catalogue-index/v1',
        generation: 8,
        issuedAt: '2026-08-27T00:00:00.000Z',
        expiresAt: '2026-09-03T00:00:00.000Z',
        entries: [
          {
            appId: 'journal',
            name: 'Journal',
            version: '1.2.0',
            description: 'Private daily notes.',
            license: 'MIT',
            publisher: { name: 'Local developer', tier: 'known' as const },
            paid: false,
            categories: [],
            bundle: { url, digest: `sha256:${'9'.repeat(64)}` },
          },
        ],
      },
      envelope: { alg: 'ed25519', keyId: `ed25519:sha256:${'1'.repeat(64)}`, role: 'index', sig: 'x' },
      stale: false,
      verifiedAt: '2026-08-28T00:00:00.000Z',
    };
    const bytes = fs.readFileSync(unsigned.outputPath);
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(installBundle(unsigned.outputPath, { root, verifiedBlacklist: null })).rejects.toBeInstanceOf(
        UnknownPublisherError
      );
      await expect(
        installBundle(unsigned.outputPath, {
          root,
          acceptUnknownPublisher: true,
          verifiedBlacklist: blacklist('journal'),
        })
      ).rejects.toBeInstanceOf(BlacklistedBundleError);
      await expect(installBundle(signed.outputPath, { root, verifiedBlacklist: null, policy })).rejects.toBeInstanceOf(
        UnknownPublisherError
      );
      await expect(installBundle('http://journal.appliance.zip', { root, verifiedBlacklist: null })).rejects.toThrow(
        'must use HTTPS'
      );
      await expect(
        installBundle(url, {
          root,
          verifiedIndex: index,
          verifiedBlacklist: null,
          fetcher: async () => new Response(bytes, { status: 200 }),
        })
      ).rejects.toThrow('Catalogue digest mismatch');
      await expect(
        installBundle(controlled.outputPath, {
          root,
          acceptUnknownPublisher: true,
          verifiedBlacklist: null,
        })
      ).rejects.toBeInstanceOf(EntitlementGrantRequiredError);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('prompts only for an upgrade delta and preserves unchanged approval times', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-install-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const initial = await controlledBundle(directory, '1.0.0', ['api.example.test']);
    await installBundle(initial.outputPath, {
      root,
      acceptUnknownPublisher: true,
      verifiedBlacklist: null,
      grantAll: true,
      now: new Date('2026-06-01T00:00:00.000Z'),
    });
    const before = latestEntitlement(readEntitlementStore({ home: root }).records, 'journal')!;
    const upgraded = await controlledBundle(directory, '1.1.0', ['api.example.test', 'sync.example.test']);
    let prompted: string[] = [];
    await installBundle(upgraded.outputPath, {
      root,
      acceptUnknownPublisher: true,
      verifiedBlacklist: null,
      now: new Date('2026-07-01T00:00:00.000Z'),
      confirmEntitlementGrants: async (details) => {
        prompted = details.grants.map((grant) => grant.id);
        return prompted;
      },
    });
    expect(prompted).toEqual(['egress:sync.example.test']);
    const after = latestEntitlement(readEntitlementStore({ home: root }).records, 'journal')!;
    expect(after.version).toBe('1.1.0');
    expect(after.grants.find((grant) => grant.id === 'egress:api.example.test')?.approvedAt).toBe(
      before.grants.find((grant) => grant.id === 'egress:api.example.test')?.approvedAt
    );
  });
});

describe('runtime install --expect-digest', () => {
  const url = 'https://journal.appliance.zip/';
  let directory: string;
  let root: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-expect-'));
    roots.push(directory);
    root = path.join(directory, 'runtime');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** Signed, with one permission that is required and one that is not. */
  async function release(version: string) {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signingKeyPath = path.join(directory, `${version}.pem`);
    fs.writeFileSync(signingKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const key = readDevSigningKey(signingKeyPath);
    const { manifest } = await controlledBundle(directory, version, ['api.example.test']);
    const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
    const { digest, outputPath } = await writeBundle({
      outputPath: path.join(directory, `signed-${version}.appliance.zip`),
      manifest,
      files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
      signingKeyPath,
    });
    const publisher = { name: 'Local developer', tier: 'known' as const, keyId: key.keyId };
    const entry = {
      appId: 'journal',
      name: 'Journal',
      version,
      description: 'Private daily notes.',
      license: 'MIT',
      publisher: { ...publisher, publicKey: key.publicKeyWire },
      paid: false,
      categories: [],
      bundle: { url, digest },
    };
    return { digest, outputPath, bytes: fs.readFileSync(outputPath), entry };
  }
  type Release = Awaited<ReturnType<typeof release>>;
  /** From the catalogue that has `listed`, and a server that has `served`. */
  const get = (listed: Release | null, served: Release, options: Parameters<typeof installBundle>[1]) => {
    const fetcher = vi.fn(async () => new Response(served.bytes));
    const verifiedIndex: VerifiedCatalogue<CatalogueIndex> = {
      payload: {
        schema: 'appliance.catalogue-index/v1',
        generation: 8,
        issuedAt: '2026-08-27T00:00:00.000Z',
        expiresAt: '2026-09-03T00:00:00.000Z',
        entries: listed ? [listed.entry] : [],
      },
      envelope: { alg: 'ed25519', keyId: `ed25519:sha256:${'1'.repeat(64)}`, role: 'index', sig: 'x' },
      stale: false,
      verifiedAt: '2026-08-28T00:00:00.000Z',
    };
    const done = installBundle(url, { root, verifiedIndex, verifiedBlacklist: null, fetcher, ...options });
    return { done, fetcher, verifiedIndex };
  };
  /** All files there are, and what is in them. */
  const files = () =>
    fs.existsSync(root)
      ? fs
          .readdirSync(root, { recursive: true, withFileTypes: true })
          .filter((each) => each.isFile())
          .map((each) => path.join(each.parentPath, each.name))
          .map((file) => [file, fs.readFileSync(file).toString('base64')])
      : [];

  it('installs the file that it downloaded and compared, and downloads no other', async () => {
    const first = await release('1.2.0');
    const { done, fetcher } = get(first, first, { expectDigest: first.digest, grantAll: true });
    const installed = await done;
    expect(installed).toMatchObject({ version: '1.2.0', digest: first.digest });
    expect(fs.readFileSync(installed.bundlePath).equals(first.bytes)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refuses a release from after it was looked at, and leaves all as it was', async () => {
    const [first, next] = [await release('1.2.0'), await release('1.3.0')];
    await get(first, first, { grantAll: true }).done;
    const before = files();
    expect(before.length).toBeGreaterThan(1);
    const options = { expectDigest: first.digest, grantAll: true };
    for (const [listed, served] of [
      [next, next],
      [next, first],
      [first, next],
      [null, first],
    ] as const) {
      await expect(get(listed, served, options).done).rejects.toBeInstanceOf(OtherBundleError);
      expect(files()).toEqual(before);
    }
    // Without the digest, the next one takes its place.
    expect((await get(next, next, { grantAll: true }).done).version).toBe('1.3.0');
  });

  it('refuses another file, before it asks anything', async () => {
    const [first, next] = [await release('1.2.0'), await release('1.3.0')];
    const confirmUnknownPublisher = vi.fn(async () => true);
    const options = { root, verifiedBlacklist: null, grantAll: true, confirmUnknownPublisher };
    const install = (expectDigest: string) => installBundle(next.outputPath, { ...options, expectDigest });
    await expect(install(first.digest)).rejects.toBeInstanceOf(OtherBundleError);
    expect(confirmUnknownPublisher).not.toHaveBeenCalled();
    expect(files()).toEqual([]);
    expect(await install(next.digest)).toMatchObject({ version: '1.3.0' });
  });

  it('takes only an approval that is about what this one asks for', async () => {
    const first = await release('1.2.0');
    const [required, optional] = ['egress:api.example.test', 'mount:data'];
    const approve = (...approvedGrantIds: string[]) =>
      get(first, first, { expectDigest: first.digest, approvedGrantIds }).done;
    await expect(approve(required, 'egress:other.example.test')).rejects.toThrow('does not ask for');
    await expect(approve(optional)).rejects.toThrow('required and was not approved');
    await expect(approve()).rejects.toThrow('required and was not approved');
    expect(readInstalledApps('local', root)).toEqual([]);
    expect(fs.existsSync(immutableBundlePath(first.digest, root))).toBe(false);
    expect((await approve(required)).digest).toBe(first.digest);
    // It has that one already, and still asks for it.
    expect((await approve(required, optional)).digest).toBe(first.digest);
  });

  it('is an error if it is written in any other way', async () => {
    const digest = `sha256:${'1'.repeat(64)}`;
    const none = path.join(directory, 'none.appliance.zip');
    for (const args of [
      [none, '--expect-digest'],
      ['--expect-digest', none],
      [none, '--expect-digest', '--json'],
      [none, '--expect-digest', digest.slice(7)],
      [none, '--expect-digest', digest.toUpperCase()],
      [none, `--expect-digest=${digest}`],
      [none, '--expect-digests', digest],
      [none, '--expect-digest', digest, '--expect-digest', digest],
    ])
      await expect(runRuntimeInstallCommand(args)).rejects.toThrow('--expect-digest takes one digest');
    for (const [args, why] of [
      [[none, '--expectDigest', digest], 'Unknown option: --expectDigest'],
      [[none, '--expect_digest', digest, '--json'], 'Unknown option: --expect_digest'],
      [['--digest', digest, none], 'Unknown option: --digest'],
      [[none, '--target=local'], 'Unknown option: --target=local'],
      [[none, '--expect-digest', digest, `sha256:${'2'.repeat(64)}`], 'One app at a time'],
      [[none, none], 'One app at a time'],
      [[none, '--target', '--json'], '--target needs a value'],
      [[none, '--grant-id'], '--grant-id needs a value'],
    ] as const)
      await expect(runRuntimeInstallCommand([...args])).rejects.toThrow(why);
  });

  it('still takes all that the desktop apps and scripts give it', async () => {
    for (const home of ['HOME', 'USERPROFILE']) vi.stubEnv(home, directory);
    expect(os.homedir()).toBe(directory);
    const missing = path.join(directory, 'missing.appliance.zip');
    const flags = ['--json', '--accept-unknown-publisher', '--desktop', '--grant-selection', '--grant-all'];
    const args = [missing, '--target', 'local', ...flags, '--grant-id', 'mount:data', '--grant-id', 'egress:x'];
    await expect(runRuntimeInstallCommand(args)).rejects.toThrow('ENOENT');
  });

  it('says in a code that it is another one', async () => {
    for (const home of ['HOME', 'USERPROFILE']) vi.stubEnv(home, directory);
    expect(os.homedir()).toBe(directory);
    const { outputPath } = await release('1.2.0');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const digest = ['--expect-digest', `sha256:${'1'.repeat(64)}`];
    for (const args of [
      [outputPath, ...digest],
      [...digest, outputPath],
    ]) {
      log.mockClear();
      await expect(runRuntimeInstallCommand(args)).rejects.toBeInstanceOf(OtherBundleError);
      expect(log).not.toHaveBeenCalled();
      await expect(runRuntimeInstallCommand([...args, '--json'])).rejects.toBeInstanceOf(OtherBundleError);
      expect(log.mock.calls).toEqual([['{"error":{"code":"changed"}}']]);
    }
  });

  it('says in a code why a file can’t be installed', async () => {
    for (const home of ['HOME', 'USERPROFILE']) vi.stubEnv(home, directory);
    expect(os.homedir()).toBe(directory);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const text = path.join(directory, 'text.appliance.zip');
    fs.writeFileSync(text, 'This is no archive.');
    for (const [file, code] of [
      [path.join(directory, 'missing.appliance.zip'), 'no-file'],
      [path.join(text, 'below.appliance.zip'), 'no-file'],
      [text, 'not-an-app'],
      [directory, 'not-an-app'],
    ]) {
      log.mockClear();
      await expect(runRuntimeInstallCommand([file])).rejects.toMatchObject({ code });
      expect(log).not.toHaveBeenCalled();
      await expect(runRuntimeInstallCommand([file, '--json'])).rejects.toMatchObject({ code });
      expect(log.mock.calls).toEqual([[JSON.stringify({ error: { code } })]]);
    }
  });

  it('blames a file of this computer for what is in it, and not one that was downloaded', async () => {
    const first = await release('1.2.0');
    const text = path.join(directory, 'text.appliance.zip');
    fs.writeFileSync(text, 'This is no archive.');
    const code = (error: unknown) => installProblem(error);
    const served = { ...first, bytes: fs.readFileSync(text) };
    // Another try can get a good one.
    expect(await get(first, served, { grantAll: true }).done.catch(code)).toBeUndefined();
    expect(await get(first, served, { expectDigest: first.digest }).done.catch(code)).toBeUndefined();
    // Whether or not there is a list to look it up in.
    const { done, verifiedIndex } = get(first, first, { grantAll: true });
    expect((await done).digest).toBe(first.digest);
    for (const index of [verifiedIndex, { ...verifiedIndex, stale: true }]) {
      const options = { root, verifiedIndex: index, verifiedBlacklist: null };
      expect(await installBundle(text, options).catch(code)).toBe('not-an-app');
    }
  });

  it('does not blame the file for what the system refused', () => {
    const read = (error: Error) => {
      try {
        return readLocal(() => {
          throw error;
        });
      } catch (thrown) {
        return installProblem(thrown);
      }
    };
    expect(read(Object.assign(new Error('EACCES'), { code: 'EACCES', syscall: 'open' }))).toBe('not-allowed');
    expect(read(Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'read' }))).toBeUndefined();
    expect(read(new Error('Invalid ZIP: EOCD not found.'))).toBe('not-an-app');
  });

  it('has a code only for what it knows', () => {
    const system = (code: string) => Object.assign(new Error(code), { code, syscall: 'write' });
    expect(installProblem(system('ENOSPC'))).toBe('disk-full');
    expect(installProblem(system('EACCES'))).toBe('not-allowed');
    expect(installProblem(new BlacklistedBundleError('org.example.app', 'malware', '2026-12-01'))).toBe('blocked');
    for (const other of [system('EIO'), new Error('ENOSPC'), 'disk-full', null, undefined])
      expect(installProblem(other)).toBeUndefined();
  });
});

describe('runtime uninstall/list', () => {
  function app(root: string, target: string): InstalledApp {
    return {
      appId: 'journal',
      version: '1.2.0',
      name: 'Journal',
      license: 'MIT',
      publisher: { name: 'Local developer', tier: 'unknown' },
      digest: `sha256:${'1'.repeat(64)}`,
      bundlePath: immutableBundlePath(`sha256:${'1'.repeat(64)}`, root),
      installedAt: '2026-08-28T00:00:00.000Z',
      source: target === 'local' ? 'file' : 'https://journal.appliance.zip/',
      verification: { signature: 'unsigned' },
      controlsSummary: {
        egressHosts: [],
        mounts: [],
        publishedPorts: [],
        resources: {},
        serviceCount: 1,
        serviceNames: [],
      },
    };
  }

  it('keeps the immutable bundle until the last target uninstalls it', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-uninstall-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const local = app(root, 'local');
    fs.mkdirSync(path.dirname(local.bundlePath), { recursive: true });
    fs.writeFileSync(local.bundlePath, 'immutable');
    const extracted = path.join(root, 'apps', local.appId, local.version);
    fs.mkdirSync(extracted, { recursive: true });
    fs.writeFileSync(path.join(extracted, 'payload'), 'runtime payload');
    upsertInstalledApp('local', local, root);
    upsertInstalledApp('cloud', app(root, 'cloud'), root);
    await uninstallInstalledApp('Journal', { target: 'local', root });
    expect(fs.existsSync(local.bundlePath)).toBe(true);
    expect(fs.existsSync(extracted)).toBe(true);
    await uninstallInstalledApp('journal', { target: 'cloud', root });
    expect(fs.existsSync(local.bundlePath)).toBe(false);
    expect(fs.existsSync(extracted)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('uninstalls an owner-read-only immutable bundle', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-uninstall-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const installed = app(root, 'local');
    fs.mkdirSync(path.dirname(installed.bundlePath), { recursive: true });
    fs.writeFileSync(installed.bundlePath, 'immutable', { mode: 0o400 });
    fs.chmodSync(installed.bundlePath, 0o400);
    upsertInstalledApp('local', installed, root);

    await uninstallInstalledApp('journal', { target: 'local', root });

    expect(fs.existsSync(installed.bundlePath)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('lists and uninstalls a pre-existing legacy immutable bundle', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-uninstall-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const bundle = await unsignedBundle(directory);
    const legacy = path.join(root, 'bundles', `${bundle.digest}.appliance.zip`);
    const installed = { ...app(root, 'local'), digest: bundle.digest, bundlePath: legacy };
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.copyFileSync(bundle.outputPath, legacy);
    upsertInstalledApp('local', installed, root);

    const listed = listInstalledTargets(root).flatMap((group) =>
      group.apps.map((listedApp) => ({ target: group.target, app: listedApp }))
    );
    expect(listed).toHaveLength(1);
    const listedApp = listed[0]!.app;
    expect(listedApp.bundlePath).toBe(legacy);
    expect(formatInstalledAppsTable(listed)).toContain('local\tJournal\t1.2.0');
    expect(describeRuntimeApp('journal', 'local', { installed: listedApp })).toMatchObject({
      appId: 'journal',
      version: '1.2.0',
    });

    await uninstallInstalledApp('journal', { target: 'local', root });
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('deletes stored data with the app, unless told to keep it or it cannot be deleted', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-uninstall-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const base = app(root, 'local');
    const mounts = [{ name: 'data', source: 'volume' as const, guest: '/data', readOnly: false }];
    const install = () =>
      upsertInstalledApp('local', { ...base, controlsSummary: { ...base.controlsSummary, mounts } }, root);
    const deleted: string[] = [];
    const deleteData = (appId: string) => void deleted.push(appId);
    install();
    await uninstallInstalledApp('journal', { target: 'local', root, deleteData, keepData: true });
    expect(deleted).toEqual([]);
    install();
    const broken = () => {
      throw new Error('VM is off');
    };
    await expect(uninstallInstalledApp('journal', { target: 'local', root, deleteData: broken })).rejects.toThrow(
      /still installed: VM is off/
    );
    expect(readInstalledApps('local', root)).toHaveLength(1);
    await uninstallInstalledApp('journal', { target: 'local', root, deleteData });
    expect(deleted).toEqual(['journal']);
  });

  it('never deletes a non-canonical bundle path during uninstall', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-uninstall-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const external = path.join(directory, 'user-owned.appliance.zip');
    fs.writeFileSync(external, 'keep me');
    const installed = { ...app(root, 'local'), bundlePath: external };
    upsertInstalledApp('local', installed, root);
    await uninstallInstalledApp('journal', { target: 'local', root });
    expect(fs.readFileSync(external, 'utf8')).toBe('keep me');
  });

  it('revokes effective policy even when the app is already stopped', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-uninstall-'));
    roots.push(directory);
    const root = path.join(directory, 'runtime');
    const installed = app(root, 'local');
    upsertInstalledApp('local', installed, root);
    const revoked: string[] = [];

    await uninstallInstalledApp('journal', {
      target: 'local',
      root,
      revokePolicy: (appId) => revoked.push(appId),
    });

    expect(revoked).toEqual(['journal']);
  });

  it('formats the per-target CLI table', () => {
    const row = app('/tmp/runtime', 'local');
    expect(formatInstalledAppsTable([{ target: 'local', app: row }])).toBe(
      'TARGET\tAPP\tVERSION\tLICENSE\tPUBLISHER\tINSTALLED\n' +
        'local\tJournal\t1.2.0\tMIT\tUnknown Publisher\t2026-08-28T00:00:00.000Z'
    );
  });

  it('re-warns an unknown publisher after the 30-day RFC cadence', () => {
    const row = app('/tmp/runtime', 'local');
    expect(unknownPublisherWarningDue(row, new Date('2026-09-01T00:00:00.000Z'))).toBe(true);
    row.lastWarnedAt = '2026-08-28T00:00:00.000Z';
    expect(unknownPublisherWarningDue(row, new Date('2026-09-01T00:00:00.000Z'))).toBe(false);
    expect(unknownPublisherWarningDue(row, new Date('2026-09-28T00:00:00.000Z'))).toBe(true);
  });
});
import { generateKeyPairSync } from 'node:crypto';

it.each(['known', 'unknown'] as const)(
  'installs using the canonical %s publisher key without granting catalogue signer bundle authority',
  async (tier) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-publisher-'));
    roots.push(directory);
    const unsigned = await unsignedBundle(directory);
    const { privateKey } = generateKeyPairSync('ed25519');
    const keyFile = path.join(directory, 'publisher.pem');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const key = readDevSigningKey(keyFile);
    const bundle = await writeBundle({
      outputPath: path.join(directory, 'signed.appliance.zip'),
      manifest: unsigned.manifest,
      files: [
        { path: 'payload/image.tar', data: tinyOciTar(process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64') },
      ],
      signingKeyPath: keyFile,
    });
    const verifiedIndex: VerifiedCatalogue<CatalogueIndex> = {
      payload: {
        schema: 'appliance.catalogue-index/v1',
        generation: 8,
        issuedAt: '2026-10-01T00:00:00Z',
        expiresAt: '2026-10-08T00:00:00Z',
        entries: [
          {
            appId: bundle.manifest.name,
            name: 'Journal',
            version: bundle.manifest.version,
            license: bundle.manifest.license!,
            description: 'Notes',
            paid: false,
            categories: ['collaboration'],
            bundle: { url: 'https://example.test/journal.zip', digest: bundle.digest },
            publisher: { name: bundle.manifest.publisher.name, tier, keyId: key.keyId, publicKey: key.publicKeyWire },
          },
        ],
      },
      envelope: {
        alg: 'ed25519',
        role: 'index',
        keyId: `ed25519:sha256:${'a'.repeat(64)}`,
        sig: 'test-only-preverified',
      },
      stale: false,
      verifiedAt: '2026-10-03T00:00:00Z',
    };
    const options = {
      root: path.join(directory, 'runtime'),
      verifiedIndex,
      verifiedBlacklist: null,
      now: new Date('2026-10-03'),
    };
    if (tier === 'unknown')
      await expect(installBundle(bundle.outputPath, options)).rejects.toBeInstanceOf(UnknownPublisherError);
    const installed = await installBundle(bundle.outputPath, {
      ...options,
      acceptUnknownPublisher: tier === 'unknown',
    });
    expect(installed.publisher.tier).toBe(tier);
    expect(installed.verification.signature).toBe('valid');
  }
);
