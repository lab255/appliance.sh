import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { verifySignedRequest } from '@appliance.sh/sdk';
import ts from 'typescript';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudInstallDependencies } from '@appliance.sh/install-aws';
import type * as CredentialStore from './credential-store.js';
import type * as FsAcl from './fs-acl.js';

// No server is asked for a key that could not be saved, and none is lost: it is
// in a file of its own from the moment that it is there until it is saved. The
// store is the real code, for Windows with a script as the credential helper.
const mocks = vi.hoisted(() => ({
  home: '',
  store: { platform: 'linux' as NodeJS.Platform, helperPath: '' },
  /** The file that cannot be written. */
  refused: '',
  answers: [] as string[],
  /** Called before and after each step that a program can be stopped at. */
  step: () => {},
  afterRead: (_file: unknown) => {},
  install: async (_deps: CloudInstallDependencies): Promise<unknown> => undefined,
}));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof fs>();
  const readFileSync = (...args: Parameters<typeof fs.readFileSync>) => {
    const content = real.readFileSync(...args);
    mocks.afterRead(args[0]);
    return content;
  };
  return { ...real, readFileSync };
});
vi.mock('@appliance.sh/install-aws', () => ({
  defaultSourceImage: () => '',
  createAwsCloudInstallDependencies: (deps: CloudInstallDependencies) => deps,
  runCloudInstall: (_options: unknown, deps: CloudInstallDependencies) => mocks.install(deps),
}));
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()), homedir: () => mocks.home }));
vi.mock('@inquirer/prompts', () => ({
  input: async () => mocks.answers.shift(),
  password: async () => mocks.answers.shift(),
}));
vi.mock('./fs-acl.js', async (original) => {
  const acl = await original<typeof FsAcl>();
  return {
    ...acl,
    writeSecretFile: (file: string, ...rest: [string, { replace?: boolean }?]) => {
      if (path.basename(file).replace(/test-.*/, 'test') === mocks.refused) throw new Error('the disk is full');
      mocks.step();
      acl.writeSecretFile(file, ...rest);
      mocks.step();
    },
  };
});
vi.mock('./credential-store.js', async (original) => {
  const store = await original<typeof CredentialStore>();
  return {
    ...store,
    migrateWindowsCredentialFiles: (paths: CredentialStore.CredentialMigrationPaths) =>
      store.migrateWindowsCredentialFiles(paths, mocks.store),
    checkCredentialStoreTakesKeys: () => store.checkCredentialStoreTakesKeys(mocks.store),
    ...Object.fromEntries(
      (['resolveProfileSecret', 'savedCredentials', 'persistProfileCredential', 'keepProfileCredential'] as const).map(
        (name) => [name, (id: string, profile: never) => store[name](id, profile, mocks.store)]
      )
    ),
  };
});

mocks.home = fs.mkdtempSync(path.join(os.tmpdir(), 'new-key-'));
mocks.store.helperPath = path.join(mocks.home, 'helper');
const folder = path.join(mocks.home, '.appliance');
const entries = path.join(mocks.home, 'entries');
afterAll(() => fs.rmSync(mocks.home, { recursive: true, force: true }));

// On Windows, each private file takes several calls of other programs.
vi.setConfig({ testTimeout: 60_000 });

const { logInWithBootstrapToken, logInWithKeyFile } = await import('./login.js');
const { readActiveLogin } = await import('./credentials.js');
const { rotateKey } = await import('./rotate-key.js');
const { LEGACY_CREDENTIALS_FILE, PROFILES_FILE } = await import('./profile-store.js');

const url = 'https://api.example.test';
const old = { apiUrl: url, keyId: 'old', secret: 'secret-of-old' };
const profile = { ...old, managed: 'cli' as const };
const saved = () => JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')).profiles;
const kept = () => fs.readdirSync(folder).filter((name) => name.startsWith('unsaved-key-'));

/** The server: the keys that it accepts, and what it was asked to do with them. */
let keys: Map<string, 'admin' | 'member'>;
let changes: string[];
/** Requests that fail, and what happens right after a key was made. */
let failing: string[];
let onNewKey: () => void;
let shown: string[];

const json = (body: unknown, status = 200) =>
  status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status });

beforeEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.rmSync(entries, { recursive: true, force: true });
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.mkdirSync(entries);
  fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, activeProfile: 'work', profiles: { work: profile } }));
  // cluster <operation> --profile <name>
  const script = 'case "$2" in get) [ -f "$f" ] || exit 3; cat "$f";; put) cat > "$f";; delete) rm -f "$f";; esac';
  fs.writeFileSync(mocks.store.helperPath, `#!/bin/sh\nf="${entries}/$4"\n${script}\n`, { mode: 0o755 });
  Object.assign(mocks, { refused: '', answers: ['the-token', 'cli'] });
  mocks.store.platform = 'linux';
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  shown = [];
  vi.spyOn(console, 'error').mockImplementation((text: string) => void shown.push(text));
  mocks.step = () => {};

  keys = new Map([['old', 'admin']]);
  changes = [];
  failing = [];
  onNewKey = () => {};
  let made = 0;
  const makeKey = (role: 'admin' | 'member') => {
    const id = `new-${(made += 1)}`;
    keys.set(id, role);
    onNewKey();
    return json({ id, name: 'cli', role, secret: `secret-of-${id}` }, 201);
  };
  const answer = async (address: string, init: RequestInit) => {
    const { pathname } = new URL(address);
    const request = `${init.method} ${pathname}`;
    if (failing.includes(request)) return json({ error: 'it broke' }, 500);
    if (pathname === '/bootstrap/create-key') {
      changes.push(request);
      return keys.size > 0 ? json({ error: 'Appliance is already initialized' }, 409) : makeKey('admin');
    }
    const signed = { method: init.method!, url: address, headers: init.headers as Record<string, string> };
    const body = init.body ? { body: init.body as string } : {};
    const result = await verifySignedRequest({ ...signed, ...body }, async (id) => ({ secret: `secret-of-${id}` }));
    const caller = result.verified ? result.keyId : '';
    const role = keys.get(caller);
    if (!role) return json({ error: 'Unauthenticated' }, 401);
    if (request === 'GET /api/v1/projects') return json([]);
    if (request === 'GET /api/v1/keys/self') return json({ id: caller, name: 'cli', role });
    if (request === 'GET /api/v1/keys') {
      return role === 'admin' ? json([...keys.keys()].map((id) => ({ id }))) : json({ error: 'no' }, 403);
    }
    changes.push(request);
    if (pathname === '/api/v1/keys/rotate') {
      keys.delete(caller);
      return makeKey(role);
    }
    if (role !== 'admin') return json({ error: 'This action needs an admin key' }, 403);
    if (init.method === 'POST') return makeKey(JSON.parse(init.body as string).role);
    return keys.delete(pathname.split('/').pop()!) ? json(null, 204) : json({ error: 'not found' }, 404);
  };
  vi.stubGlobal('fetch', async (address: string, init: RequestInit) => {
    mocks.step();
    const response = await answer(address, init);
    mocks.step();
    return response;
  });
});

const rotate = async () => rotateKey(readActiveLogin()!);
const logIn = () => {
  keys.clear();
  return logInWithBootstrapToken(url, 'work');
};

/** The error, after a check that it does not have a key. */
async function failure(action: () => Promise<unknown>): Promise<string> {
  const error = await action().then(
    () => new Error('it did not fail'),
    (cause: Error) => cause
  );
  expect(error.message).not.toContain('secret-of-');
  return error.message;
}

describe.each([
  ['a rotation', rotate],
  ['a login with a bootstrap token', logIn],
])('%s', (_, action) => {
  it.each<[string, () => void]>([
    ['the profiles are damaged', () => fs.writeFileSync(PROFILES_FILE, '{"profiles":')],
    [
      'another program has the profiles',
      () => {
        fs.writeFileSync(`${PROFILES_FILE}.lock`, '');
        // Without the wait for it.
        const now = Date.now();
        let calls = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => now + (calls += 1) * 60_000);
      },
    ],
    ['nothing can be written', () => (mocks.refused = 'profiles.json.test')],
    [
      'the Credential Manager takes no key',
      () => {
        mocks.store.platform = 'win32';
        fs.writeFileSync(path.join(entries, 'work'), JSON.stringify({ id: 'old', secret: old.secret }));
        const helper = fs.readFileSync(mocks.store.helperPath, 'utf8');
        fs.writeFileSync(mocks.store.helperPath, helper.replace('put) cat > "$f"', 'put) cat > "$f"; exit 4'));
      },
    ],
    [
      'the Credential Manager does not give a new entry back',
      () => {
        mocks.store.platform = 'win32';
        fs.writeFileSync(path.join(entries, 'work'), JSON.stringify({ id: 'old', secret: old.secret }));
        const helper = fs.readFileSync(mocks.store.helperPath, 'utf8');
        fs.writeFileSync(
          mocks.store.helperPath,
          helper.replace('get) ', 'get) case "$f" in *appliance-test-*) [ -f "$f" ] && exit 4;; esac; ')
        );
      },
    ],
  ])('asks for no key while %s', async (_reason, prepare) => {
    prepare();
    expect(await failure(action)).not.toContain('it did not fail');
    expect(changes).toEqual([]);
    expect(kept()).toEqual([]);
    expect(fs.readdirSync(entries).filter((name) => name !== 'work')).toEqual([]);
  });

  it('saves the key', async () => {
    await action();
    expect(saved().work).toMatchObject({ apiUrl: url, keyId: 'new-1', secret: 'secret-of-new-1' });
    expect([...keys.keys()]).toEqual(['new-1']);
    expect(kept()).toEqual([]);
  });
});

const newKey = { apiUrl: url, keyId: 'new-1', secret: 'secret-of-new-1' };
const keyFile = (name = 'unsaved-key-1.json') => path.join(folder, name);
const format = { type: 'appliance-unsaved-key', version: 1 };
const inFile = (file = keyFile()) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe.each<[string, () => Promise<unknown>, 'admin' | 'member']>([
  ['a login with a bootstrap token', logIn, 'admin'],
  ['a rotation by an admin', rotate, 'admin'],
  ['a rotation by a member', rotate, 'member'],
])('the key of %s', (_, action, role) => {
  beforeEach(() => void keys.set('old', role));

  it('is in a private file before anything else is done with it', async () => {
    let mode = 0;
    onNewKey = () => {
      mocks.step = () => {
        if (!fs.existsSync(keyFile())) return;
        mode = fs.statSync(keyFile()).mode & 0o777;
        expect(inFile()).toEqual({ ...format, ...newKey });
        expect(saved().work).toEqual(profile);
        mocks.step = () => {};
      };
    };
    await action();
    if (process.platform !== 'win32') expect(mode).toBe(0o600);
    expect(shown.join()).toContain(keyFile());
    expect(shown.join()).not.toContain('secret-of-');
    expect(kept()).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ['cannot be saved', () => (mocks.refused = 'profiles.json'), 'the disk is full'],
    ['is not accepted', () => failing.push('GET /api/v1/keys/self'), 'HTTP 500'],
  ])('stays in the file when it %s, and is saved from there', async (_what, prepare, reason) => {
    fs.writeFileSync(keyFile(), 'another one');
    onNewKey = prepare;
    const file = keyFile('unsaved-key-2.json');
    const message = await failure(action);
    expect(message).toContain(reason);
    expect(message).not.toContain('it broke');
    expect(message).toContain(`appliance login --profile work --key-file ${file}`);
    expect(message).toContain(url);
    expect(inFile(file)).toEqual({ ...format, ...newKey });
    expect(saved().work).toEqual(profile);
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe('another one');

    Object.assign(mocks, { refused: '' });
    failing = [];
    await logInWithKeyFile(file, 'work');
    expect(saved().work).toMatchObject(newKey);
    expect(kept()).toEqual(['unsaved-key-1.json']);
  });

  it.each([
    ['login', 'work', profile],
    ['address', 'work-2', { ...newKey, apiUrl: 'https://other.example.test', managed: 'cli' }],
    ['secret', 'work-2', { ...newKey, secret: 'secret-of-old', managed: 'cli' }],
  ])('stays in the file when the profile has another %s after the save', async (_what, name, other) => {
    onNewKey = () => {
      mocks.step = () => {
        if (saved().work.keyId !== 'new-1') return;
        fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, profiles: { work: other } }));
      };
    };
    expect(await failure(action)).toContain(`--profile ${name} --key-file ${keyFile()}`);
    expect(inFile()).toEqual({ ...format, ...newKey });
    // The old key of an admin still works then.
    if (action === rotate) expect(keys.has('old')).toBe(role === 'admin');
  });

  it('does not take the place of a login that was saved meanwhile', async () => {
    const theirs = { apiUrl: 'https://other.example.test', keyId: 'theirs', secret: 'secret-of-theirs' };
    onNewKey = () => fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, profiles: { work: theirs } }));
    const message = await failure(action);
    expect(message).toContain('changed meanwhile');
    // Also the message that is there from the start.
    expect(shown[0]).toContain(`--profile work-2 --key-file ${keyFile()}`);
    expect(saved()).toEqual({ work: theirs });
    // The command does not replace that login either.
    expect(message).toContain(`--profile work-2 --key-file ${keyFile()}`);
    await logInWithKeyFile(keyFile(), 'work-2');
    expect(saved()).toMatchObject({ work: theirs, 'work-2': newKey });
  });

  // What is on the disk at each step is what a crash or Ctrl+C there leaves.
  it('is not lost when the program is stopped, whatever it is doing', async () => {
    const copies: { home: string; keys: Map<string, 'admin' | 'member'> }[] = [];
    onNewKey = () => {
      mocks.step = () => {
        const home = path.join(mocks.home, `stopped-${copies.length}`);
        fs.cpSync(folder, home, { recursive: true });
        copies.push({ home, keys: new Map(keys) });
      };
    };
    await action();
    mocks.step = () => {};
    onNewKey = () => {};
    // The first two are before the file is there: the end of the request, and the start of the write.
    expect(copies.length).toBeGreaterThan(6);
    for (const [step, copy] of copies.slice(2).entries()) {
      fs.rmSync(folder, { recursive: true });
      fs.cpSync(copy.home, folder, { recursive: true });
      // A lock that a crash leaves is another matter.
      fs.rmSync(`${PROFILES_FILE}.lock`, { force: true });
      keys = copy.keys;
      if (saved().work.keyId !== 'new-1') expect(kept(), `step ${step}`).toEqual(['unsaved-key-1.json']);
      if (kept().length > 0) {
        expect(inFile(), `step ${step}`).toEqual({ ...format, ...newKey });
        await logInWithKeyFile(keyFile(), 'work');
      }
      expect(saved().work, `step ${step}`).toMatchObject(newKey);
      expect(kept()).toEqual([]);
    }
    for (const { home } of copies) fs.rmSync(home, { recursive: true });
  });
});

it('saves one of two logins at the same time, and keeps the key of the other', async () => {
  const second = { apiUrl: 'https://second.example.test', keyId: 'new-2', secret: 'secret-of-new-2' };
  keys.clear();
  onNewKey = () => {
    onNewKey = () => {};
    keys.clear();
    mocks.answers.push('the-token', 'cli');
    inner = logInWithBootstrapToken(second.apiUrl, 'work');
  };
  let inner: Promise<void> | undefined;
  const results = await Promise.allSettled([logInWithBootstrapToken(url, 'work').finally(() => inner)]);
  results.push(...(await Promise.allSettled([inner])));
  expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(kept()).toHaveLength(1);
  const ids = [saved().work.keyId, inFile(path.join(folder, kept()[0]!)).keyId].sort();
  expect(ids).toEqual(['new-1', 'new-2']);
});

it('keeps a key in another folder when its own takes no file', async () => {
  onNewKey = () => {
    fs.rmSync(folder, { recursive: true });
    fs.writeFileSync(folder, '');
  };
  const file = path.join(mocks.home, 'unsaved-key-1.json');
  expect(await failure(logIn)).toContain(file);
  expect(inFile(file)).toEqual({ ...format, ...newKey });
  fs.rmSync(file);
});

describe('credentials.json that cannot be read', () => {
  beforeEach(() => fs.mkdirSync(LEGACY_CREDENTIALS_FILE));

  it('is no problem for a login that is not the active one', async () => {
    const other = { ...old, apiUrl: 'https://other.example.test' };
    const file = { version: 1, activeProfile: 'other', profiles: { other, work: profile } };
    fs.writeFileSync(PROFILES_FILE, JSON.stringify(file));
    vi.stubEnv('APPLIANCE_PROFILE', 'work');
    await rotate().finally(() => vi.unstubAllEnvs());
    expect(saved()).toMatchObject({ other, work: newKey });
  });

  it.each([
    ['login', logIn],
    ['rotation', rotate],
    [
      'login from a key file',
      () => {
        keys.set('new-1', 'admin');
        fs.writeFileSync(keyFile(), JSON.stringify({ ...format, ...newKey }));
        return logInWithKeyFile(keyFile(), 'work');
      },
    ],
  ])('does not stop a %s, and a warning says that it was not changed', async (_, action) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await action();
    expect(saved().work).toMatchObject(newKey);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(LEGACY_CREDENTIALS_FILE));
    expect(fs.statSync(LEGACY_CREDENTIALS_FILE).isDirectory()).toBe(true);
  });
});

describe('a rotation', () => {
  it('revokes the key of an admin when the new one is saved', async () => {
    onNewKey = () => expect(keys.has('old')).toBe(true);
    expect(await rotate()).toEqual({ keyId: 'new-1', credentialWriteFailed: false, isAdmin: true });
    expect(changes).toEqual(['POST /api/v1/keys', 'DELETE /api/v1/keys/old']);
    expect(keys.get('new-1')).toBe('admin');
  });

  it('leaves the key of an admin valid when the new one cannot be saved', async () => {
    onNewKey = () => (mocks.refused = 'profiles.json');
    expect(await failure(rotate)).toContain('The previous key old was not revoked.');
    expect(keys.has('old')).toBe(true);
  });

  it('is done by the server for a member', async () => {
    keys.set('old', 'member');
    expect((await rotate()).oldKeyProblem).toContain('Ask an admin');
    expect(changes).toEqual(['POST /api/v1/keys/rotate']);
    expect(keys.get('new-1')).toBe('member');
  });

  it.each<[string, () => void, string | undefined]>([
    ['the old key is not found', () => keys.delete('old'), undefined],
    ['the old key cannot be removed', () => failing.push('DELETE /api/v1/keys/old'), 'HTTP 500'],
    ['the list cannot be read', () => failing.push('GET /api/v1/keys'), 'HTTP 500'],
  ])('says that the old key is revoked only when the list has it no more: %s', async (_, prepare, reason) => {
    onNewKey = () => {
      mocks.step = () => {
        if (saved().work.keyId === 'new-1') prepare();
      };
    };
    const { oldKeyProblem } = await rotate();
    if (reason) expect(oldKeyProblem).toMatch(new RegExp(`^The previous key old may still work: .*${reason}`));
    else expect(oldKeyProblem).toBeUndefined();
    expect(saved().work.keyId).toBe('new-1');
  });

  it('does not say that a key is revoked which the server does not find, but has in its list', async () => {
    onNewKey = () => failing.push('DELETE /api/v1/keys/old');
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (address: string, init: RequestInit) =>
      init.method === 'DELETE' ? json({ error: 'not found' }, 404) : fetch(address, init)
    );
    expect((await rotate()).oldKeyProblem).toContain('may still work');
  });

  it.each([
    [[]],
    [[{}]],
    [[{ id: 'other' }]],
    [[{ id: 'new-1' }, {}]],
    [[{ id: 'new-1' }, { id: 'not an id' }]],
    [[{ id: 'new-1' }, { id: 'sk_other' }]],
    [{ status: 'healthy' }],
  ])('does not say that a key is revoked because of a list that is not whole: %j', async (list) => {
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (address: string, init: RequestInit) =>
      init.method === 'GET' && address.endsWith('/api/v1/keys') ? json(list) : fetch(address, init)
    );
    expect((await rotate()).oldKeyProblem).toContain('may still work');
  });

  it('keeps the address of the profile when the server was asked at another one', async () => {
    vi.stubEnv('APPLIANCE_API_URL', 'https://tunnel.example.test');
    await rotate().finally(() => vi.unstubAllEnvs());
    expect(saved().work).toMatchObject(newKey);
    expect(kept()).toEqual([]);
  });

  // Windows cannot start the script that stands for the credential helper.
  const itWithHelper = it.skipIf(process.platform === 'win32');
  itWithHelper('puts the entry in the Credential Manager back when the profiles cannot be written', async () => {
    mocks.store.platform = 'win32';
    const entry = path.join(entries, 'work');
    fs.writeFileSync(entry, JSON.stringify({ id: 'old', secret: old.secret }));
    onNewKey = () => (mocks.refused = 'profiles.json');
    expect(await failure(rotate)).toContain('unsaved-key-1.json');
    expect(JSON.parse(fs.readFileSync(entry, 'utf8'))).toEqual({ id: 'old', secret: old.secret });
    expect(fs.readdirSync(entries)).toEqual(['work']);
  });
});

describe('a key file', () => {
  const write = (value: unknown, file = keyFile()) =>
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  const read = () => logInWithKeyFile(keyFile(), 'work');
  const whole = { ...format, ...newKey };
  beforeEach(() => void keys.set('new-1', 'admin'));

  it.each<[string, unknown]>([
    ['nothing in it', ''],
    ['a part of a key', '{"secret":"secret-of-new-1"'],
    ['null in it', null],
    ['no type', newKey],
    ['the login of an old version', { ...newKey, able: { refreshToken: 'secret-of-able' } }],
    ['the sign-in to the account too', { ...whole, able: { refreshToken: 'secret-of-able' } }],
    ['another version', { ...whole, version: 2 }],
    ['no id', { ...whole, keyId: undefined }],
    ['its secret as the id', { ...whole, keyId: newKey.secret }],
    ['another secret as the id', { ...whole, keyId: 'sk_another' }],
    ['its secret in the id', { ...whole, keyId: `id-${newKey.secret}` }],
    ['an id that is not one', { ...whole, keyId: 'new-1\n--profile' }],
  ])('is not taken and not deleted when it has %s', async (_, value) => {
    write(value);
    expect(await failure(read)).toContain('not a file that Appliance keeps a new key in');
    expect(fs.existsSync(keyFile())).toBe(true);
    expect(saved()).toEqual({ work: profile });
  });

  it.each(['credentials.json', 'profiles.json'])('is never %s', async (name) => {
    write({ ...newKey, able: { refreshToken: 'secret-of-able' } }, LEGACY_CREDENTIALS_FILE);
    const before = fs.readFileSync(path.join(folder, name), 'utf8');
    await failure(() => logInWithKeyFile(path.join(folder, name), 'work'));
    expect(fs.readFileSync(path.join(folder, name), 'utf8')).toBe(before);
  });

  it('is not taken through a link', async () => {
    const file = path.join(folder, 'mine');
    write(whole, file);
    fs.symlinkSync(file, keyFile());
    expect(await failure(read)).toContain('link');
    expect(fs.existsSync(file) && fs.existsSync(keyFile())).toBe(true);
    expect(saved()).toEqual({ work: profile });
  });

  it('is the one that the system finds, also behind a link and `..`', async () => {
    const [a, b] = [path.join(entries, 'a'), path.join(entries, 'b')];
    fs.mkdirSync(a);
    fs.mkdirSync(path.join(b, 'inside'), { recursive: true });
    fs.symlinkSync(path.join(b, 'inside'), path.join(a, 'link'), 'junction');
    const theirs = { ...whole, keyId: 'theirs', secret: 'secret-of-theirs' };
    keys.set('theirs', 'admin');
    write(theirs, path.join(a, 'key.json'));
    write(whole, path.join(b, 'key.json'));
    // Windows takes `..` out itself, before it follows a link.
    const [read, other] = process.platform === 'win32' ? [a, b] : [b, a];
    await logInWithKeyFile(`${a}/link/../key.json`, 'work');
    expect(saved().work.keyId).toBe(process.platform === 'win32' ? 'theirs' : 'new-1');
    expect(fs.existsSync(path.join(read, 'key.json'))).toBe(false);
    expect(fs.existsSync(path.join(other, 'key.json'))).toBe(true);
  });

  const copy = 'Another copy of this key file exists. Find it and delete it.';

  it.each<[string, string[]]>([
    ['a backup', ['unsaved-key.backup.new']],
    ['one in a linked folder', ['unsaved-key-1.json.linked/new']],
    ['two more', ['unsaved-key.1-2-3.new', 'mine']],
  ])('loses only the name that was given, and %s stays', async (_, others) => {
    const elsewhere = path.join(entries, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(folder, 'unsaved-key-1.json.linked'), 'junction');
    write(whole);
    for (const other of others) fs.linkSync(keyFile(), path.join(folder, other));
    await read();
    expect(saved().work).toMatchObject(newKey);
    expect(fs.existsSync(keyFile())).toBe(false);
    for (const other of others) expect(inFile(path.join(folder, other))).toEqual(whole);
    expect(shown.join()).toContain(copy);
  });

  // The real function, in a program that ends right after the file has its name.
  it('is taken after a real stop while it was published, and what is left is named', async () => {
    const program = path.join(entries, 'fs-acl.mjs');
    const source = fs.readFileSync(new URL('./fs-acl.ts', import.meta.url), 'utf8');
    const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
    fs.writeFileSync(
      program,
      `import nodeFs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { linkSync } = nodeFs;
      nodeFs.linkSync = (...names) => { linkSync(...names); process.kill(process.pid, 'SIGKILL'); };
      syncBuiltinESMExports();
      ${ts.transpileModule(source, { compilerOptions }).outputText}
      writeSecretFile(process.argv[2], process.argv[3], { replace: false });`
    );
    const { status } = spawnSync(process.execPath, [program, keyFile(), JSON.stringify(whole)]);
    expect(status).not.toBe(0);
    const folders = fs.readdirSync(folder).filter((name) => name.startsWith('unsaved-key-1.json.'));
    expect(folders).toHaveLength(1);
    const left = path.join(folder, folders[0]!, 'new');
    await read();
    expect(saved().work).toMatchObject(newKey);
    expect(fs.existsSync(keyFile())).toBe(false);
    expect(inFile(left)).toEqual(whole);
    expect(shown.join()).toContain(`${copy} It is ${left}.`);
  });

  it('is named when the engine or the desktop left its first name', async () => {
    write(whole);
    const left = path.join(folder, 'unsaved-key.123-4-0.new');
    fs.linkSync(keyFile(), left);
    await read();
    expect(fs.existsSync(left)).toBe(true);
    expect(shown.join()).toContain(left);
  });

  it.each<[string, unknown]>([
    ['another file with the same content', whole],
    ['the same file with another content', 'something else'],
  ])('is not deleted when it is %s after the check', async (_, content) => {
    write(whole);
    mocks.step = () => {
      mocks.step = () => {};
      if (content === whole) {
        write(whole, `${keyFile()}-2`);
        fs.renameSync(`${keyFile()}-2`, keyFile());
      } else write(content);
    };
    await read();
    expect(saved().work).toMatchObject(newKey);
    expect(fs.existsSync(keyFile())).toBe(true);
    expect(shown.join()).toContain(`${keyFile()} was not deleted`);
  });
});

describe('the check of a new key', () => {
  /** What the server answers instead, by address. */
  const answers = (others: Record<string, (init: RequestInit) => Response>) => {
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', async (address: string, init: RequestInit) => {
      const other = others[new URL(address).pathname];
      return other ? other(init) : fetch(address, init);
    });
  };
  const self = '/api/v1/keys/self';
  const projects = '/api/v1/projects';
  const notFound = () => json({ error: 'Not found' }, 404);

  it.each<[string, Record<string, (init: RequestInit) => Response>]>([
    ['no content', { [self]: () => json(null, 204) }],
    ['the answer of a health check', { [self]: () => json({ status: 'healthy' }) }],
    ['another key', { [self]: () => json({ id: 'old', role: 'admin' }) }],
    ['no JSON, but a secret', { [self]: () => new Response('secret-of-new-1') }],
    ['no list of projects', { [self]: notFound, [projects]: () => json({ status: 'healthy' }) }],
    ['no content for the projects', { [self]: notFound, [projects]: () => json(null, 204) }],
    ['a list that is not of projects', { [self]: notFound, [projects]: () => json([{}]) }],
    ['a list for everyone', { [self]: notFound, [projects]: () => json([]) }],
    [
      'a list for every signature',
      {
        [self]: notFound,
        [projects]: ({ headers }) => (new Headers(headers).has('signature') ? json([]) : json({ error: 'no' }, 401)),
      },
    ],
  ])('fails when the server gives %s', async (_, others) => {
    onNewKey = () => answers(others);
    expect(await failure(logIn)).toContain('Credential verification failed');
    expect(saved()).toEqual({ work: profile });
    expect(inFile()).toMatchObject(newKey);
  });

  it('asks an older server for something that needs a key', async () => {
    onNewKey = () => answers({ [self]: notFound });
    await logIn();
    expect(saved().work).toMatchObject(newKey);
  });

  it('shows no address with a password', async () => {
    keys.set('new-1', 'admin');
    const apiUrl = 'https://me:secret-of-mine@api.example.test';
    fs.writeFileSync(keyFile(), JSON.stringify({ ...format, ...newKey, apiUrl }));
    vi.stubGlobal('fetch', async (address: string) => {
      throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${address}`);
    });
    expect(await failure(() => logInWithKeyFile(keyFile(), 'work'))).toContain('no usable answer');
  });

  it('takes no id from the server that has the secret', async () => {
    answers({ '/bootstrap/create-key': () => json({ id: 'secret-of-new-1', secret: 'secret-of-new-1' }) });
    expect(await failure(logIn)).toContain('has no key');
    expect(shown).toEqual([]);
    expect(console.log).not.toHaveBeenCalled();
  });
});

/** Run a command in this process, until `end` is true. */
async function run(command: 'appliance-keys' | 'appliance-cloud-install', args: string[], end: () => boolean) {
  vi.resetModules();
  const { argv } = process;
  process.argv = ['node', command, ...args];
  try {
    await import(`../${command}.ts`);
    await vi.waitFor(() => expect(end()).toBe(true), { timeout: 20_000 });
  } finally {
    process.argv = argv;
  }
}

// Another program makes another profile the active one after each read of the file.
it('rotates one login, also when the active profile changes meanwhile', async () => {
  const two = { ...profile, apiUrl: 'https://two.example.test', keyId: 'two', secret: 'secret-of-two' };
  const log = vi.mocked(console.log);
  let reads = 1;
  for (let number = 1; number <= reads; number += 1) {
    keys = new Map([
      ['old', 'member'],
      ['two', 'member'],
    ]);
    const profiles = { work: profile, two };
    fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, activeProfile: 'work', profiles }));
    log.mockClear();
    reads = 0;
    mocks.afterRead = (file) => {
      if (file !== PROFILES_FILE || (reads += 1) < number || fs.existsSync(`${PROFILES_FILE}.lock`)) return;
      mocks.afterRead = () => {};
      const now = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
      fs.writeFileSync(PROFILES_FILE, JSON.stringify({ ...now, activeProfile: 'two' }));
    };
    await run('appliance-keys', ['rotate'], () => log.mock.calls.join().includes('Rotated'));
    mocks.afterRead = () => {};
    // The server still knows the key of each profile, and each has its own address.
    for (const { keyId } of Object.values<typeof profile>(saved()))
      expect([...keys.keys()], `read ${number}`).toContain(keyId);
    expect(saved()).toMatchObject({ work: { apiUrl: url }, two });
  }
  expect(reads).toBeGreaterThan(3);
});

it('does not replace a login that was saved while the cloud was installed', async () => {
  const theirs = { apiUrl: 'https://other.example.test', keyId: 'theirs', secret: 'secret-of-theirs' };
  const make = vi.fn();
  let result = '';
  mocks.install = async ({ saveNewKey }) => {
    fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, profiles: { work: theirs } }));
    result = await failure(() => saveNewKey({ apiUrl: url }, make, () => {}));
    return newKey;
  };
  await run('appliance-cloud-install', ['--profile-name', 'work'], () => result !== '');
  expect(result).toContain('has just been changed');
  expect(make).not.toHaveBeenCalled();
  expect(saved()).toEqual({ work: theirs });
});

it('replaces the copy of the login in credentials.json', async () => {
  fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify({ ...old, able: { is: 'kept' } }));
  await rotate();
  expect(JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'))).toEqual({ ...newKey, able: { is: 'kept' } });
});

it.each(['null', '{"profiles":{"work":null}}', '{"profiles":null}', '{"profiles":{"work":{"secret":"hidden'])(
  'names profiles.json that is damaged on Windows too: %s',
  async (content) => {
    mocks.store.platform = 'win32';
    fs.writeFileSync(PROFILES_FILE, content);
    fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(old));
    const message = await failure(logIn);
    expect(message).toContain(PROFILES_FILE);
    expect(message).not.toContain('hidden');
    expect(fs.readFileSync(PROFILES_FILE, 'utf8')).toBe(content);
    expect(changes).toEqual([]);
  }
);
