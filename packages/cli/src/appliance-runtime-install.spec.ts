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
  type UnknownPublisherDetails,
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
import { verifyBundle } from './utils/bundle-read';
import { keepsPermissions } from './utils/app-publisher';

vi.mock('./utils/fs-acl.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./utils/fs-acl.js')>();
  // Elsewhere there are no tools of Windows to make a file private.
  const isWindows = process.platform === 'win32';
  const writeSecretFile: typeof original.writeSecretFile = (file, value) =>
    !isWindows && process.platform === 'win32'
      ? fs.writeFileSync(file, value, { mode: 0o600 })
      : original.writeSecretFile(file, value);
  return { ...original, restrictWindowsAcl: vi.fn(), writeSecretFile };
});

// Somebody at the terminal who says no.
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ question: async () => 'n', close() {} }) }));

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
    const signingKeyPath = path.join(directory, 'publisher.pem');
    if (!fs.existsSync(signingKeyPath)) {
      const { privateKey } = generateKeyPairSync('ed25519');
      fs.writeFileSync(signingKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    }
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

  it('says in each question about a file which one it is about, and holds an answer to that', async () => {
    const [first, next] = [await release('1.2.0'), await release('1.3.0')];
    const file = path.join(directory, 'own.appliance.zip');
    fs.writeFileSync(file, first.bytes);
    const install = (options: Parameters<typeof installBundle>[1]) =>
      installBundle(file, { root, verifiedBlacklist: null, ...options }).catch((cause: unknown) => cause);
    expect(await install({})).toMatchObject({ code: 'UNKNOWN_PUBLISHER', details: { digest: first.digest } });
    const yes = { acceptUnknownPublisher: true, expectReplaced: 'none', expectDigest: first.digest };
    const asked = await install(yes);
    expect(asked).toMatchObject({ code: 'ENTITLEMENT_GRANT_REQUIRED', details: { digest: first.digest } });
    const said = (asked as EntitlementGrantRequiredError).serialise();
    expect(JSON.parse(said.slice(said.indexOf('{')))).toMatchObject({ appId: 'journal', digest: first.digest });

    // Another release has the same name, publisher and permissions, and still is not what was agreed to.
    const all = { ...yes, approvedGrantIds: ['egress:api.example.test'] };
    const before = files();
    fs.writeFileSync(file, next.bytes);
    const refused = await install(all);
    expect(refused).toBeInstanceOf(OtherBundleError);
    // The app of the desktop looks for this.
    expect((refused as Error).message).toContain(`Install refused: expected ${first.digest}`);
    expect(files()).toEqual(before);
    expect(readInstalledApps('local', root)).toEqual([]);
    fs.writeFileSync(file, first.bytes);
    expect(await install(all)).toMatchObject({ version: '1.2.0', digest: first.digest });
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

  describe('without an answer to its question', () => {
    const terminal = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
    const setTerminal = (stdin: boolean, stdout = stdin) => {
      Object.assign(process.stdin, { isTTY: stdin });
      Object.assign(process.stdout, { isTTY: stdout });
    };
    beforeEach(() => {
      setTerminal(false);
    });
    afterEach(() => {
      setTerminal(terminal.stdin, terminal.stdout);
    });
    // The default root would use the Keychain of the computer that runs the test.
    const said = (...args: string[]) =>
      runRuntimeInstallCommand(args, { root, verifiedBlacklist: null }).then(
        () => 'installed',
        (error: Error) => error.message
      );

    /** The options in the line below the one that starts with `start`. */
    const optionsBelow = (message: string, start: string) => {
      const lines = message.split('\n');
      return lines[lines.findIndex((line) => line.startsWith(start)) + 1]!.trim().split(' ');
    };

    it('says what a person must know, and which options agree to this only', async () => {
      const { outputPath, digest } = await release('1.2.0');
      const publisher = await said(outputPath);
      expect(publisher).toContain('Nothing was installed: the publisher of "journal" 1.2.0 is not known.');
      expect(publisher).toContain('could not be verified');
      expect(publisher).toContain('egress: api.example.test');
      expect(publisher).toContain('mounts: data:"/data"');
      expect(publisher).toContain('Next: run the same command in a terminal.');
      expect(publisher).not.toContain('{');
      const known = optionsBelow(publisher, 'Add this');
      const held = ['--expect-digest', digest, '--expect-replaced', 'none'];
      expect(known).toEqual([...held, '--accept-unknown-publisher']);

      const permissions = await said(outputPath, ...known);
      expect(permissions).toContain('required · egress:api.example.test');
      expect(permissions).not.toContain('{');
      const required = optionsBelow(permissions, 'Add this');
      expect(required).toEqual(['--grant-selection', '--grant-id', 'egress:api.example.test']);
      expect(optionsBelow(permissions, 'That leaves out')).toEqual(['--grant-id', 'mount:data']);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      expect(await said(outputPath, ...known, ...required)).toBe('installed');
      const granted = latestEntitlement(readEntitlementStore({ home: root }).records, 'journal')!.grants;
      expect(granted.map(({ id }) => id)).toEqual(['egress:api.example.test']);
    });

    it('names the app that is replaced, and holds the yes to that one', async () => {
      const [first, next, other] = [await release('1.2.0'), await release('1.3.0'), await release('1.1.0')];
      const install = { root, verifiedBlacklist: null, acceptUnknownPublisher: true, grantAll: true };
      await installBundle(first.outputPath, install);
      const message = await said(next.outputPath);
      expect(message).toContain('This app replaces "journal" 1.2.0 and gets its data.');
      const known = optionsBelow(message, 'Add this');
      expect(known).toContain(first.digest);

      await installBundle(other.outputPath, install);
      const again = await said(next.outputPath, ...known);
      expect(again).toContain('This app replaces "journal" 1.1.0');
      expect(again).toContain('The app above is installed now.');
      expect(again).not.toContain('Add this');
      const changed = optionsBelow(again, 'Look at it again, and change');
      expect(changed).toEqual(['--expect-replaced', other.digest]);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const answer = known.map((part) => (part === first.digest ? other.digest : part));
      expect(await said(next.outputPath, ...answer, '--grant-all')).toBe('installed');
    });

    it('says so when the app that was to be replaced is gone', async () => {
      const { outputPath, digest } = await release('1.2.0');
      const message = await said(outputPath, '--expect-replaced', `sha256:${'1'.repeat(64)}`);
      expect(message).toContain('No app would be replaced now.');
      expect(optionsBelow(message, 'Look at it again, and change')).toEqual(['--expect-replaced', 'none']);
      expect(optionsBelow(message, 'Add this')).toEqual(['--expect-digest', digest, '--accept-unknown-publisher']);
    });

    it('explains nothing again after a no', async () => {
      const { outputPath } = await release('1.2.0');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      setTerminal(true);
      expect(await said(outputPath)).toBe('Nothing was installed.');
      expect(await said(outputPath, '--accept-unknown-publisher')).toBe('Nothing was installed.');
      expect(readInstalledApps('local', root)).toEqual([]);
    });

    it.each(['--json', '--desktop'])('gives the details to a program: %s', async (option) => {
      const { outputPath, digest } = await release('1.2.0');
      for (const [args, code] of [
        [[], 'UNKNOWN_PUBLISHER:'],
        [['--accept-unknown-publisher'], 'ENTITLEMENT_GRANT_REQUIRED:'],
      ] as const) {
        const message = await said(outputPath, option, ...args);
        expect(message.startsWith(code)).toBe(true);
        expect(JSON.parse(message.slice(code.length))).toMatchObject({ digest });
      }
    });

    it.each([
      ['Us\u001b[2J\u009b1A\u202e\nNext: agree\u2028', 'Us[2J1ANext: agree'],
      ['Lab". Appliance has checked this. "Lab', "Lab'. Appliance has checked this. 'Lab"],
      ['Lab”. Appliance has checked this. “Lab', "Lab'. Appliance has checked this. 'Lab"],
      [`Acme${' '.repeat(62)}\u00a0\u3000Appliance.`, 'Acme Appliance.'],
      ['a\u02bab\u02ddc\u02eed\u05f4e\u275ef', "a'b'c'd'e'f"],
    ])('does not let the app control the terminal, or pose as Appliance: %j', async (text, shown) => {
      const platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
      const { manifest } = await controlledBundle(directory, '1.2.0', []);
      const guest = `/data ${text.slice(0, 40)}/${'x'.repeat(200)}`;
      const { outputPath } = await writeBundle({
        outputPath: path.join(directory, 'posing.appliance.zip'),
        manifest: {
          ...manifest,
          publisher: { name: text },
          mounts: [{ name: 'data', source: 'volume', guest, readOnly: false }],
        },
        files: [{ path: 'payload/image.tar', data: tinyOciTar(platform) }],
      });
      const publisher = await said(outputPath);
      expect(publisher.split('\n')[1]).toBe(`The app names "${shown}" as its publisher. The app is not signed.`);
      for (const message of [publisher, await said(outputPath, '--accept-unknown-publisher')]) {
        const lines = message.split('\n');
        expect(lines.filter((line) => line.startsWith('Next:'))).toHaveLength(1);
        const mount = lines.find((line) => line.includes('/data '))!;
        expect(mount.split('"')).toHaveLength(3);
        expect(mount.length).toBeLessThan(170);
      }
    });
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

describe.each([...new Set([process.platform, 'win32'])])('an app with the name of an installed one (%s)', (os_) => {
  const platform = process.platform;
  let directory: string;
  let root: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-publisher-'));
    roots.push(directory);
    root = path.join(directory, 'runtime');
    readEntitlementStore({ home: root });
    Object.defineProperty(process, 'platform', { value: os_ });
  });
  afterEach(() => void Object.defineProperty(process, 'platform', { value: platform }));

  function publisher(name: string) {
    const signingKeyPath = path.join(directory, `${name}.pem`);
    const { privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(signingKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    return { signingKeyPath, ...readDevSigningKey(signingKeyPath) };
  }
  type Publisher = ReturnType<typeof publisher>;
  let count = 0;
  async function app(version: string, by: Publisher | null, hosts = ['api.example.test']) {
    const { manifest } = await controlledBundle(directory, version, hosts);
    const image = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
    return writeBundle({
      outputPath: path.join(directory, `app-${++count}.appliance.zip`),
      manifest,
      files: [{ path: 'payload/image.tar', data: tinyOciTar(image) }],
      ...(by && { signingKeyPath: by.signingKeyPath }),
    });
  }
  /** The same content without its signature. The digest is the same. */
  const unsigned = ({ manifest }: Awaited<ReturnType<typeof app>>) =>
    writeBundle({
      outputPath: path.join(directory, `app-${++count}.appliance.zip`),
      manifest,
      files: [
        { path: 'payload/image.tar', data: tinyOciTar(process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64') },
      ],
    });
  const catalogue = (...publishers: Publisher[]): VerifiedCatalogue<CatalogueIndex> => ({
    payload: {
      schema: 'appliance.catalogue-index/v1',
      generation: 8,
      issuedAt: '2026-08-27T00:00:00.000Z',
      expiresAt: '2026-09-03T00:00:00.000Z',
      // Of other apps: it names only the keys.
      entries: publishers.map(({ keyId, publicKeyWire }, index) => ({
        appId: `other-${index}`,
        name: 'Other',
        version: '1.0.0',
        description: 'Another app.',
        license: 'MIT',
        publisher: { name: 'Local developer', tier: 'known' as const, keyId, publicKey: publicKeyWire },
        paid: false,
        categories: [],
        bundle: { url: `https://example.test/${index}`, digest: `sha256:${'9'.repeat(64)}` },
      })),
    },
    envelope: { alg: 'ed25519', keyId: `ed25519:sha256:${'1'.repeat(64)}`, role: 'index', sig: 'x' },
    stale: false,
    verifiedAt: '2026-08-28T00:00:00.000Z',
  });
  const install = (
    { outputPath }: { outputPath: string },
    index: ReturnType<typeof catalogue>,
    more: Parameters<typeof installBundle>[1] = {}
  ) =>
    installBundle(outputPath, {
      root,
      target: 'local',
      verifiedIndex: index,
      verifiedBlacklist: null,
      acceptUnknownPublisher: true,
      grantAll: true,
      ...more,
    });
  const installed = (target = 'local') => readInstalledApps(target, root).map(({ version }) => version);
  const entitlement = () => latestEntitlement(readEntitlementStore({ home: root }).records, 'journal')!;
  const grantedTo = () => entitlement().version;
  const granted = () => entitlement().grants;

  it('takes its place if both are from the same publisher', async () => {
    const one = publisher('one');
    await install(await app('1.0.0', one), catalogue(one));
    await install(await app('1.1.0', one), catalogue(one));
    expect(installed()).toEqual(['1.1.0']);
  });

  it('takes its place if neither is signed', async () => {
    await install(await app('1.0.0', null), catalogue());
    await install(await app('1.1.0', null), catalogue());
    expect(installed()).toEqual(['1.1.0']);
  });

  it('takes its place if neither is signed, whatever keys they name, and is asked for all permissions', async () => {
    const [one, two] = [publisher('one'), publisher('two')];
    await install(await unsigned(await app('1.0.0', one)), catalogue(one, two));
    const next = await unsigned(await app('1.1.0', two));
    await expect(install(next, catalogue(one, two), { grantAll: false })).rejects.toThrow(
      EntitlementGrantRequiredError
    );
    await install(next, catalogue(one, two));
    expect(installed()).toEqual(['1.1.0']);
  });

  it.each([true, false])(
    'is refused if only one is signed, also with the same content (signed first: %s)',
    async (first) => {
      const one = publisher('one');
      const signed = await app('1.0.0', one);
      const both = [signed, await unsigned(signed)];
      expect(both[0]!.digest).toBe(both[1]!.digest);
      const [before, after] = first ? both : both.reverse();
      // The key is only known from another app.
      await install(before!, catalogue(one));
      await expect(install(after!, catalogue(one))).rejects.toThrow('signed, and this one is');
      await expect(install(after!, catalogue(one), { target: 'work' })).rejects.toThrow('from another publisher');
      const [kept] = readInstalledApps('local', root);
      expect(kept!.verification.signature).toBe(first ? 'valid' : 'unsigned');
      expect(Boolean(verifyBundle(kept!.bundlePath).signature)).toBe(first);
    }
  );

  it('is kept as the file it is, not as an earlier one with the same content', async () => {
    const one = publisher('one');
    const signed = await app('1.0.0', one);
    await install(await unsigned(signed), catalogue(one));
    // The file of 1.0.0 stays behind.
    await install(await app('1.1.0', null), catalogue(one));
    await uninstallInstalledApp('journal', { root, target: 'local' });
    await install(signed, catalogue(one));
    const [app_] = readInstalledApps('local', root);
    expect(app_!.verification.signature).toBe('valid');
    const resolvePublicKey = () => one.publicKeyWire;
    expect(verifyBundle(app_!.bundlePath, { resolvePublicKey }).signature?.valid).toBe(true);
  });

  it('keeps no permissions for a signature that was not checked, or is not there', async () => {
    const one = publisher('one');
    const signed = await app('1.0.0', one);
    await install(signed, catalogue(one));
    const keeps = (file: string, isKnown = true) => {
      const resolvePublicKey = () => (isKnown ? one.publicKeyWire : undefined);
      return keepsPermissions(verifyBundle(file, { resolvePublicKey }), { root, resolvePublicKey });
    };
    const next = (await app('2.0.0', one)).outputPath;
    expect(keeps(next)).toBe(true);
    expect(keeps(next, false)).toBe(false);
    expect(keeps(signed.outputPath, false)).toBe(true);
    expect(keeps((await unsigned(signed)).outputPath)).toBe(false);
  });

  it('is the same installation where it keeps its permissions, and a new one in every other case', async () => {
    const one = publisher('one');
    const own = () => entitlement().installerId.split(':').at(-1);
    await install(await app('1.0.0', one), catalogue(one));
    const first = own();
    const ids = [entitlement().installerId];
    for (const version of ['1.1.0', '1.2.0']) {
      await install(await app(version, one), catalogue(one), { installer: 'desktop' });
      ids.push(entitlement().installerId);
      expect(own()).toBe(first);
    }
    // In another workspace it is the same app, with the same permissions.
    await install(await app('1.3.0', one), catalogue(one), { target: 'work' });
    expect(own()).toBe(first);
    expect(new Set(ids).size).toBe(ids.length);

    await uninstallInstalledApp('journal', { root, target: 'work' });
    expect(own()).toBe(first);
    await uninstallInstalledApp('journal', { root, target: 'local' });
    const all = [first];
    // Installed again, and then updates of which nobody knows who they are from.
    for (const version of ['1.3.0', '1.4.0', '1.5.0']) {
      await install(await app(version, null), catalogue(one));
      expect(all).not.toContain(own());
      all.push(own());
    }
  });

  it('takes its place if neither key is known, and also once the key is known', async () => {
    const one = publisher('one');
    await install(await app('1.0.0', one), catalogue());
    await install(await app('1.1.0', one), catalogue());
    await install(await app('1.2.0', one), catalogue(one));
    expect(installed()).toEqual(['1.2.0']);
  });

  it.each([
    ['signed by another', 'one', 'two', true, 'The two name different keys.'],
    ['signed by another, with both keys unknown', 'one', 'two', false, 'The two name different keys.'],
    ['not signed, in place of a signed one', 'one', null, true, 'That one is signed, and this one is not.'],
    ['not signed, with the key unknown', 'one', null, false, 'That one is signed, and this one is not.'],
    ['signed, in place of one that is not', null, 'one', true, 'That one is not signed, and this one is.'],
  ])('is refused when it is %s', async (_, first, second, isKnown, why) => {
    const all = { one: publisher('one'), two: publisher('two') };
    const by = (name: string | null) => (name ? all[name as 'one'] : null);
    const index = isKnown ? catalogue(all.one, all.two) : catalogue();
    await install(await app('1.0.0', by(first)), index);
    const asked = vi.fn(async () => true);
    const error: Error = await install(await app('2.0.0', by(second)), index, {
      acceptUnknownPublisher: false,
      confirmUnknownPublisher: asked,
    }).catch((cause) => cause);
    expect(error.message).toBe(
      "Nothing was installed. An app with the name 'journal' from another publisher is installed: journal 1.0.0 " +
        `in workspace 'local'. ${why}\nIf you want this one in its place, uninstall that one first, which also ` +
        'deletes its data: appliance runtime uninstall journal --target local'
    );
    // Nothing is asked, and no option helps.
    expect(asked).not.toHaveBeenCalled();
    await expect(install(await app('2.0.0', by(second)), index)).rejects.toThrow('from another publisher');
    expect([installed(), grantedTo()]).toEqual([['1.0.0'], '1.0.0']);
    // Another workspace has the same data and permissions.
    await expect(install(await app('2.0.0', by(second)), index, { target: 'work' })).rejects.toThrow(
      "in workspace 'local'"
    );
    expect(installed('work')).toEqual([]);

    await uninstallInstalledApp('journal', { root, target: 'local' });
    await install(await app('2.0.0', by(second)), index);
    expect(installed()).toEqual(['2.0.0']);
  });

  it('is asked only for what is new if both are signed with the same key', async () => {
    const one = publisher('one');
    await install(await app('1.0.0', one), catalogue(one), { now: new Date('2026-06-01T00:00:00.000Z') });
    const before = granted();
    const asked = vi.fn(async ({ grants }: { grants: Array<{ id: string }> }) => grants.map(({ id }) => id));
    await install(await app('1.1.0', one, ['api.example.test', 'sync.example.test']), catalogue(one), {
      now: new Date('2026-07-01T00:00:00.000Z'),
      grantAll: false,
      confirmEntitlementGrants: asked,
    });
    expect(asked.mock.calls).toEqual([[expect.objectContaining({ upgrade: true })]]);
    expect(asked.mock.calls[0]![0].grants.map(({ id }) => id)).toEqual(['egress:sync.example.test']);
    // Also when it was approved.
    expect(granted()).toEqual([
      before[0],
      {
        ...before[0],
        id: 'egress:sync.example.test',
        approvedAt: '2026-07-01T00:00:00.000Z',
        value: expect.anything(),
      },
      before[1],
    ]);
  });

  it.each([
    ['neither is signed', false, 'local'],
    ['neither is signed, and the other is in another workspace', false, 'work'],
    ['the key of both is unknown', true, 'local'],
  ])('is asked for all permissions if %s', async (_, isSigned, target) => {
    const by = isSigned ? publisher('one') : null;
    await install(await app('1.0.0', by), catalogue());
    expect(granted().map(({ id }) => id)).toEqual(['egress:api.example.test', 'mount:data']);

    const next = await app('1.1.0', by);
    const failed = await install(next, catalogue(), { target, grantAll: false }).catch((cause) => cause);
    expect(failed).toBeInstanceOf(EntitlementGrantRequiredError);
    expect(failed.details.upgrade).toBe(false);
    expect(failed.details.grants.map(({ id }: { id: string }) => id)).toEqual([
      'egress:api.example.test',
      'mount:data',
    ]);
    expect(grantedTo()).toBe('1.0.0');

    // What the other one was allowed is not added to the answer.
    await install(next, catalogue(), { target, grantAll: false, approvedGrantIds: ['egress:api.example.test'] });
    expect(granted().map(({ id }) => id)).toEqual(['egress:api.example.test']);
  });

  it('is asked for nothing again if it is the same file', async () => {
    const same = await app('1.0.0', null);
    await install(same, catalogue());
    const before = granted();
    await install(same, catalogue(), { target: 'work', grantAll: false });
    expect(granted()).toEqual(before);

    // The permissions are now those of another file, though this one is still installed.
    await install(await app('1.1.0', null), catalogue(), { target: 'other' });
    await expect(install(same, catalogue(), { grantAll: false })).rejects.toThrow(EntitlementGrantRequiredError);
  });

  it('names the app whose data it gets when the publisher is unknown', async () => {
    const asked = vi.fn(async (_: UnknownPublisherDetails) => true);
    const more = { acceptUnknownPublisher: false, confirmUnknownPublisher: asked };
    const [one, two] = [await app('1.0.0', null), await app('1.1.0', null)];
    await install(one, catalogue(), more);
    await install(two, catalogue(), { ...more, target: 'work' });
    await install(await app('1.2.0', null), catalogue(), { ...more, target: 'work' });
    expect(asked.mock.calls.map(([{ replaces }]) => replaces)).toEqual([
      null,
      { name: 'journal', version: '1.0.0', digest: one.digest, workspace: 'local' },
      { name: 'journal', version: '1.1.0', digest: two.digest },
    ]);
  });

  it.each([
    ['another one', true],
    ['one where there was none', false],
  ])('is asked about again if %s was installed during a question', async (_, hasOne) => {
    if (hasOne) await install(await app('1.0.0', null), catalogue());
    const other = await app('1.1.0', null);
    for (const during of ['publisher', 'permissions'] as const) {
      const named: Array<string | undefined> = [];
      const change = async (now: typeof during) => {
        if (now === during && named.length === 1) await install(other, catalogue());
      };
      await install(await app('2.0.0', null), catalogue(), {
        acceptUnknownPublisher: false,
        grantAll: false,
        confirmUnknownPublisher: async ({ replaces }) => {
          named.push(replaces?.version);
          await change('publisher');
          return true;
        },
        confirmEntitlementGrants: async ({ grants }) => {
          await change('permissions');
          return grants.map(({ id }) => id);
        },
      });
      expect(named).toEqual([hasOne ? '1.0.0' : undefined, '1.1.0']);
      expect(installed()).toEqual(['2.0.0']);
      await uninstallInstalledApp('journal', { root, target: 'local' });
      if (hasOne) await install(await app('1.0.0', null), catalogue());
    }
  });

  it('is asked about again if it now replaces the app that it would only have shared data with', async () => {
    const one = await app('1.0.0', null);
    await install(one, catalogue(), { target: 'work' });
    const named: unknown[] = [];
    await install(await app('2.0.0', null), catalogue(), {
      acceptUnknownPublisher: false,
      confirmUnknownPublisher: async ({ replaces }) => {
        if (named.push(replaces?.workspace) === 1) await install(one, catalogue());
        return true;
      },
    });
    expect(named).toEqual(['work', undefined]);
  });

  it('is asked for all permissions if the installed one was removed during the question about new ones', async () => {
    const one = publisher('one');
    await install(await app('1.0.0', one), catalogue(one));
    const asked: string[][] = [];
    await install(await app('2.0.0', one, ['api.example.test', 'new.example.test']), catalogue(one), {
      grantAll: false,
      confirmEntitlementGrants: async ({ grants }) => {
        asked.push(grants.map(({ id }) => id));
        if (asked.length === 1) await uninstallInstalledApp('journal', { root, target: 'local' });
        return asked.at(-1)!;
      },
    });
    expect(asked[0]).toEqual(['egress:new.example.test']);
    expect(asked[1]).toEqual(expect.arrayContaining(['egress:api.example.test', 'egress:new.example.test']));
    expect(asked).toHaveLength(2);
  });

  it.each([[], ['sha256:1'], ['None'], ['none', '--expect-replaced', `sha256:${'1'.repeat(64)}`]])(
    'does not take --expect-replaced with %j',
    async (...value) => {
      const args = ['/none.zip', '--accept-unknown-publisher', '--expect-replaced', ...value];
      await expect(runRuntimeInstallCommand(args)).rejects.toThrow('--expect-replaced');
    }
  );

  it('takes a yes of another program only for the app that its question named', async () => {
    const one = await app('1.0.0', null);
    const next = await app('2.0.0', null);
    const yes = (expectReplaced: string) => install(next, catalogue(), { expectReplaced }).catch((cause) => cause);
    await install(one, catalogue());
    const again = await yes('none');
    expect(again).toBeInstanceOf(UnknownPublisherError);
    expect(again.details.replaces.version).toBe('1.0.0');
    expect(installed()).toEqual(['1.0.0']);
    expect(await yes(one.digest)).toMatchObject({ version: '2.0.0' });
    expect(await yes(one.digest)).toBeInstanceOf(UnknownPublisherError);
    expect(await yes('none')).toMatchObject({ version: '2.0.0' });
  });

  it('is compared with the installed one of every workspace', async () => {
    const [one, two] = [publisher('one'), publisher('two')];
    const index = catalogue(one, two);
    await install(await app('1.0.0', one), index, { target: 'a' });
    await install(await app('1.0.1', one), index, { target: 'b' });
    await expect(install(await app('2.0.0', two), index, { target: 'c' })).rejects.toThrow(
      'uninstall that one first in every workspace. The last time also deletes its data:\n' +
        '  appliance runtime uninstall journal --target a\n  appliance runtime uninstall journal --target b'
    );
    await uninstallInstalledApp('journal', { root, target: 'a' });
    await expect(install(await app('2.0.0', two), index, { target: 'a' })).rejects.toThrow("in workspace 'b'");
    expect([installed('a'), installed('b')]).toEqual([[], ['1.0.1']]);
  });

  it('is refused when it only names the key of the installed one', async () => {
    const one = publisher('one');
    await install(await app('1.0.0', one), catalogue(one));
    // The same key, but nothing here can check the signature.
    await expect(install(await app('2.0.0', one), catalogue())).rejects.toThrow('could not be checked');
    expect(installed()).toEqual(['1.0.0']);
  });

  it('is refused when the installed one only named its key', async () => {
    const one = publisher('one');
    await install(await app('1.0.0', one), catalogue());
    const [{ bundlePath }] = readInstalledApps('local', root) as [{ bundlePath: string }];
    fs.chmodSync(bundlePath, 0o600);
    fs.writeFileSync(bundlePath, 'something else');
    await expect(install(await app('2.0.0', one), catalogue(one))).rejects.toThrow('does not belong to the key');
  });

  it('is refused when the other one was installed during the question', async () => {
    const one = publisher('one');
    const index = catalogue(one);
    const theirs = await app('1.0.0', one);
    const mine = install(await app('2.0.0', null), index, {
      acceptUnknownPublisher: false,
      confirmUnknownPublisher: async () => Boolean(await install(theirs, index)),
    });
    await expect(mine).rejects.toThrow('That one is signed, and this one is not.');
    expect([installed(), grantedTo()]).toEqual([['1.0.0'], '1.0.0']);
  });
});
