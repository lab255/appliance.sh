import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testing,
  CREDENTIAL_STORE_SCHEMA,
  CredentialStoreError,
  encodeAgentCredential,
  getOrCreateDeviceSigningKey,
  parseStoredAgentCredential,
  probeProfileCredential,
  readCredentialMigrationConflicts,
} from './credential-store.js';
import { birthOf, computerId } from './process-identity.js';

/** Lets a test wait less for the Windows helper. */
const helper = vi.hoisted(() => ({ limits: [] as unknown[], limit: undefined as number | undefined }));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const run = (command: string, args: string[], options: { timeout?: number }) => {
    if (helper.limit === undefined) return original.spawnSync(command, args, options);
    helper.limits.push(options.timeout);
    return original.spawnSync(command, args, { ...options, timeout: helper.limit });
  };
  return { ...original, spawnSync: run };
});

const temporaryDirectories: string[] = [];

function temporaryDirectory(name: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `appliance-${name}-`));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('agent credential envelope contract', () => {
  it('matches every cross-language golden vector byte-for-byte', () => {
    const vectors = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, '../../../credential-store/testdata/envelope-vectors.json'),
        'utf8'
      )
    ) as Array<{ kind: string; value: string; encoded: string }>;
    expect(vectors.length).toBeGreaterThan(0);
    for (const vector of vectors) {
      const encoded = encodeAgentCredential({ kind: vector.kind, value: vector.value });
      expect(encoded.equals(Buffer.from(vector.encoded, 'utf8'))).toBe(true);
      if (vector.kind === 'api-key' || vector.kind === 'oauth' || vector.kind === 'pat') {
        expect(parseStoredAgentCredential(encoded)).toEqual({ kind: vector.kind, value: vector.value });
      } else {
        expect(parseStoredAgentCredential(encoded)).toBeNull();
      }
    }
  });

  it('fails closed on an envelope drift instead of treating it as a bare key', () => {
    expect(parseStoredAgentCredential(Buffer.from('{"kind":"oauth","value":"truncated'))).toBeNull();
    expect(parseStoredAgentCredential(Buffer.from('{"kind":"unknown","value":"secret"}'))).toBeNull();
  });
});

class MemoryBackend {
  readonly values = new Map<string, Buffer>();
  readonly writes: Array<{ key: string; value: Buffer }> = [];

  private key(target: { kind: string; identifier?: string }): string {
    return `${target.kind}:${target.identifier ?? ''}`;
  }

  get(target: { kind: string; identifier?: string }): Buffer | null {
    return this.values.get(this.key(target)) ?? null;
  }

  put(target: { kind: string; identifier?: string }, value: Buffer): void {
    const key = this.key(target);
    const copy = Buffer.from(value);
    this.values.set(key, copy);
    this.writes.push({ key, value: copy });
  }

  delete(target: { kind: string; identifier?: string }): void {
    this.values.delete(this.key(target));
  }

  importEntitlementAnchor(candidate: Buffer): Buffer {
    const key = 'entitlement-anchor:';
    const existing = this.values.get(key);
    if (existing) return Buffer.from(existing);
    this.put({ kind: 'entitlement-anchor' }, candidate);
    return Buffer.from(this.values.get(key)!);
  }
}

function migrationFixture(): {
  home: string;
  profilesFile: string;
  legacyCredentialsFile: string;
} {
  const home = temporaryDirectory('credential-migration');
  return {
    home,
    profilesFile: path.join(home, 'profiles.json'),
    legacyCredentialsFile: path.join(home, 'credentials.json'),
  };
}

interface MigratedProfilesFixture {
  profiles: Record<string, { secret: string }>;
  credentialStore: { schema: string };
}

interface MigratedLegacyFixture {
  secret: string;
}

describe('verified Windows cluster scrub migration', () => {
  it('imports every profile plus the active legacy mirror, verifies, then blanks both files idempotently', () => {
    const paths = migrationFixture();
    fs.writeFileSync(
      paths.profilesFile,
      JSON.stringify({
        version: 1,
        activeProfile: 'prod',
        profiles: {
          prod: { apiUrl: 'https://prod.test', keyId: 'prod-key', secret: 'prod-secret', managed: 'cli' },
          'dev profile': { apiUrl: 'https://dev.test', keyId: 'dev-key', secret: 'dev-secret', managed: 'cli' },
        },
      })
    );
    fs.writeFileSync(
      paths.legacyCredentialsFile,
      JSON.stringify({ apiUrl: 'https://prod.test', keyId: 'prod-key', secret: 'prod-secret' })
    );
    const backend = new MemoryBackend();

    const first = __testing.migrateWindowsCredentialFilesWithBackend(paths, backend);
    expect(first.conflicts).toEqual([]);
    expect(new Set(first.migrated)).toEqual(new Set(['prod', 'dev profile']));
    expect(backend.values.get('cluster:prod')?.equals(Buffer.from('{"id":"prod-key","secret":"prod-secret"}'))).toBe(
      true
    );
    // The free-form profile name is encoded at the helper/store boundary.
    expect(backend.values.get('cluster:dev%20profile')).toEqual(Buffer.from('{"id":"dev-key","secret":"dev-secret"}'));

    const profiles = JSON.parse(fs.readFileSync(paths.profilesFile, 'utf8')) as MigratedProfilesFixture;
    const legacy = JSON.parse(fs.readFileSync(paths.legacyCredentialsFile, 'utf8')) as MigratedLegacyFixture;
    expect(profiles.profiles.prod.secret).toBe('');
    expect(profiles.profiles['dev profile'].secret).toBe('');
    expect(legacy.secret).toBe('');
    expect(profiles.credentialStore.schema).toBe(CREDENTIAL_STORE_SCHEMA);

    const writes = backend.writes.length;
    const oldTime = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(paths.profilesFile, oldTime, oldTime);
    const second = __testing.migrateWindowsCredentialFilesWithBackend(paths, backend);
    expect(second.conflicts).toEqual([]);
    expect(backend.writes).toHaveLength(writes);
    expect(fs.statSync(paths.profilesFile).mtimeMs).toBe(oldTime.getTime());
  });

  it('changes nothing while another program has the lock, whatever its age', () => {
    const paths = migrationFixture();
    const prod = { apiUrl: 'https://prod.test', keyId: 'prod-key', secret: 'prod-secret' };
    const before = JSON.stringify({ version: 1, activeProfile: 'prod', profiles: { prod } });
    fs.writeFileSync(paths.profilesFile, before);
    const lock = path.join(paths.home, 'credential-store.lock');
    const held = `${process.ppid}\n${computerId()}\n${birthOf(process.ppid) ?? ''}\ntoken\n`;
    fs.writeFileSync(lock, held);
    fs.utimesSync(lock, 0, 0);
    // It gives up at the second look at the clock.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 5_000));
    const backend = new MemoryBackend();
    try {
      expect(() => __testing.migrateWindowsCredentialFilesWithBackend(paths, backend)).toThrow(
        `is running, remove ${lock}.`
      );
    } finally {
      vi.restoreAllMocks();
    }
    expect(fs.readFileSync(lock, 'utf8')).toBe(held);
    expect(fs.readFileSync(paths.profilesFile, 'utf8')).toBe(before);
    expect(backend.writes).toEqual([]);

    fs.unlinkSync(lock);
    __testing.migrateWindowsCredentialFilesWithBackend(paths, backend);
    expect([...backend.values.keys()]).toEqual(['cluster:prod']);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('leaves a login to another server in the legacy file', () => {
    const paths = migrationFixture();
    const prod = { apiUrl: 'https://prod.test', keyId: 'prod-key', secret: '', managed: 'cli' };
    fs.writeFileSync(paths.profilesFile, JSON.stringify({ version: 1, activeProfile: 'prod', profiles: { prod } }));
    const old = JSON.stringify({ apiUrl: 'https://old.test', keyId: 'old-key', secret: 'old-secret' });
    fs.writeFileSync(paths.legacyCredentialsFile, old);
    const backend = new MemoryBackend();
    expect(__testing.migrateWindowsCredentialFilesWithBackend(paths, backend).missing).toEqual(['prod']);
    expect(backend.writes).toEqual([]);
    expect(fs.readFileSync(paths.legacyCredentialsFile, 'utf8')).toBe(old);
  });

  it('scrubs byte-equal duplicates but preserves both sides of a conflict', () => {
    const paths = migrationFixture();
    fs.writeFileSync(
      paths.profilesFile,
      JSON.stringify({
        version: 1,
        activeProfile: 'conflict',
        profiles: {
          equal: { apiUrl: 'https://equal.test', keyId: 'k1', secret: 'same', managed: 'cli' },
          conflict: { apiUrl: 'https://conflict.test', keyId: 'file-key', secret: 'file-secret', managed: 'cli' },
        },
      })
    );
    const backend = new MemoryBackend();
    backend.values.set('cluster:equal', Buffer.from('{"id":"k1","secret":"same"}'));
    backend.values.set('cluster:conflict', Buffer.from('{"id":"store-key","secret":"store-secret"}'));

    const report = __testing.migrateWindowsCredentialFilesWithBackend(paths, backend);
    expect(report.conflicts).toEqual(['conflict']);
    const profiles = JSON.parse(fs.readFileSync(paths.profilesFile, 'utf8')) as MigratedProfilesFixture;
    expect(profiles.profiles.equal.secret).toBe('');
    expect(profiles.profiles.conflict.secret).toBe('file-secret');
    expect(backend.values.get('cluster:conflict')).toEqual(Buffer.from('{"id":"store-key","secret":"store-secret"}'));
  });
});

describe('verified Windows agent and entitlement migration', () => {
  it('copies an agent envelope byte-for-byte and deletes the legacy file only after read-back', () => {
    const home = temporaryDirectory('agent-migration');
    const directory = path.join(home, 'agent');
    fs.mkdirSync(directory);
    const file = path.join(directory, 'anthropic-cred');
    const envelope = Buffer.from('{"kind":"oauth","value":"line one\\nline two"}');
    fs.writeFileSync(file, envelope);
    const backend = new MemoryBackend();

    const canonical = __testing.migrateWindowsAgent('anthropic', backend, home);
    expect(canonical).toEqual(envelope);
    expect(backend.values.get('agent:anthropic')).toEqual(envelope);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('preserves and reports the exact legacy agent file on conflict', () => {
    const home = temporaryDirectory('agent-conflict');
    const directory = path.join(home, 'agent');
    fs.mkdirSync(directory);
    const file = path.join(directory, 'anthropic-cred');
    fs.writeFileSync(file, '{"kind":"api-key","value":"legacy"}');
    const backend = new MemoryBackend();
    backend.values.set('agent:anthropic', Buffer.from('{"kind":"api-key","value":"canonical"}'));

    expect(__testing.migrateWindowsAgent('anthropic', backend, home)).toEqual(
      Buffer.from('{"kind":"api-key","value":"canonical"}')
    );
    expect(fs.existsSync(file)).toBe(true);
    expect(readCredentialMigrationConflicts({ home })).toContainEqual({
      key: 'agent:anthropic',
      files: [file, path.join(directory, 'anthropic-key')],
    });
  });

  it('imports a validated entitlement key with existing-key-wins conflict preservation', () => {
    const home = temporaryDirectory('entitlement-key-migration');
    const file = path.join(home, 'device-entitlement-key.json');
    const legacy = `ed25519:${Buffer.alloc(32, 7).toString('base64url')}`;
    fs.writeFileSync(file, JSON.stringify({ privateKey: legacy }));
    let canonical: Buffer | undefined;
    const backend = {
      getOrCreateEntitlementKey(candidate?: Buffer): Buffer {
        canonical ??= candidate && Buffer.from(candidate);
        if (!canonical) throw new Error('expected a migration candidate');
        return Buffer.from(canonical);
      },
    };

    expect(__testing.migrateWindowsEntitlementKey(home, backend)).toEqual(Buffer.from(legacy));
    expect(fs.existsSync(file)).toBe(false);

    const conflictHome = temporaryDirectory('entitlement-key-conflict');
    const conflictFile = path.join(conflictHome, 'device-entitlement-key.json');
    fs.writeFileSync(conflictFile, JSON.stringify({ privateKey: legacy }));
    const other = Buffer.from(`ed25519:${Buffer.alloc(32, 8).toString('base64url')}`);
    expect(() =>
      __testing.migrateWindowsEntitlementKey(conflictHome, {
        getOrCreateEntitlementKey: () => other,
      })
    ).toThrow(/conflicts/);
    expect(fs.existsSync(conflictFile)).toBe(true);
    expect(readCredentialMigrationConflicts({ home: conflictHome })).toEqual([
      { key: 'entitlement-key', files: [conflictFile] },
    ]);
  });

  it('validates and verifies a legacy entitlement anchor before scrubbing it', () => {
    const home = temporaryDirectory('entitlement-anchor-migration');
    const file = path.join(home, 'device-entitlement-anchor.json');
    const anchor = { sequence: 4, headHash: `sha256:${'a'.repeat(64)}` };
    fs.writeFileSync(file, `${JSON.stringify(anchor)}\n`);
    const backend = new MemoryBackend();

    expect(__testing.migrateWindowsEntitlementAnchor(home, backend)).toEqual(anchor);
    expect(JSON.parse(backend.values.get('entitlement-anchor:')!.toString('utf8'))).toEqual(anchor);
    expect(fs.existsSync(file)).toBe(false);

    const conflictHome = temporaryDirectory('entitlement-anchor-conflict');
    const conflictFile = path.join(conflictHome, 'device-entitlement-anchor.json');
    fs.writeFileSync(conflictFile, JSON.stringify(anchor));
    const conflictBackend = new MemoryBackend();
    const existing = { sequence: 5, headHash: `sha256:${'b'.repeat(64)}` };
    conflictBackend.values.set('entitlement-anchor:', Buffer.from(JSON.stringify(existing)));
    expect(() => __testing.migrateWindowsEntitlementAnchor(conflictHome, conflictBackend)).toThrow(/conflicts/);
    expect(fs.existsSync(conflictFile)).toBe(true);
    expect(JSON.parse(conflictBackend.values.get('entitlement-anchor:')!.toString('utf8'))).toEqual(existing);
    expect(readCredentialMigrationConflicts({ home: conflictHome })).toEqual([
      { key: 'entitlement-anchor', files: [conflictFile] },
    ]);
  });
});

describe('device key file', () => {
  const wire = `ed25519:${Buffer.alloc(32, 7).toString('base64url')}`;

  it('says that it could not read the file, and does not make a second key', () => {
    const home = temporaryDirectory('device-key-unreadable');
    // A folder cannot be read as a file on any system, not even by root.
    const file = path.join(home, 'device-entitlement-key.json');
    fs.mkdirSync(file);
    const attempt = () => getOrCreateDeviceSigningKey({ home, forceFile: true });
    expect(attempt).toThrow(/^Could not read the device entitlement key file .*\((EISDIR|EPERM|EACCES)\)\.$/);
    expect(attempt).toThrow(expect.objectContaining({ state: 'denied' }));
    expect(fs.readdirSync(home)).toEqual(['device-entitlement-key.json']);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  // Windows makes links only for administrators.
  it.skipIf(process.platform === 'win32')('gives up on a broken link, and leaves it alone', () => {
    const home = temporaryDirectory('device-key-broken-link');
    const file = path.join(home, 'device-entitlement-key.json');
    fs.symlinkSync(path.join(home, 'missing'), file);
    const attempt = () => getOrCreateDeviceSigningKey({ home, forceFile: true });
    expect(attempt).toThrow(/^The device entitlement key file .* If it is a broken link, remove it\.$/);
    expect(attempt).toThrow(expect.objectContaining({ state: 'denied' }));
    expect(fs.readdirSync(home)).toEqual(['device-entitlement-key.json']);
  });

  it.each([
    ['cut off', `{"privateKey":"${wire}`],
    ['without a key', '{}'],
    ['with a bad key', '{"privateKey":"ed25519:AAAA"}'],
  ])('still calls a file %s invalid, without showing its content', (_, content) => {
    const home = temporaryDirectory('device-key-malformed');
    const file = path.join(home, 'device-entitlement-key.json');
    fs.writeFileSync(file, content);
    const attempt = () => getOrCreateDeviceSigningKey({ home, forceFile: true });
    expect(attempt).toThrow(/^The device entitlement key file is invalid\.$/);
    expect(attempt).toThrow(expect.objectContaining({ state: 'malformed' }));
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
  });
});

describe('Windows helper fail-closed behavior', () => {
  it('uses files for an explicit test home but keeps the default home fail-closed on a missing helper', () => {
    const home = temporaryDirectory('windows-file-backend');
    const missing = path.join(temporaryDirectory('missing-default-helper'), 'appliance-credhelper.exe');
    const target = { kind: 'agent' as const, identifier: 'anthropic' };

    const isolated = __testing.backendFor({ platform: 'win32', home, helperPath: missing });
    expect(isolated).toBeInstanceOf(__testing.FileBackend);
    expect(isolated.get(target)).toBeNull();

    const production = __testing.backendFor({ platform: 'win32', helperPath: missing });
    expect(production).toBeInstanceOf(__testing.WindowsBackend);
    expect(() => production.get(target)).toThrowError(CredentialStoreError);
    try {
      production.get(target);
    } catch (error) {
      expect((error as CredentialStoreError).state).toBe('helper-missing');
    }
  });

  it('treats a missing sibling helper as a hard credential error', () => {
    const missing = path.join(temporaryDirectory('missing-helper'), 'appliance-credhelper.exe');
    const backend = new __testing.WindowsBackend(missing);
    expect(() => backend.get({ kind: 'agent', identifier: 'anthropic' })).toThrowError(CredentialStoreError);
    try {
      backend.get({ kind: 'agent', identifier: 'anthropic' });
    } catch (error) {
      expect((error as CredentialStoreError).state).toBe('helper-missing');
    }
  });

  it('does not wait for ever for a helper that does not answer', () => {
    // Node, which first runs a file that takes 20 seconds.
    const slow = path.join(temporaryDirectory('slow-helper'), 'slow.cjs');
    fs.writeFileSync(slow, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);');
    vi.stubEnv('NODE_OPTIONS', `--require ${JSON.stringify(slow.replaceAll('\\', '/'))}`);
    const backend = new __testing.WindowsBackend(process.execPath);
    const target = { kind: 'agent' as const, identifier: 'anthropic' };
    helper.limit = 500;
    try {
      const late = 'Windows credential helper did not answer within 30 seconds.';
      expect(() => backend.get(target)).toThrowError(new CredentialStoreError('internal', late));
      const unsure = `${late} The credential may or may not have been changed.`;
      for (const change of [() => backend.put(target, Buffer.from('new')), () => backend.delete(target)])
        expect(change).toThrowError(new CredentialStoreError('internal', unsure));
      expect(helper.limits).toEqual([30_000, 30_000, 30_000]);
    } finally {
      helper.limit = undefined;
      vi.unstubAllEnvs();
    }
  });

  it('surfaces helper-missing as its own profile probe state', () => {
    const missing = path.join(temporaryDirectory('missing-profile-helper'), 'appliance-credhelper.exe');
    expect(
      probeProfileCredential(
        'prod',
        { managed: 'cli', keyId: 'key-1', secret: '' },
        { platform: 'win32', helperPath: missing }
      )
    ).toEqual({ state: 'helper-missing' });
  });

  it('reports malformed and conflicting Windows profile entries distinctly', () => {
    const backend = new MemoryBackend();
    backend.values.set('cluster:prod', Buffer.from('not-json'));
    expect(
      __testing.probeProfileCredentialWithBackend(
        'prod',
        { managed: 'cli', keyId: 'file-key', secret: 'file-secret' },
        'win32',
        backend
      )
    ).toEqual({ state: 'malformed' });

    backend.values.set('cluster:prod', Buffer.from('{"id":"store-key","secret":"store-secret"}'));
    expect(
      __testing.probeProfileCredentialWithBackend(
        'prod',
        { managed: 'cli', keyId: 'file-key', secret: 'file-secret' },
        'win32',
        backend
      )
    ).toEqual({ state: 'conflict', keyId: 'store-key' });
    expect(() =>
      __testing.resolveProfileSecretWithBackend(
        'prod',
        { managed: 'cli', keyId: 'file-key', secret: 'file-secret' },
        'win32',
        backend
      )
    ).toThrow(/conflicts with the Credential Manager entry/);
  });
});

describe('macOS legacy account compatibility', () => {
  const read = (name: string, backend: MemoryBackend, home = temporaryDirectory('legacy-name')) =>
    __testing.readClusterCredential(name, 'darwin', backend, true, home);

  it('reads the unencoded account first and migrates it to the canonical name', () => {
    const backend = new MemoryBackend();
    const value = Buffer.from('{"id":"key-1","secret":"secret-1"}');
    backend.values.set('cluster:dev profile+', value);

    expect(read('dev profile+', backend)).toEqual(value);
    expect(backend.values.get('cluster:dev%20profile%2B')).toEqual(value);
    expect(backend.values.has('cluster:dev profile+')).toBe(false);
  });

  it('keeps a leading-dot legacy account distinct and migrates it only during a credential read', () => {
    const backend = new MemoryBackend();
    const name = '.hidden cluster';
    const value = Buffer.from('{"id":"key-hidden","secret":"secret-hidden"}');
    backend.values.set('cluster:.hidden cluster', value);

    expect(
      __testing.probeProfileCredentialWithBackend(
        name,
        { managed: 'desktop', keyId: 'key-hidden', secret: '' },
        'darwin',
        backend
      )
    ).toEqual({ state: 'legacy-name', keyId: 'key-hidden' });
    expect(backend.writes).toHaveLength(0);
    expect(backend.values.get('cluster:.hidden cluster')).toEqual(value);
    expect(backend.values.has('cluster:%2Ehidden%20cluster')).toBe(false);

    expect(read(name, backend)).toEqual(value);
    expect(backend.values.get('cluster:%2Ehidden%20cluster')).toEqual(value);
    expect(backend.values.has('cluster:.hidden cluster')).toBe(false);
  });

  it('does not overwrite an existing canonical account during legacy cleanup', () => {
    const backend = new MemoryBackend();
    const legacy = Buffer.from('{"id":"old","secret":"old-secret"}');
    const canonical = Buffer.from('{"id":"new","secret":"new-secret"}');
    backend.values.set('cluster:dev profile+', legacy);
    backend.values.set('cluster:dev%20profile%2B', canonical);

    expect(read('dev profile+', backend)).toEqual(canonical);
    expect(backend.values.get('cluster:dev profile+')).toEqual(legacy);
    expect(backend.values.get('cluster:dev%20profile%2B')).toEqual(canonical);
  });

  it('moves the entry under the profiles lock and reads it again there', () => {
    const home = temporaryDirectory('legacy-name');
    const lock = path.join(home, 'profiles.json.lock');
    class LockedBackend extends MemoryBackend {
      readonly unlocked: string[] = [];
      override put(...args: Parameters<MemoryBackend['put']>): void {
        if (!fs.existsSync(lock)) this.unlocked.push('put');
        super.put(...args);
      }
      override delete(...args: Parameters<MemoryBackend['delete']>): void {
        if (!fs.existsSync(lock)) this.unlocked.push('delete');
        super.delete(...args);
      }
    }
    const backend = new LockedBackend();
    const value = Buffer.from('{"id":"key-1","secret":"secret-1"}');
    backend.values.set('cluster:dev profile+', value);
    expect(read('dev profile+', backend, home)).toEqual(value);
    expect([...backend.values.keys()]).toEqual(['cluster:dev%20profile%2B']);
    expect(backend.unlocked).toEqual([]);
    expect(fs.existsSync(lock)).toBe(false);

    // Another program removes the login just before we get the lock.
    class RemovedBackend extends MemoryBackend {
      override get(...args: Parameters<MemoryBackend['get']>): Buffer | null {
        const found = super.get(...args);
        if (!fs.existsSync(lock)) this.values.clear();
        return found;
      }
    }
    const removed = new RemovedBackend();
    removed.values.set('cluster:dev profile+', value);
    expect(read('dev profile+', removed, home)).toBeNull();
    expect(removed.values.size).toBe(0);
  });
});
