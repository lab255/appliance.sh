import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// profile-store.ts reads the home folder when it loads: never the real one.
const { home, store, entry } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-recover-key-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return {
    home,
    entry: (id: string, secret: string) => JSON.stringify({ id, secret }),
    store: {
      /** The kind of error for every read. */
      state: '' as '' | 'denied' | 'helper-missing' | 'malformed',
      read: [] as string[],
      written: [] as string[],
      refuse: '',
      garble: false,
      platform: 'linux' as NodeJS.Platform,
      entries: new Map<string, string>(),
    },
  };
});
// Nor the real credential store. With `platform` set to that of a system that
// has one, `entries` stands in for it, and the real code reads it.
vi.mock('./credential-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./credential-store.js')>();
  return {
    ...original,
    migrateWindowsCredentialFiles: vi.fn(() => {
      throw new Error('Reading must not move any credentials');
    }),
    savedCredentials: ((name, profile) =>
      original.__testing.savedCredentialsWithBackend(name, profile, store.platform, () => ({
        get: (target) => {
          const account = (target as { identifier: string }).identifier;
          store.read.push(account);
          if (store.state) throw new original.CredentialStoreError(store.state, 'no');
          const value = store.entries.get(account);
          return value === undefined ? null : Buffer.from(value);
        },
      }))) satisfies typeof original.savedCredentials,
    persistProfileCredential: ((name, profile) => {
      const refused = store.refuse === name;
      if (store.platform !== 'win32' && !(store.platform === 'darwin' && profile.managed === 'desktop')) {
        if (refused) throw new Error('The disk is full');
        return { profile, credentialWriteFailed: false };
      }
      // As on macOS, where the real one hands the key back for the file.
      if (refused && store.platform === 'darwin') return { profile, credentialWriteFailed: true };
      if (refused) throw new Error('The store is locked');
      store.written.push(name);
      store.entries.set(name, entry(profile.keyId, store.garble ? 'sk_garbled' : profile.secret));
      return { profile: { ...profile, secret: '' }, credentialWriteFailed: false };
    }) satisfies typeof original.persistProfileCredential,
    keepProfileCredential: ((name) => {
      const before = store.entries.get(name);
      return () => void (before === undefined ? store.entries.delete(name) : store.entries.set(name, before));
    }) satisfies typeof original.keepProfileCredential,
  };
});
const {
  LEGACY_CREDENTIALS_FILE,
  PROFILES_FILE,
  readProfiles: readAnyProfiles,
  writeProfiles,
} = await import('./profile-store.js');
const { parseKeys, readKeysScript, recoverKey, VM_KEYS_DIR } = await import('./vm-recover-key.js');
const readProfiles = () => readAnyProfiles({ migrateCredentials: false });
type Deps = NonNullable<Parameters<typeof recoverKey>[2]>;

const SECRET = 'sk_first-secret';
const OTHER_SECRET = 'sk_other-secret';
const first = { id: 'apikey_1', name: 'Dev Machine', secret: SECRET, createdAt: '2026-01-02T03:04:05.000Z' };
const other = {
  id: 'apikey_2',
  name: 'Laptop\u001b[2J',
  secret: OTHER_SECRET,
  createdAt: '2026-02-02T03:04:05.000Z',
  lastUsedAt: '2026-03-04T03:04:05.000Z',
  role: 'member',
};
/** What the script in the VM prints for these files. */
const files = (...texts: string[]) =>
  [...texts.map((text) => `key:${Buffer.from(text).toString('base64')}`), `keys:${texts.length}`, ''].join('\n');
const lines = (...keys: object[]) => files(...keys.map((key) => JSON.stringify(key)));
const running = {
  name: 'dev',
  exists: true,
  running: true,
  clusterReady: true,
  cluster: true,
  phase: 'ready',
  hostPort: 18081,
};

/** A VM with the key `first`, whose server accepts every key it has. */
function deps(change: Partial<Deps> = {}): Deps {
  return {
    status: () => running,
    readKeys: () => lines(first),
    ask: async (_url, { secret }) => (secret === SECRET || secret === OTHER_SECRET ? 'accepted' : 'refused'),
    choose: null,
    ...change,
  };
}

const VM_URL = 'http://api.appliance.localhost:18081';
const elsewhere = { apiUrl: 'https://example.com', keyId: 'id', secret: 'other' };
const save = (secret: string, name = 'microvm-dev') =>
  writeProfiles({
    version: 1,
    activeProfile: 'elsewhere',
    profiles: {
      elsewhere,
      [name]: { apiUrl: 'http://api.appliance.localhost:18081', keyId: 'apikey_0', secret, managed: 'cli' },
    },
  });
const saved = () => fs.readFileSync(PROFILES_FILE, 'utf8');

/** What the person is told, which never has a key in it. */
async function told(...args: Parameters<typeof recoverKey>): Promise<string> {
  const text = await recoverKey(...args).catch((error: Error) => `failed: ${error.message}`);
  for (const secret of [SECRET, OTHER_SECRET]) expect(text).not.toContain(secret);
  return text;
}

beforeEach(() => {
  store.state = '';
  store.read = [];
  store.written = [];
  store.refuse = '';
  store.garble = false;
  store.platform = 'linux';
  store.entries.clear();
  fs.rmSync(path.join(home, '.appliance'), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, '.appliance'));
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('recoverKey', () => {
  it('saves the key of the VM, and leaves the other profiles and the active one', async () => {
    save('sk_dead');
    expect(await told('dev', undefined, deps())).toBe(
      "Saved the key Dev Machine (made 2026-01-02, never used) for the VM 'dev' to the profile 'microvm-dev'."
    );
    const file = readProfiles();
    expect(file.activeProfile).toBe('elsewhere');
    expect(file.profiles.elsewhere).toMatchObject(elsewhere);
    expect(file.profiles['microvm-dev']).toMatchObject({ keyId: first.id, secret: SECRET, managed: 'cli' });
    expect(file.profiles['microvm-dev'].apiUrl).toContain(':18081');
  });

  it('saves the key of the default VM for the desktop app too', async () => {
    expect(await told('appliance', undefined, deps({ status: () => ({ ...running, name: 'appliance' }) }))).toMatch(
      /to the profile 'local' and 'microvm'\.$/
    );
    const { profiles } = readProfiles();
    expect(Object.keys(profiles).sort()).toEqual(['local', 'microvm']);
    expect(profiles.microvm.secret).toBe(SECRET);
  });

  it('changes nothing when the saved key works, and does not read the VM', async () => {
    save(OTHER_SECRET);
    const before = saved();
    const readKeys = vi.fn();
    expect(await told('dev', undefined, deps({ readKeys }))).toBe(
      "The saved key for the VM 'dev' works. Nothing was changed."
    );
    expect(readKeys).not.toHaveBeenCalled();
    expect(saved()).toBe(before);
  });

  it.each<[string, Partial<Deps>, string]>([
    ['no answer from the engine', { status: () => null }, "Could not find out if the VM 'dev' is running"],
    ['no VM', { status: () => ({ ...running, exists: false }) }, "There is no VM named 'dev'."],
    ['a damaged status', { status: () => ({ ...running, running: 'false' }) }, 'Could not find out if'],
    ['a status without a port', { status: () => ({ ...running, hostPort: '18081' }) }, 'Could not find out if'],
    ['a VM that starts', { status: () => ({ ...running, clusterReady: false }) }, "The VM 'dev' is still starting."],
    [
      'a VM that is nearly there',
      { status: () => ({ ...running, phase: 'ingress' }) },
      "The VM 'dev' is still starting.",
    ],
    ['a VM without a server', { status: () => ({ ...running, cluster: false }) }, "The VM 'dev' runs without a server"],
    ['a stopped VM', { status: () => ({ ...running, running: false }) }, "The VM 'dev' is not running."],
    [
      'a silent server',
      { ask: async () => 'unclear' },
      "The server in the VM 'dev' gives no clear answer. Nothing was changed.",
    ],
    ['a failed read', { readKeys: () => null }, "Could not read the keys in the VM 'dev'."],
    [
      'a damaged key',
      { readKeys: () => files(JSON.stringify(first), `{"id":"${SECRET}`) },
      "Could not read the keys in the VM 'dev'.",
    ],
    ...(
      [
        ['name', 1],
        ['name', undefined],
        ['id', '../1'],
        ['id', `apikey_${SECRET}`],
        ['id', `apikey_sk_dead`], // the secret of the saved key
        ['createdAt', '2026-99-99T'],
        ['secret', ''],
        ['createdAt', 'yesterday'],
        ['lastUsedAt', 7],
        ['role', { admin: true }],
      ] as const
    ).map(([field, value]): [string, Partial<Deps>, string] => [
      `a key with ${field} ${JSON.stringify(value)}`,
      { readKeys: () => lines({ ...first, [field]: value }) },
      "Could not read the keys in the VM 'dev'.",
    ]),
    ['an empty file', { readKeys: () => files('', JSON.stringify(first)) }, "Could not read the keys in the VM 'dev'."],
    [
      'a cut answer',
      { readKeys: () => lines(first).replace(/keys:.*/, '') },
      "Could not read the keys in the VM 'dev'.",
    ],
    [
      'a lost line',
      { readKeys: () => lines(first).replace('keys:1', 'keys:2') },
      "Could not read the keys in the VM 'dev'.",
    ],
    [
      'something after the number of keys',
      { readKeys: () => `${lines(first)}key:\nkeys:2\n` },
      "Could not read the keys in the VM 'dev'.",
    ],
    ['two numbers', { readKeys: () => `keys:1\n${lines(first)}` }, "Could not read the keys in the VM 'dev'."],
    [
      'a line of something else',
      { readKeys: () => `hello\n${lines(first)}` },
      "Could not read the keys in the VM 'dev'.",
    ],
    [
      'a character that is not Base64',
      { readKeys: () => lines(first).replace('key:', 'key:!') },
      "Could not read the keys in the VM 'dev'.",
    ],
    ['the same key twice', { readKeys: () => lines(first, first) }, "Could not read the keys in the VM 'dev'."],
    ['a VM without a key', { readKeys: () => lines() }, "The VM 'dev' has no key yet."],
    ['a refused key', { ask: async () => 'refused' }, "The VM 'dev' refuses every key"],
  ])('changes nothing with %s', async (_case, change, message) => {
    save('sk_dead');
    const before = saved();
    expect(await told('dev', undefined, deps(change))).toContain(`failed: ${message}`);
    expect(saved()).toBe(before);
  });

  it('never says that a key is saved when the credential store gives another one back', async () => {
    store.platform = 'win32';
    store.garble = true;
    expect(await told('dev', undefined, deps())).toMatch(
      /^failed: The key works, but a different one was read back from the profile 'microvm-dev'\./
    );
  });

  // Without a key and a token `up` fails too. The engine makes a new token at
  // the next start.
  it.each([
    ['a token', true, 'Make one with `appliance vm up --cluster --name dev`.'],
    [
      'no token',
      false,
      'Restart the VM, which keeps its apps and data: `appliance vm stop --name dev`, ' +
        'then `appliance vm up --cluster --name dev`. This makes one.',
    ],
  ])('says how to make the first key with %s', async (_case, token, advice) => {
    const vm = path.join(home, '.appliance', 'vm', 'dev');
    fs.mkdirSync(vm, { recursive: true });
    if (token) fs.writeFileSync(path.join(vm, 'bootstrap-token'), 'token');
    const text = await told('dev', undefined, deps({ readKeys: () => lines() }));
    expect(text).toBe(`failed: The VM 'dev' has no key yet. ${advice}`);
  });

  it('names a new VM only after every key was refused, and what that deletes', async () => {
    const ask = vi.fn<Deps['ask']>(async () => 'refused');
    const text = await told('dev', first.id, deps({ readKeys: () => lines(first, other), ask }));
    expect(ask.mock.calls.map(([, { keyId }]) => keyId)).toEqual([first.id, other.id]);
    // Not doctor, which sends people here.
    expect(text).not.toContain('doctor');
    const restart = text.indexOf('`appliance vm stop --name dev`');
    const reset = text.indexOf('last resort is a new VM: `appliance vm reset --name dev`');
    expect(restart).toBeGreaterThan(0);
    expect(reset).toBeGreaterThan(restart);
    expect(text).toMatch(/This deletes all apps and data in the VM\.$/);
  });

  it('names the keys that work when only the chosen one is refused', async () => {
    const ask: Deps['ask'] = async (_url, { keyId }) => (keyId === other.id ? 'accepted' : 'refused');
    const text = await told('dev', first.id, deps({ readKeys: () => lines(first, other), ask }));
    expect(text).toContain('Choose one that it accepts with --key <id>:\n  apikey_2');
    expect(text).not.toContain('reset');
    expect(text).not.toContain('apikey_1');
  });

  it('asks which key, the last used first and without control characters', async () => {
    const choose = vi.fn(async () => other.id);
    expect(await told('dev', undefined, deps({ readKeys: () => lines(first, other), choose }))).toContain(
      'Laptop[2J (made 2026-02-02, last used 2026-03-04, limited access)'
    );
    expect(choose.mock.calls).toMatchObject([['dev', [{ value: other.id }, { value: first.id }]]]);
    expect(readProfiles().profiles['microvm-dev'].secret).toBe(OTHER_SECRET);
  });

  it('takes an option instead of an answer without a terminal', async () => {
    const two = deps({ readKeys: () => lines(first, other) });
    expect(await told('dev', undefined, two)).toMatch(
      /has 2 keys\. Choose one with --key <id>:\n {2}apikey_2 .*\n {2}apikey_1 /
    );
    expect(await told('dev', 'apikey_9', two)).toContain('has no key with this id. It has:\n  apikey_2');
    expect(fs.existsSync(PROFILES_FILE)).toBe(false);
    expect(await told('dev', first.id, two)).toContain('Saved the key Dev Machine');
  });

  it('keeps a key that another program saved meanwhile', async () => {
    save('sk_dead');
    const readKeys = () => {
      save('sk_newer');
      return lines(first);
    };
    expect(await told('dev', undefined, deps({ readKeys }))).toContain('Another program has just changed');
    expect(readProfiles().profiles['microvm-dev'].secret).toBe('sk_newer');
  });

  const appliance = (change: Partial<Deps> = {}) =>
    deps({ status: () => ({ ...running, name: 'appliance' }), ...change });
  const vmKey = (secret: string, managed: 'cli' | 'desktop' = 'cli') => ({
    apiUrl: VM_URL,
    keyId: 'apikey_0',
    secret,
    managed,
  });

  it.each<[string, string, Record<string, string | undefined>]>([
    ['a remote server', 'dev', { 'microvm-dev': 'https://example.com' }],
    ['another host name', 'dev', { 'microvm-dev': 'http://other.localhost:18081' }],
    ['another address of this computer', 'dev', { 'microvm-dev': 'http://127.0.0.2:18081' }],
    ['the port of another VM', 'dev', { 'microvm-dev': 'http://api.appliance.localhost:18082' }],
    ['another path', 'dev', { 'microvm-dev': 'http://api.appliance.localhost:18081/team' }],
    ['no address', 'dev', { 'microvm-dev': undefined }],
    ['a remote server, in the first profile', 'appliance', { local: 'https://example.com' }],
    ['a remote server, in the second profile', 'appliance', { local: VM_URL, microvm: 'https://example.com' }],
  ])('never reads, sends or replaces the key of a login with %s', async (_what, vm, addresses) => {
    store.platform = 'darwin';
    const otherVm = path.join(home, '.appliance/vm/other');
    fs.mkdirSync(otherVm, { recursive: true });
    fs.writeFileSync(path.join(otherVm, 'vm.json'), JSON.stringify({ hostPort: 18082 }));
    const profiles = Object.fromEntries(
      Object.entries(addresses).map(([name, apiUrl]) => [
        name,
        { apiUrl, keyId: 'id', secret: 's', managed: 'desktop' },
      ])
    );
    fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, activeProfile: null, profiles }));
    const before = saved();
    const [ask, readKeys] = [vi.fn<Deps['ask']>(), vi.fn()];
    const text = await told(vm, undefined, deps({ status: () => ({ ...running, name: vm }), ask, readKeys }));
    expect(text).toMatch(/^failed: The VM .* cannot save its key: the profile .* Nothing was changed\. /);
    expect(text).toContain('appliance profile remove');
    expect(saved()).toBe(before);
    expect([ask.mock.calls, readKeys.mock.calls, store.written]).toEqual([[], [], []]);
  });

  it.each<[string, NodeJS.Platform, string, Record<string, string>, string]>([
    [
      'another key in the Keychain',
      'darwin',
      'sk_dead',
      { 'microvm-dev': entry('id', OTHER_SECRET) },
      'different keys',
    ],
    ['a damaged key in the Keychain', 'darwin', OTHER_SECRET, { 'microvm-dev': '{"id"' }, 'the Keychain is damaged'],
    ['another key in Windows', 'win32', 'sk_dead', { 'microvm-dev': entry('id', OTHER_SECRET) }, 'different keys'],
  ])('changes nothing when a profile also has %s', async (_what, platform, secret, entries, message) => {
    store.platform = platform;
    writeProfiles({ version: 1, activeProfile: null, profiles: { 'microvm-dev': vmKey(secret, 'desktop') } });
    store.entries = new Map(Object.entries(entries));
    const before = saved();
    const ask = vi.fn<Deps['ask']>();
    const text = await told('dev', undefined, deps({ ask }));
    expect(text).toContain("failed: The profile 'microvm-dev' is not clear: ");
    expect(text).toContain(message);
    expect(text).toContain('Nothing was changed.');
    expect(text.includes('doctor --fix')).toBe(message === 'different keys');
    expect(saved()).toBe(before);
    expect(store.entries).toEqual(new Map(Object.entries(entries)));
    expect(ask).not.toHaveBeenCalled();
  });

  it('puts the address right when the VM has another port now', async () => {
    writeProfiles({
      version: 1,
      activeProfile: 'elsewhere',
      profiles: { elsewhere, 'microvm-dev': { ...vmKey(OTHER_SECRET), apiUrl: 'http://api.appliance.localhost:9999' } },
    });
    const ask = vi.fn(deps().ask);
    expect(await told('dev', undefined, deps({ ask }))).toContain('was not up to date and is repaired.');
    expect(ask.mock.calls.map(([url]) => url)).toEqual([VM_URL]);
    expect(readProfiles().profiles['microvm-dev']).toMatchObject(vmKey(OTHER_SECRET));
  });

  it('leaves a key in the Keychain under its old name', async () => {
    store.platform = 'darwin';
    const old = entry(other.id, OTHER_SECRET);
    store.entries.set('microvm-my dev', old);
    const profile = { ...vmKey('', 'desktop'), keyId: other.id };
    writeProfiles({ version: 1, activeProfile: null, profiles: { 'microvm-my dev': profile } });
    const status = () => ({ ...running, name: 'my dev' });
    expect(await told('my dev', undefined, deps({ status }))).toContain('works. Nothing was changed.');
    expect([...store.entries]).toEqual([['microvm-my dev', old]]);
  });

  it.each<[string, string]>([
    ['is in no profile', JSON.stringify({ ...elsewhere, secret: 'only here' })],
    ['is for this VM', JSON.stringify({ apiUrl: VM_URL, keyId: other.id, secret: OTHER_SECRET })],
    ['has a profile without its key', JSON.stringify({ apiUrl: VM_URL, keyId: 'apikey_0', secret: 'only here' })],
    ['is damaged', JSON.stringify({ apiUrl: VM_URL, secret: 'only here' })],
    ['cannot be read', '{"apiUrl"'],
  ])('leaves the login of an old version that %s', async (_what, text) => {
    writeProfiles({ version: 1, activeProfile: 'microvm-dev', profiles: { 'microvm-dev': vmKey('sk_dead') } });
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, text);
    const readKeys = () => lines({ ...first, name: 'for only here' });
    const answer = await told('dev', undefined, deps({ readKeys }));
    expect(answer).toContain(text.includes('only here') ? 'Saved the key (made' : 'Saved the key for only here');
    expect(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8')).toBe(text);
    expect(readProfiles().profiles['microvm-dev'].secret).toBe(SECRET);
  });

  it('shows no secret of an old login that stays', async () => {
    save('sk_dead');
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify({ ...elsewhere, secret: 'sk_from-before' }));
    const readKeys = () => lines({ ...first, name: 'for sk_from-before' });
    expect(await told('dev', undefined, deps({ readKeys }))).toContain('Saved the key (made');
  });

  it('keeps an old login that another program saves meanwhile', async () => {
    writeProfiles({ version: 1, activeProfile: null, profiles: { 'microvm-dev': vmKey('sk_dead') } });
    const readKeys = () => {
      fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(elsewhere));
      return lines(first);
    };
    expect(await told('dev', undefined, deps({ readKeys }))).toContain('Saved the key');
    expect(JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'))).toEqual(elsewhere);
  });

  it('leaves the login of an old version when another profile is the active one', async () => {
    save('sk_dead');
    const old = JSON.stringify({ ...elsewhere, secret: 'only here' });
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, old);
    expect(await told('dev', undefined, deps())).toContain('Saved the key');
    expect(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8')).toBe(old);
  });

  it('keeps the login of an old version that has no profiles.json yet', async () => {
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(elsewhere));
    expect(await told('dev', undefined, deps())).toContain('Saved the key');
    expect(readProfiles()).toMatchObject({ activeProfile: 'default', profiles: { default: elsewhere } });
  });

  it('checks every profile, and saves the key that works to the one that lost it', async () => {
    writeProfiles({
      version: 1,
      activeProfile: 'local',
      profiles: { local: vmKey('sk_dead'), microvm: vmKey(OTHER_SECRET) },
    });
    const readKeys = vi.fn();
    expect(await told('appliance', undefined, appliance({ readKeys }))).toBe(
      "Saved the working key of this computer for the VM 'appliance' to the profile 'local'."
    );
    expect(readKeys).not.toHaveBeenCalled();
    expect(readProfiles().profiles.local.secret).toBe(OTHER_SECRET);
    expect(readProfiles().profiles.microvm.secret).toBe(OTHER_SECRET);
  });

  it('completes a profile whose key only the credential store has, and leaves the key', async () => {
    store.platform = 'win32';
    store.entries.set('microvm-dev', entry(other.id, OTHER_SECRET));
    const readKeys = () => lines(first, other);
    expect(await told('dev', undefined, deps({ readKeys }))).toBe(
      "The saved key for the VM 'dev' works. The profile 'microvm-dev' was not up to date and is repaired."
    );
    expect(readProfiles().profiles['microvm-dev']).toMatchObject({ apiUrl: VM_URL, keyId: other.id, secret: '' });
    expect(store.written).toEqual([]);
    expect(await told('dev', undefined, deps())).toContain('works. Nothing was changed.');
  });

  it('completes a profile that has the id of an older key', async () => {
    store.platform = 'win32';
    writeProfiles({ version: 1, activeProfile: null, profiles: { 'microvm-dev': vmKey('') } });
    store.entries.set('microvm-dev', entry(other.id, OTHER_SECRET));
    expect(await told('dev', undefined, deps())).toContain('was not up to date and is repaired.');
    expect(readProfiles().profiles['microvm-dev'].keyId).toBe(other.id);
    expect(store.written).toEqual([]);
  });

  it('never sends a key without a profile that is not one of the VM', async () => {
    store.platform = 'win32';
    store.entries.set('microvm-dev', entry('apikey_9', 'sk_of-another-server'));
    const ask = vi.fn<Deps['ask']>();
    const text = await told('dev', undefined, deps({ ask }));
    expect(text).toContain('the Credential Manager has a key for it that is not one of the VM');
    expect(ask).not.toHaveBeenCalled();
    expect(store.written).toEqual([]);
  });

  it('puts the first profile back when the second could not be saved', async () => {
    store.platform = 'win32';
    store.refuse = 'microvm';
    expect(await told('appliance', undefined, appliance())).toBe('failed: The store is locked. The key was not saved.');
    expect([...store.entries]).toEqual([]);
    expect(readProfiles().profiles).toEqual({});
    store.refuse = '';
    expect(await told('appliance', undefined, appliance())).toContain("to the profile 'local' and 'microvm'.");
    for (const name of ['local', 'microvm']) {
      expect(readProfiles().profiles[name]).toMatchObject({ apiUrl: VM_URL, keyId: first.id, secret: '' });
      expect(store.entries.get(name)).toBe(entry(first.id, SECRET));
    }
  });

  it('keeps a key that another program saved meanwhile to the second profile', async () => {
    const readKeys = () => {
      writeProfiles({ version: 1, activeProfile: null, profiles: { microvm: vmKey('sk_newer') } });
      return lines(first);
    };
    expect(await told('appliance', undefined, appliance({ readKeys }))).toContain('Another program has just changed');
    expect(Object.keys(readProfiles().profiles)).toEqual(['microvm']);
  });

  it('says so when the key cannot be saved', async () => {
    save('sk_dead');
    const before = saved();
    store.refuse = 'microvm-dev';
    expect(await told('dev', undefined, deps())).toBe('failed: The disk is full. The key was not saved.');
    expect(saved()).toBe(before);
  });

  it('never puts a key in the file that the credential store refused', async () => {
    store.platform = 'darwin';
    writeProfiles({
      version: 1,
      activeProfile: 'local',
      profiles: { local: vmKey('', 'desktop'), microvm: vmKey('', 'desktop') },
    });
    const before = saved();
    store.refuse = 'microvm';
    expect(await told('appliance', undefined, appliance())).toBe(
      "failed: The credential store refused the key of 'microvm'. The key was not saved."
    );
    expect(saved()).toBe(before);
    expect([...store.entries]).toEqual([]);
  });

  it('never shows a name that holds a key', async () => {
    const named = { ...first, name: `my ${OTHER_SECRET.slice(0, 4)}\u0000${OTHER_SECRET.slice(4)}` };
    const text = await told('dev', undefined, deps({ readKeys: () => lines(named, other) }));
    expect(text).toContain('apikey_1  (made 2026-01-02, never used)');
    expect(await told('dev', first.id, deps({ readKeys: () => lines(named, other) }))).toContain(
      'Saved the key (made 2026-01-02, never used)'
    );
  });

  it('never shows a name that holds a key which only this computer has', async () => {
    save('sk_dead');
    const named = { ...first, name: 'my sk_dead key' };
    expect(await told('dev', undefined, deps({ readKeys: () => lines(named) }))).toContain('Saved the key (made');
  });

  it('accepts a key without a name, and fields that it does not know', async () => {
    const unnamed = { ...first, name: '', tenantId: 'default' };
    expect(await told('dev', undefined, deps({ readKeys: () => lines(unnamed) }))).toContain('Saved the key (made');
  });

  it('gives up after a while, not counting the time to choose', async () => {
    vi.useFakeTimers();
    try {
      const many = Array.from({ length: 50 }, (_, n) => ({ ...first, id: `apikey_${n}`, secret: `sk_${n}-dead` }));
      const ask = vi.fn<Deps['ask']>(async (_url, _key, timeout) => {
        vi.advanceTimersByTime(timeout!);
        return 'refused';
      });
      const choose = async () => {
        vi.advanceTimersByTime(3_600_000);
        return 'apikey_0';
      };
      expect(await told('dev', undefined, deps({ readKeys: () => lines(...many), choose, ask }))).toContain(
        'gives no clear answer'
      );
      expect(ask.mock.calls.length).toBeLessThan(5);
      expect(ask.mock.calls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['dev $HOME', '--root', 'a"b', "it's", '%PATH%', ''])('refuses the VM name %j', async (name) => {
    const status = vi.fn();
    expect(await told(name, undefined, deps({ status }))).toContain('takes only VM names of');
    expect(status).not.toHaveBeenCalled();
  });

  it('puts a name with a space in quotes', async () => {
    const status = () => ({ ...running, name: 'my dev', running: false });
    expect(await told('my dev', undefined, deps({ status }))).toContain('`appliance vm up --cluster --name "my dev"`');
  });

  it.each(['denied', 'helper-missing', 'malformed'] as const)(
    'never replaces a saved key that is %s',
    async (state) => {
      store.platform = 'win32';
      save('');
      const before = saved();
      store.state = state;
      expect(await told('dev', undefined, deps())).toMatch(/Could not read the saved key|is damaged/);
      expect(saved()).toBe(before);
    }
  );

  it.each([
    ['before', '{"profiles": {"elsewhere"'],
    ['meanwhile', '{"profiles": {"elsewhere"'],
    ['before', '{"version":1,"activeProfile":null,"profiles":[]}'],
  ])('never writes over a profiles.json damaged %s: %s', async (when, text) => {
    const damage = () => fs.writeFileSync(PROFILES_FILE, text);
    if (when === 'before') damage();
    const readKeys = vi.fn(() => {
      damage();
      return lines(first);
    });
    expect(await told('dev', undefined, deps({ readKeys }))).toContain(
      `Could not read ${PROFILES_FILE}, so nothing was changed.`
    );
    expect(saved()).toBe(text);
    expect(readKeys).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  });
});

it('is named when the server makes no key because it has one', async () => {
  const fetch = vi.fn(async () => new Response('{"error":"exists"}', { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  try {
    const { mintVmKey } = await import('./microvm-up.js');
    await expect(mintVmKey('dev', 'http://localhost:1', 'token')).rejects.toThrow(
      "The VM 'dev' has a key, but this computer has no working copy of it. " +
        'Run `appliance vm recover-key dev` to get it back.'
    );
    fetch.mockResolvedValueOnce(new Response('no', { status: 401 }));
    await expect(mintVmKey('dev', 'http://localhost:1', 'token')).rejects.toThrow('HTTP 401');
  } finally {
    vi.unstubAllGlobals();
  }
});

// The command reads the server's own files. If the server keeps its keys in
// another way or place, this has to change with it.
describe('the key files of the server', () => {
  it('are where the VM tells its server to keep its data', () => {
    const guest = fs.readFileSync(new URL('../../../vm/src/guest.rs', import.meta.url), 'utf8');
    const dataDir = /"dataDir": "([^"]+)"/.exec(guest)?.[1];
    expect(VM_KEYS_DIR).toBe(`${dataDir}/api-keys`);
  });

  it.skipIf(process.platform === 'win32')('are read whole by the script in the VM', async () => {
    const dataDir = path.join(home, 'data');
    process.env.APPLIANCE_BASE_CONFIG = JSON.stringify({
      type: 'appliance-base-kubernetes',
      name: 'test',
      kubernetes: { dataDir },
    });
    const { ApiKeyService } = await import('../../../api-server/src/services/api-key.service');
    const read = () =>
      parseKeys(execFileSync('/bin/sh', ['-c', readKeysScript(path.join(dataDir, 'api-keys'))], { encoding: 'utf8' }));
    expect(read()).toEqual([]);

    const service = new ApiKeyService();
    const made = await service.create("Dev Machine (it's me)");
    const member = await service.create('Other', 'member');
    await service.updateLastUsed(member.id);
    // What an interrupted write leaves is not a key.
    fs.writeFileSync(path.join(dataDir, 'api-keys', 'apikey_3.json.tmp-1'), '{"id"');
    const keys = read();
    expect(keys).toHaveLength(2);
    expect(keys).toContainEqual(expect.objectContaining(made));
    expect(keys).toContainEqual(expect.objectContaining({ ...member, lastUsedAt: expect.any(String) }));
  });
});
