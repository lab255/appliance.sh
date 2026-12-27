import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The calls around `appliance vm recover-key` as they are made: a script
// stands in for the engine, and `fetch` for the server in the VM.

// profile-store.ts reads the home folder when it loads: never the real one.
const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-recover-calls-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPLIANCE_VM = join(home, 'engine');
  return home;
});
vi.mock('./api-server-artifact.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api-server-artifact.js')>()),
  ensureApiServerArtifacts: async () => {},
}));
const { recoverKey } = await import('./vm-recover-key.js');
const { askAboutKey } = await import('./vm-login-keys.js');
const { resolveVmBinary, runUp } = await import('./microvm-up.js');
const { runRuntimeDoctor } = await import('./runtime-doctor.js');
const { LEGACY_CREDENTIALS_FILE, PROFILES_FILE, writeProfiles, readProfiles } = await import('./profile-store.js');

const URL_18081 = 'http://api.appliance.localhost:18081';
const SECRET = 'sk_the-secret';
const key = { id: 'apikey_1', name: '__APPLIANCE_VM_RC__0', secret: SECRET, createdAt: '2026-01-02T03:04:05.000Z' };
const vmFolder = path.join(home, '.appliance', 'vm', 'dev');
const answer = (name: string, value: unknown, exit = 0) =>
  fs.writeFileSync(path.join(home, name), typeof value === 'string' ? value : JSON.stringify(value)) ??
  fs.writeFileSync(path.join(home, `${name}.exit`), String(exit));
const calls = () => fs.readFileSync(path.join(home, 'calls'), 'utf8');

/** What the server says of a signed request; the key id is in its signature. */
let onSigned: (keyId: string) => Response;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (cause: string) => json({ error: 'no', cause }, 401);

beforeEach(() => {
  fs.rmSync(path.join(home, '.appliance'), { recursive: true, force: true });
  fs.mkdirSync(vmFolder, { recursive: true });
  fs.writeFileSync(path.join(vmFolder, 'vm.json'), JSON.stringify({ name: 'dev', hostPort: 18081 }));
  // Every answer is in a file with the name of the subcommand.
  const engine = `#!/bin/sh
echo "$@" >> "${home}/calls"
[ -f "${home}/on-$1" ] && . "${home}/on-$1"
[ -f "${home}/$1" ] && cat "${home}/$1" && exit "$(cat "${home}/$1.exit")"
exit 0
`;
  fs.writeFileSync(path.join(home, 'engine'), engine, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'calls'), '');
  const status = { exists: true, running: true, backend: 'vz', clusterReady: true, hostPort: 18081 };
  answer('status', { name: 'dev', ...status });
  answer('shell', `key:${Buffer.from(JSON.stringify(key)).toString('base64')}\nkeys:1\n`);
  answer('list', '');
  for (const file of ['up', 'on-up', 'on---version']) fs.rmSync(path.join(home, file), { force: true });
  answer('doctor', { findings: [], exists: true, clockSkewSeconds: 0, bootstrapInitialized: true });
  onSigned = (keyId) => (keyId === key.id ? json(key) : refusal('unknown_key'));
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const input = new Headers(init?.headers).get('signature-input');
    if (input) return onSigned(/keyid="([^"]+)"/.exec(input)?.[1] ?? '');
    return String(url).endsWith('/bootstrap/create-key') ? json({ error: 'exists' }, 409) : json({ initialized: true });
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

const save = (apiUrl: string, secret = 'sk_dead') =>
  writeProfiles({
    version: 1,
    activeProfile: null,
    profiles: { 'microvm-dev': { apiUrl, keyId: 'apikey_0', secret, managed: 'cli' } },
  });

// Windows cannot start a shell script as a program.
describe.skipIf(process.platform === 'win32')('with an engine', () => {
  it('reads the keys of the running VM within a time limit', async () => {
    await expect(recoverKey('dev')).resolves.toContain('to the profile');
    expect(readProfiles().profiles['microvm-dev']).toMatchObject({ apiUrl: URL_18081, secret: SECRET });
    expect(calls()).toMatch(/^status dev$/m);
    expect(calls()).toMatch(/^shell dev --root --within 2[45] -- /m);
  });

  it.each([
    ['another VM', { name: 'other', exists: true, running: true }, 0],
    ['a failure', { name: 'dev', exists: true, running: true }, 1],
  ])('does not go on when the status is that of %s', async (_what, status, exit) => {
    answer('status', status, exit);
    await expect(recoverKey('dev')).rejects.toThrow("Could not find out if the VM 'dev' is running");
    expect(calls()).not.toMatch(/^shell/m);
  });

  it('is named by `vm up` when the VM makes no more keys', async () => {
    fs.writeFileSync(path.join(vmFolder, 'bootstrap-token'), 'token');
    fs.writeFileSync(path.join(vmFolder, 'kubeconfig.yaml'), '');
    await expect(runUp('dev', undefined, 5, {}, { cluster: true })).rejects.toThrow('appliance vm recover-key dev');
  });

  it('spends one time limit on all places where the engine can be', () => {
    fs.writeFileSync(path.join(home, 'on---version'), 'exec sleep 30');
    const next = path.join(home, '.appliance', 'bin', 'appliance-vm');
    fs.mkdirSync(path.dirname(next));
    fs.writeFileSync(next, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // Little time for the one that hangs, and enough for the next to start.
    const limits = [300, 10_000];
    expect(resolveVmBinary(() => limits.shift() ?? 0)).toBe(next);
    let left = 300;
    const begin = Date.now();
    expect(resolveVmBinary(() => [left, (left = 0)][0])).toBeNull();
    expect(Date.now() - begin).toBeLessThan(5000);
  });

  const REMOTE = 'https://example.com';
  const up = () => runUp('dev', undefined, 5, {}, { cluster: true });

  it('`vm up` starts nothing when it would replace a login', async () => {
    save(REMOTE);
    const files = () =>
      [PROFILES_FILE, LEGACY_CREDENTIALS_FILE].map((file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8'));
    const before = files();
    await expect(up()).rejects.toThrow(/Nothing was started or changed\. /);
    await expect(up()).rejects.toThrow('appliance profile remove');
    expect(calls()).toBe('');
    expect(files()).toEqual(before);
  });

  it('`vm up` starts a VM without a server whatever its profile is', async () => {
    save(REMOTE);
    await runUp('dev', undefined, 5);
    expect(calls()).toMatch(/^up dev/m);
    expect(vi.mocked(console.log).mock.calls.join()).not.toContain('No key was made');
  });

  it('`vm up` without --cluster says when the VM gets no key because of another login', async () => {
    const said = () => vi.mocked(console.log).mock.calls.join('\n');
    fs.writeFileSync(path.join(vmFolder, 'vm.json'), JSON.stringify({ name: 'dev', hostPort: 18081, cluster: true }));
    save(URL_18081);
    await runUp('dev', undefined, 5);
    expect(said()).not.toContain('No key was made');
    save(`${REMOTE}/?token=hidden`);
    const before = fs.readFileSync(PROFILES_FILE, 'utf8');
    await runUp('dev', undefined, 5);
    expect(said()).toContain(`'microvm-dev' has ${REMOTE} with a path. No key was made for it.`);
    expect(said()).toContain('and run `appliance vm up --cluster --name dev`.');
    expect(said()).not.toContain('hidden');
    expect(fs.readFileSync(PROFILES_FILE, 'utf8')).toBe(before);
  });

  it('`vm up` checks this for a VM that is still to be made too, but not its port', async () => {
    fs.rmSync(path.join(vmFolder, 'vm.json'));
    save(REMOTE);
    await expect(up()).rejects.toThrow('Nothing was started or changed.');
    save('http://api.appliance.localhost:9999');
    answer('up', '', 1);
    await expect(up()).rejects.toThrow();
    expect(calls()).toMatch(/^up dev/m);
  });

  it('`vm up` keeps a login that is saved while the VM starts', async () => {
    save(URL_18081);
    const later = fs.readFileSync(PROFILES_FILE, 'utf8').replace(URL_18081, REMOTE);
    fs.writeFileSync(path.join(home, 'later'), later);
    fs.writeFileSync(path.join(home, 'on-up'), `cp "${home}/later" "${PROFILES_FILE}"`);
    fs.writeFileSync(path.join(vmFolder, 'kubeconfig.yaml'), '');
    const asked = vi.fn(() => json({}));
    onSigned = asked;
    await expect(up()).rejects.toThrow('The VM runs, but its key was neither checked nor saved.');
    expect(asked).not.toHaveBeenCalled();
    expect(fs.readFileSync(PROFILES_FILE, 'utf8')).toBe(later);
  });

  const remedies = async (fix = false) => {
    const report = await runRuntimeDoctor({ vm: 'dev', fix });
    return report.findings.map((finding) => finding.remediation ?? '').join('\n');
  };

  it.each([
    ['no profile', () => {}],
    ['a profile without a key', () => save(URL_18081, '')],
    ['a dead key', () => save(URL_18081)],
  ])('is named by doctor for %s', async (_what, prepare) => {
    prepare();
    expect(await remedies()).toContain('appliance vm recover-key dev');
    answer('doctor', { findings: [], exists: true, clockSkewSeconds: 0, bootstrapInitialized: false });
    expect(await remedies()).not.toContain('recover-key');
  });

  it('is named by `doctor --fix` when the VM makes no more keys', async () => {
    save(URL_18081);
    fs.writeFileSync(path.join(vmFolder, 'bootstrap-token'), 'token');
    expect(await remedies()).not.toContain('recover-key');
    expect(await remedies(true)).toContain('appliance vm recover-key dev');
  });

  it.each(['sk_dead', ''])('is not named by doctor for a login to another server (secret: "%s")', async (secret) => {
    save('https://example.com', secret);
    const text = await remedies();
    expect(text).toContain('appliance login');
    expect(text).not.toContain('recover-key');
  });
});

describe('askAboutKey', () => {
  const ask = () => askAboutKey(URL_18081, { keyId: key.id, secret: SECRET }, 1000);

  it('takes only an answer that names the key for its acceptance', async () => {
    expect(await ask()).toBe('accepted');
    for (const other of [{ error: 'starting' }, { ...key, id: 'apikey_2' }]) {
      onSigned = () => json(other);
      expect(await ask()).toBe('unclear');
    }
  });

  it.each(['unknown_key', 'signature_mismatch'])('takes %s for a refusal', async (cause) => {
    onSigned = () => refusal(cause);
    expect(await ask()).toBe('refused');
  });

  it.each<[string, () => Response]>([
    ['a wrong clock', () => refusal('clock_skew')],
    ['a refusal without a reason', () => new Response('Unauthorized', { status: 401 })],
    ['missing rights', () => json({ error: 'Forbidden' }, 403)],
    ['a fault', () => new Response('', { status: 503 })],
  ])('says nothing of the key after %s', async (_what, response) => {
    onSigned = response;
    expect(await ask()).toBe('unclear');
  });
});
