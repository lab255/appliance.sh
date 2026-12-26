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
  return { home, store: { state: '', refuse: false } };
});
// Nor the real credential store: keep the secrets in the file.
vi.mock('./credential-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./credential-store.js')>();
  const options = { platform: 'linux' as const };
  return {
    ...original,
    migrateWindowsCredentialFiles: ((paths) =>
      original.migrateWindowsCredentialFiles(paths, options)) satisfies typeof original.migrateWindowsCredentialFiles,
    resolveProfileSecret: ((name, profile) =>
      original.resolveProfileSecret(name, profile, options)) satisfies typeof original.resolveProfileSecret,
    probeProfileCredential: ((name, profile) =>
      store.state
        ? { state: store.state }
        : original.probeProfileCredential(name, profile, options)) as typeof original.probeProfileCredential,
    persistProfileCredential: ((name, profile) => {
      if (store.refuse) throw new Error('The store is locked');
      return original.persistProfileCredential(name, profile, options);
    }) satisfies typeof original.persistProfileCredential,
  };
});
const { PROFILES_FILE, readProfiles, writeProfiles } = await import('./profile-store.js');
const { parseKeys, readKeysScript, recoverKey, VM_KEYS_DIR } = await import('./vm-recover-key.js');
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
const lines = (...keys: object[]) => keys.map((key) => JSON.stringify(key)).join('\n');
const running = { name: 'dev', exists: true, running: true, backend: 'vz', clusterReady: true, hostPort: 18081 };

/** A VM with the key `first`, whose server accepts every key it has. */
function deps(change: Partial<Deps> = {}): Deps {
  return {
    status: () => running,
    readKeys: () => lines(first),
    probe: async (_url, _id, secret) =>
      secret === SECRET || secret === OTHER_SECRET
        ? { kind: 'ok', serverVersion: null }
        : { kind: 'http', status: 401 },
    choose: null,
    ...change,
  };
}

const elsewhere = { apiUrl: 'https://example.com', keyId: 'id', secret: 'other' };
const save = (secret: string, name = 'microvm-dev') =>
  writeProfiles({
    version: 1,
    activeProfile: 'elsewhere',
    profiles: { elsewhere, [name]: { apiUrl: 'http://old', keyId: 'apikey_0', secret, managed: 'cli' } },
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
  store.refuse = false;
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
    await recoverKey('appliance', undefined, deps());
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
      { probe: async () => ({ kind: 'network-error', message: `no route ${SECRET}` }) },
      "The server in the VM 'dev' does not answer.",
    ],
    ['a failed read', { readKeys: () => null }, "Could not read the keys in the VM 'dev'."],
    [
      'a damaged key',
      { readKeys: () => `${lines(first)}\n{"id":"${SECRET}` },
      "Could not read the keys in the VM 'dev'.",
    ],
    ['an incomplete key', { readKeys: () => lines({ ...first, name: 1 }) }, "Could not read the keys in the VM 'dev'."],
    ['a VM without a key', { readKeys: () => '\n' }, "The VM 'dev' has no key yet."],
    ['a refused key', { probe: async () => ({ kind: 'http', status: 401 }) }, "The VM 'dev' refuses every key"],
  ])('changes nothing with %s', async (_case, change, message) => {
    save('sk_dead');
    const before = saved();
    expect(await told('dev', undefined, deps(change))).toContain(`failed: ${message}`);
    expect(saved()).toBe(before);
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
    const text = await told('dev', undefined, deps({ readKeys: () => '' }));
    expect(text).toBe(`failed: The VM 'dev' has no key yet. ${advice}`);
  });

  it('names a new VM only after every key was refused, and what that deletes', async () => {
    const probe = vi.fn<Deps['probe']>(async () => ({ kind: 'http', status: 401 }));
    const text = await told('dev', first.id, deps({ readKeys: () => lines(first, other), probe }));
    expect(probe.mock.calls.map(([, id]) => id)).toEqual([first.id, other.id]);
    // Not doctor, which sends people here.
    expect(text).not.toContain('doctor');
    const restart = text.indexOf('`appliance vm stop --name dev`');
    const reset = text.indexOf('last resort is a new VM: `appliance vm reset --name dev`');
    expect(restart).toBeGreaterThan(0);
    expect(reset).toBeGreaterThan(restart);
    expect(text).toMatch(/This deletes all apps and data in the VM\.$/);
  });

  it('names the keys that work when only the chosen one is refused', async () => {
    const probe: Deps['probe'] = async (_url, id) =>
      id === other.id ? { kind: 'ok', serverVersion: null } : { kind: 'http', status: 401 };
    const text = await told('dev', first.id, deps({ readKeys: () => lines(first, other), probe }));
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

  it('says so when the key cannot be saved', async () => {
    save('sk_dead');
    const before = saved();
    store.refuse = true;
    expect(await told('dev', undefined, deps())).toBe(
      'failed: The key works, but it could not be saved: The store is locked. The VM still has it, so you can try again.'
    );
    expect(saved()).toBe(before);
  });

  it.each(['denied', 'helper-missing'])('never replaces a saved key that is %s', async (state) => {
    save('sk_dead');
    const before = saved();
    store.state = state;
    expect(await told('dev', undefined, deps())).toContain("Could not read the saved key for the VM 'dev'");
    expect(saved()).toBe(before);
  });

  it.each(['before', 'meanwhile'])('never writes over a profiles.json damaged %s', async (when) => {
    const damage = () => fs.writeFileSync(PROFILES_FILE, '{"profiles": {"elsewhere"');
    if (when === 'before') damage();
    const readKeys = vi.fn(() => {
      damage();
      return lines(first);
    });
    expect(await told('dev', undefined, deps({ readKeys }))).toContain(
      `Could not read ${PROFILES_FILE}, so nothing was changed.`
    );
    expect(saved()).toBe('{"profiles": {"elsewhere"');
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
