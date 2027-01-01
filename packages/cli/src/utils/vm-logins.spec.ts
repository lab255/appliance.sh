import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from './profile-store.js';

// What `appliance doctor --fix`, `vm up` and `dev` may change of the saved
// logins. The code of the credential stores is the real one: a map stands in
// for the Keychain and the Credential Manager, and `fetch` for every server.

const { home, os } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  // profile-store.ts reads the home folder when it loads: never the real one.
  const home = mkdtempSync(join(tmpdir(), 'appliance-vm-logins-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPLIANCE_VM = 'engine';
  const os = {
    store: new Map<string, string>(),
    answers: {} as Record<string, unknown>,
    engine: undefined as undefined | ((args: string[]) => object),
    /** The entry that the store does not take, and the one that it does not give. */
    refused: '',
    unreadable: '',
    /** Called after every write to the store or to a file. */
    onWrite: () => {},
  };
  return { home, os };
});
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execFileSync: (_security: string, [action, ...args]: string[]) => {
    const after = (flag: string) => args[args.indexOf(flag) + 1]!;
    const account = after('-a').replace('cluster:', '');
    if (action === 'add-generic-password') {
      if ([account, '*'].includes(os.refused)) throw Object.assign(new Error('denied'), { status: 51 });
      os.store.set(account, after('-w'));
      os.onWrite();
    } else if (account === os.unreadable) throw Object.assign(new Error('denied'), { status: 51 });
    else if (!os.store.has(account)) throw Object.assign(new Error('missing'), { status: 44 });
    else if (action === 'delete-generic-password') os.store.delete(account);
    return Buffer.from(`${os.store.get(account)}\n`);
  },
  spawnSync: (program: string, args: string[], options?: { input?: Buffer }) => {
    if (program === 'credhelper') {
      const [, action, , account] = args as [string, string, string, string];
      if (action === 'put' && [account, '*'].includes(os.refused)) return { status: 4, stdout: '', stderr: '' };
      if (action === 'get' && account === os.unreadable) return { status: 4, stdout: '', stderr: '' };
      if (action === 'put') {
        os.store.set(account, options!.input!.toString());
        os.onWrite();
      }
      if (action === 'delete') os.store.delete(account);
      const value = os.store.get(account);
      return action === 'get' && value === undefined
        ? { status: 3, stdout: '', stderr: '' }
        : { status: 0, stdout: Buffer.from(value ?? ''), stderr: '' };
    }
    if (program !== 'engine') return { status: 1, stdout: '', stderr: '' };
    if (os.engine) return os.engine(args);
    const answer = os.answers[args[0]!];
    if (typeof answer === 'function') answer();
    return { status: 0, stdout: JSON.stringify(answer ?? {}), stderr: '' };
  },
}));
vi.mock('@appliance.sh/helper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveCredHelperPath: () => 'credhelper',
}));
vi.mock('./fs-acl.js', () => ({
  ensurePrivateDirectory: (folder: string) => fs.mkdirSync(folder, { recursive: true }),
  writeSecretFile: (file: string, value: string | Buffer) => {
    if (path.basename(file).replace(/test-.*/, 'test') === os.refused) throw new Error('the disk is full');
    fs.writeFileSync(file, value);
    os.onWrite();
  },
  restrictWindowsAcl: () => {},
}));
vi.mock('./api-server-artifact.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureApiServerArtifacts: async () => {},
}));
const { LEGACY_CREDENTIALS_FILE, PROFILES_FILE, readVmLogins, removeProfile, saveVmLogins, setVmLoginAddress } =
  await import('./profile-store.js');
const { keepProfileCredential, persistProfileCredential, resolveProfileSecret, savedCredentials } = await import(
  './credential-store.js'
);
const { runRuntimeDoctor } = await import('./runtime-doctor.js');
const { alsoDeleted, deleteQuestion, deleteVmAndProfile, runUp } = await import('./microvm-up.js');
const { checkVmLogins, isOwnLogin } = await import('./vm-login.js');
const { startVmOfProfile } = await import('./vm-of-profile.js');
const { activeProfileName } = await import('./credentials.js');

const VM_URL = 'http://api.appliance.localhost:18081';
const DEV_URL = 'http://api.appliance.localhost:18082';
const OLD_URL = 'http://api.appliance.localhost:9999';
const REMOTE = 'https://example.test';
const vmFolder = (vm: string) => path.join(home, '.appliance/vm', vm);
const payload = (id: string) => JSON.stringify({ id, secret: `secret-of-${id}` });
const login = (apiUrl: string, keyId: string, more: Partial<Profile> = {}): Profile => ({
  apiUrl,
  keyId,
  secret: `secret-of-${keyId}`,
  managed: 'desktop',
  ...more,
});
const save = (profiles: Record<string, Profile>, activeProfile: string | null = null) =>
  fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, activeProfile, profiles }));
const profiles = () =>
  (JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')) as { profiles: Record<string, Profile> }).profiles;
const everything = () => [
  [PROFILES_FILE, LEGACY_CREDENTIALS_FILE].map((file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8')),
  [...os.store],
];

const platform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
/** The keys that the VM's server knows. */
let known: string[];
let onCreateKey: () => void;
let onSigned: () => void;
/** Why the server says no. */
let onRefusal: string;

beforeEach(() => {
  os.engine = undefined;
  fs.rmSync(path.join(home, '.appliance'), { recursive: true, force: true });
  for (const [vm, hostPort] of Object.entries({ appliance: 18081, dev: 18082 })) {
    fs.mkdirSync(vmFolder(vm), { recursive: true });
    fs.writeFileSync(path.join(vmFolder(vm), 'vm.json'), JSON.stringify({ name: vm, hostPort }));
    fs.writeFileSync(path.join(vmFolder(vm), 'bootstrap-token'), 'the-token');
    fs.writeFileSync(path.join(vmFolder(vm), 'kubeconfig.yaml'), '');
  }
  os.store.clear();
  os.refused = '';
  os.unreadable = '';
  os.onWrite = () => {};
  os.answers = {
    list: [
      { name: 'appliance', running: true, hostPort: 18081 },
      { name: 'dev', running: true, hostPort: 18082 },
    ],
    doctor: { findings: [], exists: true, clockSkewSeconds: 0, bootstrapInitialized: true },
  };
  known = ['new'];
  onCreateKey = () => {};
  onSigned = () => {};
  onRefusal = 'unknown_key';
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/create-key')) {
      onCreateKey();
      return json({ id: 'new', secret: 'secret-of-new' });
    }
    const signature = new Headers(init?.headers).get('signature-input');
    if (signature) onSigned();
    const id = known.find((key) => signature?.includes(`keyid="${key}"`));
    if (signature && !id) return json({ cause: onRefusal }, 401);
    return json(String(url).endsWith('/self') ? { id } : { initialized: true });
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => setPlatform(platform);
});
afterAll(() => {
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

/** Different keys in the two places of a login. */
const split = (inFile: string, inStore: string) => {
  save({ local: login(VM_URL, inFile) }, 'local');
  os.store.set('local', payload(inStore));
};
const up = () => runUp('appliance', undefined, 5, {}, { cluster: true });
const fix = async () => {
  const { fixes } = await runRuntimeDoctor({ fix: true });
  return fixes;
};

const newKey = { keyId: 'new', secret: 'secret-of-new' };
const both = new Map(['local', 'microvm'].map((name) => [name, newKey]));
const outcome = 'Not saved.';

describe.each(['darwin', 'win32', 'linux'])('a key of a VM on %s', (os_) => {
  beforeEach(() => setPlatform(os_));
  const hasStore = os_ !== 'linux';

  it('goes to all profiles, and leaves every other login as it is', () => {
    if (hasStore) os.store.set('other', payload('newer'));
    const other = login(REMOTE, 'other');
    save({ other, local: login(VM_URL, 'a'), microvm: login(OLD_URL, 'b') }, 'other');
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, 'as it was');
    saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome });

    expect(profiles().other).toEqual(other);
    expect(os.store.get('other')).toBe(hasStore ? payload('newer') : undefined);
    expect(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8')).toBe('as it was');
    for (const name of ['local', 'microvm']) {
      expect(profiles()[name]).toMatchObject({ apiUrl: VM_URL, keyId: 'new', secret: hasStore ? '' : 'secret-of-new' });
      expect(os.store.get(name)).toBe(hasStore ? payload('new') : undefined);
    }
  });

  it.each<[string, () => void, string]>([
    ['a remote login', () => save({ local: login(VM_URL, 'a'), microvm: login(REMOTE, 'b') }), REMOTE],
    ['a login to another VM', () => save({ local: login(DEV_URL, 'a') }), "the VM 'dev'"],
    ['another key', () => save({ local: login(VM_URL, 'c') }), 'Another program'],
    ['another secret', () => save({ local: login(VM_URL, 'a', { secret: 'other' }) }), 'Another program'],
    ['a second login', () => save({ local: login(VM_URL, 'a'), microvm: login(VM_URL, 'b') }), 'Another program'],
    ['nothing', () => save({}), 'Another program'],
    ['a damaged file', () => fs.writeFileSync(PROFILES_FILE, '{"profiles": {'), 'Could not read'],
    ['no logins', () => fs.writeFileSync(PROFILES_FILE, '{"profiles": []}'), 'Could not read'],
    ['a damaged login', () => fs.writeFileSync(PROFILES_FILE, '{"profiles": {"prod": 1}}'), 'Could not read'],
    ...(hasStore
      ? [
          ['another stored key', () => os.store.set('local', payload('c')), 'Another program'] as [
            string,
            () => void,
            string,
          ],
        ]
      : []),
  ])('is not saved at all when it finds %s', (_what, change, message) => {
    save({ local: login(VM_URL, 'a') });
    const seen = readVmLogins('appliance');
    change();
    const before = everything();
    expect(() => saveVmLogins('appliance', VM_URL, both, seen, { outcome })).toThrow(message);
    expect(everything()).toEqual(before);
  });

  it('goes only to a profile of this VM', () => {
    const seen = readVmLogins('dev');
    expect(() => saveVmLogins('dev', DEV_URL, both, seen, { outcome })).toThrow('Not a profile');
    expect(everything()).toEqual([[false, false], []]);
  });

  it('does not take the place of a login from before there were profiles', () => {
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(login(REMOTE, 'old')));
    saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome });
    expect(profiles().default).toMatchObject({ apiUrl: REMOTE, keyId: 'old', secret: 'secret-of-old' });
  });

  it('changes nothing when only the address is put right', () => {
    if (hasStore) os.store.set('local', payload('b'));
    save({ local: login(OLD_URL, 'a'), other: login(REMOTE, 'o') }, 'local');
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(login(REMOTE, 'old')));
    const [[, old], stored] = everything();
    setVmLoginAddress('appliance', 'local', OLD_URL, VM_URL);
    expect(profiles()).toEqual({ local: login(VM_URL, 'a'), other: login(REMOTE, 'o') });
    expect(everything()).toEqual([[expect.anything(), old], stored]);
  });

  it('has the address put right in the copy too', () => {
    save({ local: login(OLD_URL, 'a') }, 'local');
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(login(OLD_URL, 'a')));
    setVmLoginAddress('appliance', 'local', OLD_URL, VM_URL);
    expect(JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'))).toEqual(login(VM_URL, 'a'));
  });

  it.each([REMOTE, DEV_URL])('keeps the address %s', (apiUrl) => {
    save({ local: login(apiUrl, 'a') });
    const before = everything();
    expect(() => setVmLoginAddress('appliance', 'local', OLD_URL, VM_URL)).toThrow('not as it was');
    expect(() => setVmLoginAddress('appliance', 'local', apiUrl, VM_URL)).toThrow('not as it was');
    expect(everything()).toEqual(before);
  });

  it('is not lost by doctor --fix when the desktop file has an older one', async () => {
    known = ['mine'];
    save({
      local: login(VM_URL, 'mine', { managed: 'cli' }),
      microvm: login(REMOTE, 'stale'),
      prod: login(REMOTE, 'p'),
    });
    if (hasStore) os.store.set('local', payload('mine')).set('microvm', payload('working'));
    const before = everything();
    await runRuntimeDoctor({ fix: true });
    expect(everything()).toEqual(before);
  });

  it('is not touched by doctor --fix when it puts the port right', async () => {
    known = ['a', 'b'];
    if (hasStore) os.store.set('local', payload('b'));
    save({ local: login(OLD_URL, 'a', { managed: 'cli' }) });
    const [, stored] = everything();
    const { fixes } = await runRuntimeDoctor({ fix: true });
    expect(fixes[0]).toMatchObject({ status: 'fixed' });
    expect(profiles()).toEqual({ local: login(VM_URL, 'a', { managed: 'cli' }) });
    expect(everything()[1]).toEqual(stored);
  });

  it('is not replaced by doctor --fix when it is a login to another VM', async () => {
    save({ local: login(DEV_URL, 'of-dev') });
    if (hasStore) os.store.set('local', payload('of-dev'));
    const before = everything();
    const { fixes, findings } = await runRuntimeDoctor({ fix: true });
    expect(fixes).toEqual([]);
    expect(everything()).toEqual(before);
    expect(findings.find(({ id }) => id === 'profile:local')?.detail).toContain("a login to the VM 'dev'");
  });

  it('stops doctor --fix when another program saves a login meanwhile', async () => {
    save({ local: login(VM_URL, 'dead', { managed: 'cli' }) });
    if (hasStore) os.store.set('local', payload('dead'));
    let before: unknown;
    onCreateKey = () => {
      save({ local: login(VM_URL, 'dead', { managed: 'cli' }), microvm: login(REMOTE, 'theirs') });
      before = everything();
    };
    const { fixes } = await runRuntimeDoctor({ fix: true });
    expect(fixes).toMatchObject([
      { status: 'failed', detail: expect.stringContaining('changed meanwhile, so it was not replaced') },
    ]);
    expect(everything()).toEqual(before);
    // The server gives it out once.
    const file = path.join(home, '.appliance/unsaved-key-1.json');
    expect(fixes[0]?.detail).toContain(file);
    expect(fixes[0]?.detail).not.toContain('secret-of-new');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ apiUrl: VM_URL, ...newKey });
  });

  it('is not made when it could not be saved', async () => {
    const asked = vi.fn();
    onCreateKey = asked;
    os.refused = 'profiles.json.test';
    await expect(up()).rejects.toThrow('the disk is full');
    if (os_ === 'win32') {
      os.refused = '*';
      await expect(up()).rejects.toThrow('Credential Manager');
    }
    expect(asked).not.toHaveBeenCalled();
    expect([...os.store]).toEqual([]);
  });

  it('is not made by doctor --fix when another program saves a key while the old one is checked', async () => {
    save({ local: login(VM_URL, 'dead') });
    if (hasStore) os.store.set('local', payload('dead'));
    const asked = vi.fn();
    onCreateKey = asked;
    onSigned = () => save({ local: login(VM_URL, 'theirs') });
    const { fixes } = await runRuntimeDoctor({ fix: true });
    expect(asked).not.toHaveBeenCalled();
    expect(fixes[0]?.status).toBe('failed');
    expect(profiles().local?.keyId).toBe('theirs');
  });

  it('is read by doctor --fix where it is: in the file, or under the name of an old version', async () => {
    known = ['a'];
    os.answers.list = [{ name: 'my dev', running: true, hostPort: 18083 }];
    const inFile = login('http://api.appliance.localhost:18083', 'a', { managed: 'cli' });
    save({ 'microvm-my dev': inFile, prod: login(REMOTE, 'p', { managed: 'cli' }) });
    // A second read of the store is for the repair of this VM's own login.
    os.refused = 'microvm-my%20dev';
    if (os_ === 'darwin') {
      save({ 'microvm-my dev': { ...inFile, managed: 'desktop', secret: '' } });
      os.store.set('microvm-my dev', payload('a'));
    }
    const before = everything();
    const { findings } = await runRuntimeDoctor({ fix: true, vm: 'my dev' });
    expect(findings.find(({ id }) => id === 'runtime:api-key')?.severity).toBe('ok');
    expect(everything()).toEqual(before);
  });

  it.runIf(hasStore)('is not offered to a remote login that the store does not have', async () => {
    save({ prod: login(REMOTE, 'p') });
    const { findings } = await runRuntimeDoctor({});
    const row = findings.find(({ id }) => id === 'keychain:prod');
    expect(row?.fix).toBeUndefined();
    expect(row?.remediation).toContain('appliance login --profile prod');
  });

  it('is not made by doctor --fix when the profiles are damaged', async () => {
    fs.writeFileSync(PROFILES_FILE, '{"profiles": {"prod": {');
    const before = everything();
    const { ok, findings, fixes } = await runRuntimeDoctor({ fix: true });
    expect(ok).toBe(false);
    expect(findings.find(({ id }) => id === 'runtime:profiles')?.detail).toContain('Could not read');
    expect(findings.some(({ id }) => id === 'runtime:api-key')).toBe(false);
    expect(fixes).toEqual([]);
    expect(everything()).toEqual(before);
  });

  it('is saved by `vm up`, and only that', async () => {
    const prod = login(REMOTE, 'p');
    save({ prod });
    await up();
    expect(profiles().prod).toEqual(prod);
    expect(profiles().local).toMatchObject({ apiUrl: VM_URL, keyId: 'new', managed: 'cli' });
    expect(profiles().microvm).toMatchObject({ apiUrl: VM_URL, keyId: 'new' });
  });

  it.each<[string, string[], string, string[]]>([
    ['two different keys that work', ['a', 'b'], 'unknown_key', ['a', 'b']],
    ['a second one that is refused', ['a'], 'unknown_key', ['a', 'a']],
    ['a first one that is refused', ['b'], 'unknown_key', ['b', 'b']],
    ['a second one that may still work', ['a'], 'clock_skew', ['a', 'b']],
  ])('is kept by `vm up` and doctor as long as it can work, with %s', async (_what, works, refusal, expected) => {
    known = works;
    onRefusal = refusal;
    const asked = vi.fn();
    onCreateKey = asked;
    for (const run of [up, () => runRuntimeDoctor({ fix: true })]) {
      save({ local: login(VM_URL, 'a', { managed: 'cli' }), microvm: login(VM_URL, 'b', { managed: 'cli' }) });
      if (os_ === 'win32') os.store.set('local', payload('a')).set('microvm', payload('b'));
      await run();
      expect(asked).not.toHaveBeenCalled();
      expect(profiles().local?.keyId).toBe(expected[0]);
      // Doctor changes nothing while the first one works.
      const second = run === up || works[0] !== 'a' ? expected[1] : 'b';
      expect(profiles().microvm?.keyId).toBe(second);
      if (os_ === 'win32') expect([...os.store.values()]).toEqual([expected[0], second].map((id) => payload(id!)));
    }
  });

  it('is not removed by doctor --fix when its VM is gone', async () => {
    os.answers.list = [{ name: 'dev', running: true, hostPort: 18082 }];
    save({ local: login(DEV_URL, 'a'), 'microvm-old': login(OLD_URL, 'b') });
    if (hasStore) os.store.set('local', payload('a')).set('microvm-old', payload('b'));
    const before = everything();
    const { findings, fixes } = await runRuntimeDoctor({ fix: true });
    expect(everything()).toEqual(before);
    expect(fixes).toEqual([]);
    const row = findings.find(({ id }) => id === 'profile:microvm-old');
    expect(row?.remediation).toContain('appliance profile remove microvm-old');
  });

  it.each<[string, () => void]>([
    ['a remote login', () => save({ microvm: login(REMOTE, 'b') })],
    ['a login to another VM', () => save({ local: login(DEV_URL, 'b') })],
    ['a damaged file', () => fs.writeFileSync(PROFILES_FILE, '{"profiles": {"prod": {')],
  ])('stops `vm up` before the boot for %s', async (_what, prepare) => {
    prepare();
    const started = vi.fn();
    os.answers.up = started;
    const before = everything();
    await expect(up()).rejects.toThrow('othing was');
    expect(started).not.toHaveBeenCalled();
    expect(everything()).toEqual(before);
  });

  it('stops `vm up` when a login is saved while the VM starts, or while the key is made', async () => {
    os.answers.up = () => save({ microvm: login(REMOTE, 'b') });
    await expect(up()).rejects.toThrow('neither checked nor saved');
    save({});
    os.answers.up = {};
    onCreateKey = () => save({ microvm: login(REMOTE, 'b') });
    await expect(up()).rejects.toThrow("The login 'microvm' was changed meanwhile");
    expect(profiles()).toEqual({ microvm: login(REMOTE, 'b') });
  });
});

describe.each(['darwin', 'win32', 'linux'])('a deploy to a VM with a name on %s', (os_) => {
  beforeEach(() => setPlatform(os_));

  /** What the engine was told to do, and what is saved afterwards. */
  const resultOf = async (start: () => Promise<void>, before: () => void) => {
    os.store.clear();
    before();
    const ups: string[][] = [];
    os.engine = (args) => {
      if (args[0] === 'up') ups.push(args);
      const answer = os.answers[args[0]!] ?? {};
      return { status: 0, stdout: JSON.stringify(answer), stderr: '' };
    };
    await start();
    const { createdAt: _createdAt, ...saved } = profiles()['microvm-dev']!;
    return { ups, saved, store: [...os.store], active: activeProfileName() };
  };
  const vmUp = () => runUp('dev', undefined, 900, {}, { cluster: true });
  const deploy = () => startVmOfProfile('microvm-dev');

  it('saves the same login, and pins the same release key, as `vm up --cluster`', async () => {
    const expected = await resultOf(vmUp, () => save({}));
    expect(expected.ups[0]).toContain('--release-key-id');
    expect(expected.saved).toMatchObject({ apiUrl: DEV_URL, keyId: 'new', managed: 'cli' });
    expect(await resultOf(deploy, () => save({}))).toEqual(expected);
  });

  it('leaves another active profile active', async () => {
    const prod = login(REMOTE, 'p');
    const after = await resultOf(deploy, () => save({ prod }, 'prod'));
    expect(after.saved).toMatchObject({ apiUrl: DEV_URL, keyId: 'new' });
    expect(after.active).toBe('prod');
    // On Windows, a secret in the file moves to the Credential Manager.
    const { secret, ...rest } = profiles().prod!;
    expect({ ...rest, secret: secret || JSON.parse(os.store.get('prod')!).secret }).toEqual(prod);
  });

  it('puts the port of a login right that works', async () => {
    known = ['k'];
    const asked = vi.fn();
    onCreateKey = asked;
    const after = await resultOf(deploy, () => {
      save({ prod: login(REMOTE, 'p'), 'microvm-dev': login(OLD_URL, 'k', { managed: 'cli' }) }, 'prod');
      if (os_ === 'win32') os.store.set('microvm-dev', payload('k'));
    });
    expect(asked).not.toHaveBeenCalled();
    expect(after.saved).toMatchObject({ apiUrl: DEV_URL, keyId: 'k' });
    expect(after.active).toBe('prod');
  });

  it.runIf(os_ !== 'linux').each([
    ['a deploy', deploy, 'k', OLD_URL],
    ['a deploy', deploy, 'refused', OLD_URL],
    ['`vm up --cluster`', vmUp, 'k', OLD_URL],
    ['`vm up --cluster`', vmUp, 'k', DEV_URL],
    ['`vm up --cluster`', vmUp, 'refused', DEV_URL],
    ['doctor --fix', () => runRuntimeDoctor({ fix: true }), 'k', OLD_URL],
  ])('%s leaves a login of the desktop in the credential store ($2 at $3)', async (_what, start, keyId, apiUrl) => {
    known = ['k', 'new'];
    const run = async () => void (await start());
    const after = await resultOf(run, () => {
      const prod = login(REMOTE, 'p', { managed: 'cli' });
      save({ prod, 'microvm-dev': login(apiUrl, keyId, { secret: '' }) }, 'prod');
      os.store.set('microvm-dev', payload(keyId));
    });
    const expected = keyId === 'k' ? 'k' : 'new';
    expect(after.saved).toMatchObject({ apiUrl: DEV_URL, keyId: expected, secret: '', managed: 'desktop' });
    expect(os.store.get('microvm-dev')).toBe(payload(expected));
    const [files] = everything();
    for (const id of ['k', 'refused', 'new']) expect(JSON.stringify(files)).not.toContain(`secret-of-${id}`);
  });

  it.runIf(os_ !== 'linux')('a new key from doctor --fix goes to the credential store too', async () => {
    save({ local: login(VM_URL, 'refused', { secret: '' }) }, 'local');
    os.store.set('local', payload('refused'));
    await fix();
    expect(profiles().local).toMatchObject({ keyId: 'new', secret: '', managed: 'desktop' });
    expect(os.store.get('local')).toBe(payload('new'));
  });
});

describe.each(['darwin', 'win32'])('two different keys of one login on %s', (os_) => {
  beforeEach(() => setPlatform(os_));

  it.each([
    ['file', 'good', 'dead'],
    ['credential store', 'dead', 'good'],
  ])('become the one that works, when it is in the %s', async (_where, inFile, inStore) => {
    known = ['good'];
    const asked = vi.fn();
    onCreateKey = asked;

    split(inFile, inStore);
    expect(await fix()).toMatchObject([{ status: 'fixed', detail: expect.stringContaining('good') }]);
    expect(profiles().local).toMatchObject({ keyId: 'good', secret: '' });
    expect(os.store.get('local')).toBe(payload('good'));

    split(inFile, inStore);
    await up();
    expect(profiles().local?.keyId).toBe('good');
    expect(os.store.get('local')).toBe(payload('good'));
    expect(asked).not.toHaveBeenCalled();
  });

  it.each<[string, string[], string, string]>([
    ['both work', ['a', 'b'], 'unknown_key', 'more than one'],
    ['none works', [], 'unknown_key', 'none'],
    ['the answer about one is not clear', ['a'], 'clock_skew', 'no clear answer'],
    ['the answer about both is not clear', [], 'clock_skew', 'no clear answer'],
  ])('stay as they are when %s', async (_what, works, refusal, reason) => {
    known = works;
    onRefusal = refusal;
    const asked = vi.fn();
    onCreateKey = asked;
    split('a', 'b');
    const before = everything();
    const fixes = await fix();
    expect(fixes[0]).toMatchObject({ status: 'skipped', detail: expect.stringContaining(reason) });
    expect(fixes.some(({ status }) => status === 'fixed')).toBe(false);
    expect(everything()).toEqual(before);

    if (works.length > 0) {
      await up();
      expect(vi.mocked(console.log).mock.calls.join()).toContain(reason);
    } else await expect(up()).rejects.toThrow(reason);
    expect(profiles().local).toEqual(login(VM_URL, 'a'));
    expect(os.store.get('local')).toBe(payload('b'));
    expect(asked).not.toHaveBeenCalled();
  });

  it('are only reported without --fix, and for a login to another server', async () => {
    known = ['a'];
    split('a', 'b');
    save({ local: login(VM_URL, 'a'), prod: login(REMOTE, 'a') });
    os.store.set('prod', payload('b'));
    const before = everything();
    await runRuntimeDoctor({});
    expect(everything()).toEqual(before);
    await fix();
    expect(profiles().prod).toEqual(login(REMOTE, 'a'));
    expect(os.store.get('prod')).toBe(payload('b'));
  });

  it('are not asked about when the login is to another server', async () => {
    save({ local: login(REMOTE, 'a') });
    os.store.set('local', payload('b'));
    const before = everything();
    const asked = vi.fn();
    onSigned = asked;
    expect(await fix()).toEqual([]);
    expect(asked).not.toHaveBeenCalled();
    expect(everything()).toEqual(before);
  });

  it('are put right without a write to a store that has the right one', async () => {
    known = ['good'];
    split('dead', 'good');
    os.refused = 'local';
    expect(await fix()).toMatchObject([{ status: 'fixed' }]);
    expect(profiles().local).toMatchObject({ keyId: 'good', secret: '' });
  });

  it('stay as they are when one is damaged or cannot be read', async () => {
    known = ['a'];
    for (const damage of [() => os.store.set('local', 'damaged'), () => (os.unreadable = 'local')]) {
      split('a', 'b');
      damage();
      const before = everything();
      await fix();
      await expect(up()).rejects.toThrow(/damaged|could not be read/);
      expect(everything()).toEqual(before);
    }
  });
});

it('says where the key stays when macOS does not take it', async () => {
  setPlatform('darwin');
  known = ['a'];
  split('a', 'b');
  os.refused = 'local';
  const [first] = await fix();
  expect(first).toMatchObject({ status: 'failed', detail: expect.stringContaining(`stays in ${PROFILES_FILE}`) });
  expect(profiles().local).toMatchObject(login(VM_URL, 'a'));
});

describe('a save that does not reach the end', () => {
  const before = () => {
    save({ local: login(VM_URL, 'a'), microvm: login(VM_URL, 'b') }, 'local');
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(login(VM_URL, 'a')));
    os.store.set('microvm', payload('b'));
  };

  it.each([
    ['win32', 'the credential store', 'microvm'],
    ['win32', 'profiles.json', 'profiles.json'],
    ['win32', 'credentials.json', 'credentials.json'],
    ['linux', 'credentials.json', 'credentials.json'],
  ])('leaves everything as it was: %s refuses %s', (os_, _what, refused) => {
    setPlatform(os_);
    before();
    const all = everything();
    os.refused = refused;
    expect(() => saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome })).toThrow(
      /(denied access|full)\. Not saved\.$/
    );
    expect(everything()).toEqual(all);
  });

  it('says when it could not put a login back', () => {
    setPlatform('win32');
    before();
    os.store.set('local', payload('a'));
    // After the first key, the store takes nothing more.
    os.onWrite = () => (os.refused = '*');
    expect(() => saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome })).toThrow(
      'could not be put back'
    );
  });

  // A computer that stops has on its disk what was there after one of the writes.
  it.each(['win32', 'darwin', 'linux'])('is ended by the next `vm up` or doctor --fix on %s', async (os_) => {
    setPlatform(os_);
    for (const [start, writes] of [
      [before, { win32: 4, darwin: 4, linux: 2 }],
      [() => save({ prod: login(REMOTE, 'p') }, 'prod'), { win32: 4, darwin: 2, linux: 2 }],
    ] as const) {
      os.store.clear();
      fs.rmSync(LEGACY_CREDENTIALS_FILE, { force: true });
      start();
      const states: ReturnType<typeof everything>[] = [];
      os.onWrite = () => states.push(everything());
      saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome, makeActive: true });
      os.onWrite = () => {};
      expect(states).toHaveLength(writes[os_ as keyof typeof writes]);

      for (const [index, [files, stored]] of states.entries()) {
        for (const [what, next] of Object.entries({ up, fix })) {
          [PROFILES_FILE, LEGACY_CREDENTIALS_FILE].forEach((file, i) => {
            const text = files![i] as string | false;
            if (text === false) fs.rmSync(file, { force: true });
            else fs.writeFileSync(file, text);
          });
          os.store.clear();
          for (const [name, value] of stored as [string, string][]) os.store.set(name, value);
          onCreateKey = () => {
            throw new Error('no second key');
          };
          await next();
          // Doctor makes no login: it says that `vm up` does.
          if (what === 'fix' && !profiles().local) continue;
          const where = `${what} after write ${index + 1}`;
          const { keyId, secret } = profiles().local!;
          const works = secret || os.store.get('local');
          expect([where, keyId]).toEqual([where, 'new']);
          expect([where, works]).toEqual([where, expect.stringContaining('secret-of-new')]);
        }
      }
    }
  });
});

it('gets the id of the stored key when a save ended before the file was written', async () => {
  setPlatform('win32');
  save({ local: login(VM_URL, 'old', { secret: '' }), microvm: login(VM_URL, 'new', { secret: '' }) }, 'local');
  os.store.set('local', payload('new')).set('microvm', payload('new'));
  const fixes = await fix();
  expect(fixes.map(({ status }) => status)).toEqual(['fixed']);
  expect(profiles().local).toMatchObject({ keyId: 'new', secret: '' });
});

describe('two VMs with the same port', () => {
  const said = () => vi.mocked(console.log).mock.calls.join('\n');
  beforeEach(() => {
    setPlatform('linux');
    fs.mkdirSync(vmFolder('twin'), { recursive: true });
    fs.writeFileSync(path.join(vmFolder('twin'), 'vm.json'), JSON.stringify({ name: 'twin', hostPort: 18081 }));
    (os.answers.list as object[]).push({ name: 'twin', running: false, hostPort: 18081 });
    onCreateKey = onSigned = () => {
      throw new Error('nothing may be sent');
    };
  });

  it.each([
    ['no login', {}],
    ['a login to both', { local: login(VM_URL, 'a') }],
    ['a login with an old port', { local: login(OLD_URL, 'a') }],
  ])('get no key, and `up` and doctor name both: %s', async (_what, saved) => {
    save(saved);
    const before = everything();
    const both = "VMs 'appliance' and 'twin' have the same port 18081";
    await expect(up()).rejects.toThrow(both);
    const report = await runRuntimeDoctor({ fix: true });
    expect(report.findings.find(({ id }) => id === 'runtime:api-key')?.detail).toContain(both);
    if (saved.local) expect(report.findings.find(({ id }) => id === 'profile:local')?.detail).toContain(both);
    expect(() =>
      saveVmLogins('appliance', VM_URL, new Map([['local', newKey]]), readVmLogins('appliance'), { outcome })
    ).toThrow(both);
    expect(() => setVmLoginAddress('appliance', 'local', OLD_URL, VM_URL)).toThrow(both);
    // A port that no VM has is an earlier one of this VM.
    if (saved.local?.apiUrl === OLD_URL) return expect(everything()).toEqual(before);
    os.answers.delete = {};
    deleteVmAndProfile('appliance');
    expect(everything()).toEqual(before);
    expect(said()).not.toContain('removed');
  });

  it('get no signed request when a login has two keys', async () => {
    setPlatform('win32');
    save({ local: login(OLD_URL, 'a') });
    os.store.set('local', payload('b'));
    const before = everything();
    const { fixes } = await runRuntimeDoctor({ fix: true });
    expect(fixes?.map(({ detail }) => detail).join()).toContain("VMs 'appliance' and 'twin' have the same port");
    expect(everything()).toEqual(before);
  });

  it('are both named when a third one has a login to their port', async () => {
    fs.mkdirSync(vmFolder('third'), { recursive: true });
    fs.writeFileSync(path.join(vmFolder('third'), 'vm.json'), JSON.stringify({ name: 'third', hostPort: 18099 }));
    const file = { version: 1, activeProfile: null, profiles: { 'microvm-third': login(VM_URL, 'a') } } as const;
    expect(() => checkVmLogins('third', file, outcome)).toThrow("the port of the VMs 'appliance' and 'twin'");
  });
});

describe('a stored key that no profile has', () => {
  beforeEach(() => {
    setPlatform('win32');
    os.store.set('microvm', payload('whose'));
  });

  it('is kept by `up` and doctor, which say so', async () => {
    known = ['a', 'new'];
    save({ local: login(VM_URL, 'a') }, 'local');
    await up();
    expect(vi.mocked(console.log).mock.calls.join()).toContain('no profile says which server it is for');
    expect(profiles().local?.keyId).toBe('a');
    known = ['new'];
    const fixes = await fix();
    expect(fixes.map(({ detail }) => detail).join()).toContain('`appliance profile remove microvm`');
    expect(profiles().local?.keyId).toBe('new');
    expect(profiles().microvm).toBeUndefined();
    expect(os.store.get('microvm')).toBe(payload('whose'));
  });

  it('is kept when no key can be made without it', async () => {
    os.store.set('local', payload('whose'));
    save({});
    onCreateKey = () => {
      throw new Error('no key');
    };
    const before = everything();
    await expect(up()).rejects.toThrow('no profile says which server it is for');
    expect(() => saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome })).toThrow(
      'no profile says'
    );
    expect(everything()).toEqual(before);
  });

  it('gets its profile when the VM accepts it', async () => {
    known = ['whose'];
    await up();
    expect(profiles().microvm).toMatchObject({ apiUrl: VM_URL, keyId: 'whose' });
  });

  it('goes when the person removes that name', () => {
    save({});
    expect(removeProfile('microvm')).toBe(true);
    expect(os.store.size).toBe(0);
    expect(removeProfile('microvm')).toBe(false);
  });
});

it('is not replaced when it is saved while the keys of another login are settled', async () => {
  setPlatform('win32');
  known = ['b', 'just-saved'];
  save({ local: login(VM_URL, 'a') }, 'local');
  os.store.set('local', payload('b'));
  const saveOther = () => {
    save({ ...profiles(), microvm: login(VM_URL, 'just-saved', { secret: '' }) }, 'local');
    os.store.set('microvm', payload('just-saved'));
  };
  // Before the write that settles the first login, or right after it.
  onSigned = () => {
    onSigned = () => {};
    saveOther();
  };
  await expect(up()).rejects.toThrow('Another program has just changed');
  expect(os.store.get('microvm')).toBe(payload('just-saved'));
  save({ local: login(VM_URL, 'a') }, 'local');
  os.store.delete('microvm');
  os.store.set('local', payload('b'));
  os.onWrite = () => {
    os.onWrite = () => {};
    os.store.set('microvm', payload('just-saved'));
  };
  await up();
  expect(os.store.get('microvm')).toBe(payload('just-saved'));
});

it('is never replaced when it cannot be read', () => {
  setPlatform('win32');
  save({ local: login(VM_URL, 'a', { secret: '' }), microvm: login(VM_URL, 'b', { secret: '' }) });
  os.store.set('local', payload('a')).set('microvm', payload('b'));
  const before = everything();
  os.unreadable = 'microvm';
  const seen = readVmLogins('appliance');
  expect(() => saveVmLogins('appliance', VM_URL, both, seen, { outcome })).toThrow("'microvm' cannot be read");
  os.unreadable = '';
  os.store.set('microvm', 'damaged');
  const damaged = readVmLogins('appliance');
  expect(() => saveVmLogins('appliance', VM_URL, both, damaged, { outcome })).toThrow("'microvm' cannot be read");
  os.store.set('microvm', payload('b'));
  expect(everything()).toEqual(before);
});

it('is not moved to the credential store when a command only shows an error', () => {
  setPlatform('win32');
  save({ prod: login(REMOTE, 'p') }, 'prod');
  const before = everything();
  expect(activeProfileName()).toBe('prod');
  expect(everything()).toEqual(before);
});

it('leaves a login that only credentials.json has', () => {
  setPlatform('linux');
  const old = JSON.stringify(login(REMOTE, 'old'));
  for (const text of [old, '{"apiUrl": ']) {
    save({ local: login(VM_URL, 'a') }, 'local');
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, text);
    saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome });
    expect(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8')).toBe(text);
    expect(profiles().local?.keyId).toBe('new');
  }
  save({ local: login(VM_URL, 'a') }, 'local');
  fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(login(VM_URL, 'a')));
  saveVmLogins('appliance', VM_URL, both, readVmLogins('appliance'), { outcome });
  expect(JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'))).toMatchObject({ keyId: 'new' });
});

describe('what else is deleted with a VM', () => {
  const old = "This also deletes the kept old system 'appliance-vm-a' and the data in it.";
  let asked: string[][];
  const engine = (what: { status: number; stdout?: string; stderr?: string }) => {
    asked = [];
    os.engine = (args) => {
      asked.push(args);
      return args.includes('--what') ? { stdout: '', stderr: '', ...what } : { status: 0, stdout: '', stderr: '' };
    };
  };
  const ask = (...vms: string[]) => deleteQuestion('Delete it?', alsoDeleted(vms));

  it('is named in the question', () => {
    setPlatform('win32');
    engine({ status: 0 });
    expect(ask('appliance')).toBe('Delete it?');
    engine({ status: 0, stdout: `${old}\n` });
    expect(ask('appliance')).toBe(`Delete it?\n${old}`);
    expect(ask('a', 'b')).toBe(`Delete it?\n'a': ${old}\n'b': ${old}`);
  });

  it('is not kept back when an old engine cannot say it', () => {
    engine({ status: 2, stderr: "error: unexpected argument '--what' found" });
    setPlatform('win32');
    expect(ask('appliance')).toMatch(/If it was moved to a newer Alpine, this also deletes the kept old system/);
    setPlatform('darwin');
    expect(ask('appliance')).toBe('Delete it?');
  });

  it('stops the command when it cannot be read', () => {
    engine({ status: 1, stderr: 'the disk does not answer' });
    const print = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    expect(() => ask('appliance')).toThrow('exit 1');
    expect(print.mock.calls.join()).toMatch(/Nothing was deleted.*the disk does not answer/);
    exit.mockRestore();
    print.mockRestore();
  });

  it('is given to the engine, that deletes nothing else', () => {
    engine({ status: 0, stdout: `${old}\n` });
    deleteVmAndProfile('appliance', alsoDeleted(['appliance']).appliance);
    expect(asked.at(-1)).toEqual(['delete', 'appliance', `--told=${old}`]);
    engine({ status: 0 });
    deleteVmAndProfile('appliance', alsoDeleted(['appliance']).appliance);
    expect(asked.at(-1)).toEqual(['delete', 'appliance', '--told=']);
    // Nobody was asked, or the engine does not know it.
    for (const told of [undefined, null]) {
      deleteVmAndProfile('appliance', told);
      expect(asked.at(-1)).toEqual(['delete', 'appliance']);
    }
  });
});

describe.each(['darwin', 'win32', 'linux'])('deleting a VM on %s', (os_) => {
  beforeEach(() => {
    setPlatform(os_);
    os.answers.delete = () => fs.rmSync(vmFolder('appliance'), { recursive: true, force: true });
  });
  const stores = (keys: Record<string, string>) => {
    if (os_ !== 'linux') for (const [name, id] of Object.entries(keys)) os.store.set(name, payload(id));
  };

  it('removes its own logins, and keeps those to another server', () => {
    const prod = login(REMOTE, 'p');
    save({ local: login(REMOTE, 'a'), microvm: login(OLD_URL, 'b'), prod }, 'microvm');
    stores({ local: 'a', microvm: 'b', prod: 'p' });
    expect(deleteVmAndProfile('appliance')).toBe(0);
    expect(profiles()).toEqual({ local: login(REMOTE, 'a'), prod });
    expect([...os.store.keys()]).toEqual(os_ === 'linux' ? [] : ['local', 'prod']);

    save({ 'microvm-dev': login(DEV_URL, 'd') });
    expect(deleteVmAndProfile('dev')).toBe(0);
    expect(profiles()).toEqual({});
  });

  it('also removes the stored key when the engine has removed the login', () => {
    const team = login(DEV_URL, 'b');
    stores({ local: 'a', microvm: 'b' });
    save({ local: login(VM_URL, 'a'), microvm: team });
    os.answers.delete = () => {
      fs.rmSync(vmFolder('appliance'), { recursive: true, force: true });
      save({ microvm: team });
    };
    deleteVmAndProfile('appliance');
    expect([...os.store.keys()]).toEqual(os_ === 'linux' ? [] : ['microvm']);
    expect(profiles()).toEqual({ microvm: team });
  });

  it('keeps a stored key that no profile has, that cannot be read or that is new', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    save({ local: login(VM_URL, 'a', { secret: '' }) });
    stores({ local: 'a', microvm: 'whose' });
    os.unreadable = 'local';
    deleteVmAndProfile('appliance');
    if (os_ === 'linux') return;
    expect(error.mock.calls.join()).toContain("'local' was not removed: its key cannot be read");
    os.unreadable = '';
    os.answers.delete = () => os.store.set('local', payload('newer'));
    deleteVmAndProfile('appliance');
    expect(error.mock.calls.join()).toContain("stored key of 'local' has just been changed");
    os.answers.delete = {};
    os.store.set('local', 'damaged');
    deleteVmAndProfile('appliance');
    expect([...os.store]).toEqual([
      ['local', 'damaged'],
      ['microvm', payload('whose')],
    ]);
    expect(Object.keys(profiles())).toEqual(['local']);
  });

  it('keeps a login that is changed while the VM is deleted, and one that only credentials.json has', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    save({ local: login(VM_URL, 'a') });
    os.answers.delete = () => save({ local: login(VM_URL, 'b') });
    deleteVmAndProfile('appliance');
    expect(profiles().local?.keyId).toBe('b');
    const old = JSON.stringify(login(REMOTE, 'old'));
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, old);
    save({ local: login(VM_URL, 'a') }, 'local');
    os.answers.delete = {};
    deleteVmAndProfile('appliance');
    expect(profiles()).toEqual({});
    expect(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8')).toBe(old);
  });

  it('is no error when the logins cannot be read, and then keeps them', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.writeFileSync(PROFILES_FILE, '{"profiles": {"prod": {');
    stores({ local: 'a' });
    const before = everything();
    expect(deleteVmAndProfile('appliance')).toBe(0);
    expect(everything()).toEqual(before);
  });
});

it('belongs to the VM that the shared examples say', () => {
  const file = path.resolve(import.meta.dirname, '../../../vm/testdata/vm-logins.json');
  const { names, ports, logins } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    names: string[];
    ports: Record<string, number>;
    logins: { apiUrl: string; of: string[] }[];
  };
  for (const [vm, hostPort] of Object.entries(ports)) {
    fs.mkdirSync(vmFolder(vm), { recursive: true });
    fs.writeFileSync(path.join(vmFolder(vm), 'vm.json'), JSON.stringify({ name: vm, hostPort }));
  }
  const found = logins.map(({ apiUrl }) => ({ apiUrl, of: names.filter((vm) => isOwnLogin(apiUrl, vm)) }));
  expect(found).toEqual(logins);
});

it('keeps the Keychain entry of a profile whose encoded name is the name of another one', () => {
  setPlatform('darwin');
  const [spaced, encoded] = ['microvm-my dev', 'microvm-my%20dev'];
  save({ [spaced]: login(REMOTE, 'a', { secret: '' }), [encoded]: login(REMOTE, 'b', { secret: '' }) });
  os.store.set(encoded, payload('a')).set('microvm-my%2520dev', payload('b'));
  expect(savedCredentials(encoded, profiles()[encoded]!).map(({ key }) => key?.keyId)).toEqual(['b']);
  expect(resolveProfileSecret(encoded, profiles()[encoded]!)).toMatchObject({ keyId: 'b' });
  persistProfileCredential(encoded, login(REMOTE, 'c'));
  removeProfile(encoded);
  expect([...os.store]).toEqual([[encoded, payload('a')]]);
});

it('retires what an old version saved in the Keychain under a name with a space', () => {
  setPlatform('darwin');
  const url = 'http://api.appliance.localhost:18083';
  const [name, encoded] = ['microvm-my dev', 'microvm-my%20dev'];
  save({ [name]: login(url, 'a', { secret: '' }) });
  const saveNew = () =>
    saveVmLogins('my dev', url, new Map([[name, newKey]]), readVmLogins('my dev'), { outcome, storeOnly: true });
  os.store.set(name, payload('a'));
  os.refused = encoded;
  expect(saveNew).toThrow('refused the key');
  expect([...os.store]).toEqual([[name, payload('a')]]);
  os.refused = '';
  saveNew();
  expect([...os.store]).toEqual([[encoded, payload('new')]]);

  // A later write that fails puts both back.
  os.store.set(name, payload('a'));
  const before = [...os.store];
  const restore = keepProfileCredential(name, { managed: 'desktop' });
  persistProfileCredential(name, login(url, 'b'));
  expect([...os.store]).toEqual([[encoded, payload('b')]]);
  restore();
  expect([...os.store]).toEqual(before);

  // Also when the new key is there already.
  os.store.set(name, payload('a'));
  saveNew();
  expect([...os.store]).toEqual([[encoded, payload('new')]]);

  os.store.set(name, payload('a'));
  removeProfile(name);
  expect([...os.store]).toEqual([]);

  // Only macOS has had such names.
  setPlatform('win32');
  os.store.set(name, payload('a'));
  saveNew();
  expect(os.store.get(name)).toBe(payload('a'));
});

it('is not asked of a credential store that has the key already', () => {
  setPlatform('win32');
  os.store.set('microvm-dev', payload('new'));
  os.refused = 'microvm-dev';
  const keys = new Map([['microvm-dev', newKey]]);
  saveVmLogins('dev', DEV_URL, keys, readVmLogins('dev'), { outcome, storeOnly: true });
  expect(profiles()['microvm-dev']).toMatchObject({ apiUrl: DEV_URL, keyId: 'new', secret: '' });
});

it('is the only way to save a login of a VM', () => {
  const src = path.resolve(import.meta.dirname, '..');
  const writes = /\b(upsertProfile|saveCredentials|writeProfiles|persistProfileCredential)\b/;
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((file) =>
    /(?<!\.(spec|test))\.ts$/.test(file)
  );
  const writers = files.filter((file) => writes.test(fs.readFileSync(path.join(src, file), 'utf8')));
  // Commands that save what the person gave them, to the profile that they
  // named. All others, also new ones, save a VM's login with `saveVmLogins`.
  expect(writers.map((file) => file.replaceAll('\\', '/')).sort()).toEqual([
    'appliance-cloud-install.ts',
    'utils/credential-store.ts',
    'utils/credentials.ts',
    'utils/login.ts',
    'utils/profile-store.ts',
    'utils/rotate-key.ts',
  ]);
});
