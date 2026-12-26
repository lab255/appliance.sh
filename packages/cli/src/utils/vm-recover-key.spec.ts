import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// profile-store.ts reads the home folder when it loads: never the real one.
const { home, store } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-recover-key-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return {
    home,
    store: {
      state: '',
      refuse: '',
      garble: false,
      platform: 'linux' as NodeJS.Platform,
      entries: new Map<string, string>(),
    },
  };
});
// Nor the real credential store. With `platform` set to that of a system that
// has one, `entries` stands in for it.
vi.mock('./credential-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./credential-store.js')>();
  const inStore = (managed?: string) =>
    store.platform === 'win32' || (store.platform === 'darwin' && managed === 'desktop');
  const parse = (name: string) =>
    JSON.parse(store.entries.get(name) ?? 'null') as { keyId: string; secret: string } | null;
  return {
    ...original,
    migrateWindowsCredentialFiles: vi.fn(() => {
      throw new Error('Reading must not move any credentials');
    }),
    resolveProfileSecret: ((name, profile) =>
      (inStore(profile.managed) && parse(name)) || {
        keyId: profile.keyId,
        secret: profile.secret,
      }) satisfies typeof original.resolveProfileSecret,
    probeProfileCredential: ((name, profile) => {
      if (store.state) return { state: store.state };
      if (!inStore(profile.managed)) return { state: 'not-applicable' };
      return store.entries.has(name) ? { state: 'migrated', keyId: '' } : { state: 'missing' };
    }) as typeof original.probeProfileCredential,
    persistProfileCredential: ((name, profile) => {
      const refused = store.refuse === name;
      if (!inStore(profile.managed)) {
        if (refused) throw new Error('The disk is full');
        return { profile, credentialWriteFailed: false };
      }
      // As on macOS, where the real one hands the key back for the file.
      if (refused) return { profile, credentialWriteFailed: true };
      const secret = store.garble ? 'sk_garbled' : profile.secret;
      store.entries.set(name, JSON.stringify({ keyId: profile.keyId, secret }));
      return { profile: { ...profile, secret: '' }, credentialWriteFailed: false };
    }) satisfies typeof original.persistProfileCredential,
  };
});
const { PROFILES_FILE, readProfiles: readAnyProfiles, writeProfiles } = await import('./profile-store.js');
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
const running = { name: 'dev', exists: true, running: true, backend: 'vz', clusterReady: true, hostPort: 18081 };

/** A VM with the key `first`, whose server accepts every key it has. */
function deps(change: Partial<Deps> = {}): Deps {
  return {
    status: () => running,
    readKeys: () => lines(first),
    ask: async (_url, _id, secret) => (secret === SECRET || secret === OTHER_SECRET ? 'accepted' : 'refused'),
    choose: null,
    ...change,
  };
}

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
      /^failed: The key works, but it could not be saved: A different key was read back\./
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
    expect(ask.mock.calls.map(([, id]) => id)).toEqual([first.id, other.id]);
    // Not doctor, which sends people here.
    expect(text).not.toContain('doctor');
    const restart = text.indexOf('`appliance vm stop --name dev`');
    const reset = text.indexOf('last resort is a new VM: `appliance vm reset --name dev`');
    expect(restart).toBeGreaterThan(0);
    expect(reset).toBeGreaterThan(restart);
    expect(text).toMatch(/This deletes all apps and data in the VM\.$/);
  });

  it('names the keys that work when only the chosen one is refused', async () => {
    const ask: Deps['ask'] = async (_url, id) => (id === other.id ? 'accepted' : 'refused');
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
    expect(choose).toHaveBeenCalledWith('dev', [other, first]);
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
    expect(await told('dev', undefined, deps({ readKeys }))).toContain('Another program has just saved a key');
    expect(readProfiles().profiles['microvm-dev'].secret).toBe('sk_newer');
  });

  const appliance = (change: Partial<Deps> = {}) =>
    deps({ status: () => ({ ...running, name: 'appliance' }), ...change });
  const vmKey = (secret: string, managed: 'cli' | 'desktop' = 'cli') => ({
    apiUrl: 'http://api.appliance.localhost:18081',
    keyId: 'apikey_0',
    secret,
    managed,
  });

  it.each(['local', 'microvm'])('never touches a login to another server named %s', async (name) => {
    writeProfiles({ version: 1, activeProfile: name, profiles: { [name]: { ...elsewhere, managed: 'cli' } } });
    const own = name === 'local' ? 'microvm' : 'local';
    const ask = vi.fn<Deps['ask']>(async () => 'accepted');
    expect(await told('appliance', undefined, appliance({ ask }))).toContain(`to the profile '${own}'.`);
    const { profiles } = readProfiles();
    expect(profiles[name]).toMatchObject(elsewhere);
    expect(profiles[own]).toMatchObject({ secret: SECRET });
    // Nor is its key sent to the VM.
    expect(ask.mock.calls.map(([, id]) => id)).toEqual([first.id]);
  });

  it('changes nothing when only another server has the name of the VM', async () => {
    writeProfiles({ version: 1, activeProfile: null, profiles: { 'microvm-dev': { ...elsewhere, managed: 'cli' } } });
    const before = saved();
    const text = await told('dev', undefined, deps());
    expect(text).toContain("has the address of another server: 'microvm-dev' (example.com). Nothing was changed.");
    expect(saved()).toBe(before);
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

  it('finds a key that only the credential store still has', async () => {
    store.platform = 'win32';
    store.entries.set('microvm-dev', JSON.stringify({ keyId: other.id, secret: OTHER_SECRET }));
    expect(await told('dev', undefined, deps())).toBe("The saved key for the VM 'dev' works. Nothing was changed.");
  });

  it('keeps a key that another program saved meanwhile to the second profile', async () => {
    const readKeys = () => {
      writeProfiles({ version: 1, activeProfile: null, profiles: { microvm: vmKey('sk_newer') } });
      return lines(first);
    };
    expect(await told('appliance', undefined, appliance({ readKeys }))).toContain('Another program has just saved');
    expect(Object.keys(readProfiles().profiles)).toEqual(['microvm']);
  });

  it('says so when the key cannot be saved', async () => {
    save('sk_dead');
    const before = saved();
    store.refuse = 'microvm-dev';
    expect(await told('dev', undefined, deps())).toBe(
      'failed: The key works, but it could not be saved: The disk is full. The VM still has it, so you can try again.'
    );
    expect(saved()).toBe(before);
  });

  it('never puts a key in the file that the credential store refused, and says what was changed', async () => {
    store.platform = 'darwin';
    writeProfiles({
      version: 1,
      activeProfile: 'local',
      profiles: { local: vmKey('', 'desktop'), microvm: vmKey('', 'desktop') },
    });
    const before = saved();
    store.refuse = 'microvm';
    expect(await told('appliance', undefined, appliance())).toBe(
      "failed: The key works, but not everything could be saved, only the key of 'local': " +
        "The credential store refused the key of 'microvm'. The VM still has it, so you can try again."
    );
    expect(saved()).toBe(before);
  });

  it('never shows a name that holds a key', async () => {
    const named = { ...first, name: `my ${OTHER_SECRET.slice(0, 4)}\u0000${OTHER_SECRET.slice(4)}` };
    const text = await told('dev', undefined, deps({ readKeys: () => lines(named, other) }));
    expect(text).toContain('apikey_1  (made 2026-01-02, never used)');
    expect(await told('dev', first.id, deps({ readKeys: () => lines(named, other) }))).toContain(
      'Saved the key (made 2026-01-02, never used)'
    );
  });

  it('accepts a key without a name, and fields that it does not know', async () => {
    const unnamed = { ...first, name: '', tenantId: 'default' };
    expect(await told('dev', undefined, deps({ readKeys: () => lines(unnamed) }))).toContain('Saved the key (made');
  });

  it('gives up after a while, not counting the time to choose', async () => {
    vi.useFakeTimers();
    try {
      const many = Array.from({ length: 50 }, (_, n) => ({ ...first, id: `apikey_${n}`, secret: `sk_${n}-dead` }));
      const ask = vi.fn<Deps['ask']>(async (_url, _id, _secret, timeout) => {
        vi.advanceTimersByTime(timeout);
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

  it('puts a name with a space in quotes', async () => {
    const status = () => ({ ...running, name: 'my dev', running: false });
    expect(await told('my dev', undefined, deps({ status }))).toContain('`appliance vm up --cluster --name "my dev"`');
  });

  it.each(['denied', 'helper-missing', 'conflict'])('never replaces a saved key that is %s', async (state) => {
    save('sk_dead');
    const before = saved();
    store.state = state;
    expect(await told('dev', undefined, deps())).toContain("Could not read the saved key for the VM 'dev'");
    expect(saved()).toBe(before);
  });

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
