import type * as ChildProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from './profile-store.js';

// Whose logins `appliance doctor` checks and `--fix` replaces: only those to
// the VM's own server. The programs it calls and `fetch` are stand-ins.

const { home, engine } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  // profile-store.ts reads the home folder when it loads: never the real one.
  const home = mkdtempSync(join(tmpdir(), 'appliance-doctor-logins-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPLIANCE_VM = 'engine';
  return { home, engine: { answers: {} as Record<string, unknown>, secrets: 0, store: '' } };
});
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return {
    ...original,
    spawnSync: (program: string, args: string[], options: ChildProcess.SpawnSyncOptions) => {
      // What makes a file private on Windows is real.
      if (['whoami', 'icacls'].includes(program)) return original.spawnSync(program, args, options);
      const answer = program === 'engine' && (args[0] === '--version' ? {} : engine.answers[args[0]]);
      return answer ? { status: 0, stdout: JSON.stringify(answer) } : { status: 1, stdout: '', stderr: '' };
    },
  };
});
vi.mock('./credential-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./credential-store.js')>();
  return {
    ...original,
    probeProfileCredential: () => ({ state: engine.store }),
    savedCredentials: () => [],
    checkCredentialStoreTakesKeys: () => {},
    keepProfileCredential: () => () => {},
    persistProfileCredential: (_name: string, profile: Profile) => ({ profile, credentialWriteFailed: false }),
    migrateWindowsCredentialFiles: () => {},
    resolveProfileSecret: (_name: string, profile: Profile) => {
      engine.secrets++;
      return profile;
    },
  };
});
const { runRuntimeDoctor } = await import('./runtime-doctor.js');
const { PROFILES_FILE } = await import('./profile-store.js');

const VM_URL = 'http://api.appliance.localhost:18081';
const REMOTE = 'https://example.test';
let requests: string[];
/** Called when the VM's server is asked for a new key. */
let onCreateKey: () => void;

beforeEach(() => {
  fs.rmSync(path.join(home, '.appliance'), { recursive: true, force: true });
  for (const [vm, hostPort] of Object.entries({ appliance: 18081, dev: 18082 })) {
    fs.mkdirSync(path.join(home, '.appliance/vm', vm), { recursive: true });
    fs.writeFileSync(path.join(home, '.appliance/vm', vm, 'vm.json'), JSON.stringify({ name: vm, hostPort }));
    fs.writeFileSync(path.join(home, '.appliance/vm', vm, 'bootstrap-token'), 'the-token');
  }
  engine.answers = {
    list: [
      { name: 'appliance', running: true, hostPort: 18081 },
      { name: 'dev', running: true, hostPort: 18082 },
    ],
    doctor: { findings: [], exists: true, clockSkewSeconds: 0, bootstrapInitialized: true },
  };
  engine.secrets = 0;
  engine.store = 'not-applicable';
  requests = [];
  onCreateKey = () => {};
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    requests.push(String(url));
    if (String(url).endsWith('/create-key')) {
      onCreateKey();
      return json({ id: 'new', secret: 'new-secret' });
    }
    const signature = new Headers(init?.headers).get('signature-input');
    if (signature && !signature.includes('keyid="new"')) return json({ error: 'no' }, 401);
    return json(String(url).endsWith('/self') ? { id: 'new' } : { initialized: true });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

/** Save logins with these addresses, and a key that the VM does not know. */
function save(addresses: Record<string, string | undefined>): void {
  const profiles = Object.fromEntries(
    Object.entries(addresses).map(([name, apiUrl]) => [name, { apiUrl, keyId: `key-${name}`, secret: 's' }])
  );
  fs.writeFileSync(PROFILES_FILE, JSON.stringify({ version: 1, activeProfile: null, profiles }));
}
const saved = () => fs.readFileSync(PROFILES_FILE, 'utf8');
const profiles = () => (JSON.parse(saved()) as { profiles: Record<string, Profile> }).profiles;

async function doctor(options: { fix: boolean; vm?: string }) {
  const { findings, fixes } = await runRuntimeDoctor(options);
  const row = findings.find(({ id }) => id === 'runtime:api-key');
  return { text: `${row?.detail} ${row?.remediation}`, severity: row?.severity, fixes };
}

describe('a login to another server under the name of a VM', () => {
  it.each<[string, Record<string, string | undefined>, string, string]>([
    ['a remote server', { local: REMOTE }, 'appliance', `'local' has ${REMOTE}`],
    ['a remote server, for another VM', { 'microvm-dev': REMOTE }, 'dev', `'microvm-dev' has ${REMOTE}`],
    ['another host name', { local: 'http://other.localhost:18081' }, 'appliance', 'http://other.localhost:18081'],
    ['another address of this computer', { local: 'http://127.0.0.2:18081' }, 'appliance', 'http://127.0.0.2:18081'],
    ['another protocol', { local: 'https://api.appliance.localhost:18081' }, 'appliance', 'https://api.appliance'],
    ['another path', { local: `${VM_URL}/s3cret` }, 'appliance', `${VM_URL} with a path`],
    ['another VM', { local: 'http://api.appliance.localhost:18082' }, 'appliance', "18082, which is the VM 'dev'"],
    ['an address with a password', { local: 'https://me:pw@example.test' }, 'appliance', `'local' has ${REMOTE}`],
    ['no address', { local: undefined }, 'appliance', 'missing or damaged'],
    ['a damaged address', { local: 'example' }, 'appliance', 'missing or damaged'],
    [
      'a remote server, in the second profile',
      { local: VM_URL, microvm: REMOTE },
      'appliance',
      `'microvm' has ${REMOTE}`,
    ],
    ['a remote server, in the first profile', { local: REMOTE, microvm: VM_URL }, 'appliance', `'local' has ${REMOTE}`],
  ])('is left alone by --fix: %s', async (_what, addresses, vm, named) => {
    save(addresses);
    const before = saved();
    const { text, severity, fixes } = await doctor({ fix: true, vm });

    expect(requests).toEqual([]);
    expect(engine.secrets).toBe(0);
    expect(saved()).toBe(before);
    expect(fixes).toEqual([]);
    expect(severity).toBe('warn');
    expect(text).toContain('neither checked nor changed');
    expect(text).toContain(named);
    expect(text).toContain('appliance login --profile <name>');
    expect(text).not.toMatch(/pw|s3cret/);
  });

  it('is not asked about its key without --fix either', async () => {
    save({ local: REMOTE });
    expect((await doctor({ fix: false })).text).toContain('neither checked nor changed');
    expect(requests).toEqual([]);
  });

  it("does not keep doctor from checking the VM's own login, but from offering --fix", async () => {
    save({ local: VM_URL, microvm: REMOTE });
    const { text, severity } = await doctor({ fix: false });
    expect(severity).toBe('fail');
    expect(text).toContain('does not know this key');
    expect(text).toContain('appliance profile remove');
    expect(text).not.toContain('--fix');
    expect(requests.every((url) => url.startsWith(VM_URL))).toBe(true);
  });

  it('is left alone when it is saved while the key is made', async () => {
    save({ local: VM_URL });
    onCreateKey = () => save({ local: VM_URL, microvm: REMOTE });
    const { fixes } = await doctor({ fix: true });
    expect(fixes).toMatchObject([
      { status: 'failed', detail: expect.stringContaining("The login 'microvm' was changed meanwhile") },
    ]);
    expect(profiles().microvm.apiUrl).toBe(REMOTE);
    expect(profiles().local.keyId).toBe('key-local');
  });
});

describe("a login to the VM's own server", () => {
  it.each<[string, Record<string, string>]>([
    ['in one profile', { local: VM_URL }],
    ['in both profiles', { local: `${VM_URL}/`, microvm: VM_URL }],
    ['in the second profile only', { microvm: VM_URL }],
    ['at the port that the VM had before', { local: 'http://api.appliance.localhost:9999', microvm: VM_URL }],
  ])('gets a new key from --fix: %s', async (_what, addresses) => {
    save(addresses);
    const { severity } = await doctor({ fix: true });
    expect(severity).toBe('ok');
    expect(requests.every((url) => url.startsWith(`${VM_URL}/`))).toBe(true);
    for (const name of ['local', 'microvm']) {
      expect(profiles()[name]).toMatchObject({ apiUrl: VM_URL, keyId: 'new', secret: 'new-secret' });
    }
  });

  it('keeps its new key when the credential store has none', async () => {
    engine.store = 'missing';
    save({ local: VM_URL });
    await doctor({ fix: true });
    expect(profiles().local.keyId).toBe('new');
  });

  it('with an old port is not checked before --fix has put it right', async () => {
    save({ local: 'http://api.appliance.localhost:9999' });
    expect((await doctor({ fix: false })).text).toContain('appliance doctor --fix');
    expect(requests).toEqual([]);
  });
});

it('says so when there is no such VM', async () => {
  engine.answers.list = [];
  save({ local: REMOTE });
  const { text, severity } = await doctor({ fix: true });
  expect(severity).toBe('info');
  expect(text).toContain("the address of the VM 'appliance' is not known");
  expect(requests).toEqual([]);
});
