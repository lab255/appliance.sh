import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CredentialStore from './credential-store.js';

// The real code for Windows, with a script in place of the credential helper.
const mocks = vi.hoisted(() => ({ home: '', windows: { platform: 'win32' as const, helperPath: '' } }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()), homedir: () => mocks.home }));
vi.mock('./credential-store.js', async (original) => {
  const store = await original<typeof CredentialStore>();
  return {
    ...store,
    migrateWindowsCredentialFiles: (paths: CredentialStore.CredentialMigrationPaths) =>
      store.migrateWindowsCredentialFiles(paths, mocks.windows),
    ...Object.fromEntries(
      (
        [
          'resolveProfileSecret',
          'savedCredentials',
          'persistProfileCredential',
          'keepProfileCredential',
          'deleteProfileCredential',
        ] as const
      ).map((name) => [name, (id: string, profile: never) => store[name](id, profile, mocks.windows)])
    ),
  };
});

mocks.home = fs.mkdtempSync(path.join(os.tmpdir(), 'damaged-login-'));
const entries = path.join(mocks.home, 'entries');
mocks.windows.helperPath = path.join(mocks.home, 'helper');
afterAll(() => fs.rmSync(mocks.home, { recursive: true, force: true }));

const entry = (name: string) => path.join(entries, name);
const good = '{"id":"k","secret":"good-secret"}';
const url = 'https://api.example.test';
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

beforeEach(() => {
  // cluster <operation> --profile <name>
  const script =
    'case "$2" in get) [ -f "$f" ] || exit 3; grep -q BAD "$f" && exit 5; cat "$f";; put) cat > "$f";; delete) rm -f "$f";; esac';
  fs.writeFileSync(mocks.windows.helperPath, `#!/bin/sh\nf="${entries}/$4"\n${script}\n`, { mode: 0o755 });
  fs.mkdirSync(entries, { recursive: true });
  fs.mkdirSync(path.join(mocks.home, '.appliance'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(entry('work'), good);
});

// The helper refuses it, or it is no key. The warning comes once for a name.
describe.skipIf(process.platform === 'win32').each([
  ['bad', 'BAD'],
  ['cut', '{"id":"k"}'],
])('a damaged entry (%s)', (bad, damaged) => {
  beforeEach(() => {
    const profile = { apiUrl: url, keyId: 'k', secret: '', managed: 'cli' };
    fs.writeFileSync(
      path.join(mocks.home, '.appliance', 'profiles.json'),
      JSON.stringify({ version: 1, activeProfile: 'work', profiles: { work: profile, [bad]: profile } })
    );
    fs.writeFileSync(entry(bad), damaged);
  });
  const load = async () => ({ ...(await import('./credentials.js')), ...(await import('./profile-store.js')) });

  it('stops only what needs it, and is named in one warning', async () => {
    const { loadCredentials, setActiveProfile, setActiveProfileOverride, listed } = await load().then((store) => ({
      ...store,
      listed: () => Object.keys(store.readProfiles().profiles),
    }));
    expect(loadCredentials()).toEqual({ apiUrl: url, keyId: 'k', secret: 'good-secret' });
    expect(listed()).toEqual(['work', bad]);
    expect(warn.mock.calls.filter(([text]) => text.includes(`'${bad}'`))).toHaveLength(1);
    setActiveProfileOverride(bad);
    expect(() => loadCredentials()).toThrow('malformed');
    setActiveProfileOverride(undefined);
    expect(setActiveProfile(bad)).toBe(true);
    expect(fs.readFileSync(entry(bad), 'utf8')).toBe(damaged);
  });

  it('has its only key in credentials.json, and that stays', async () => {
    const { LEGACY_CREDENTIALS_FILE, removeProfile, saveCredentials, setActiveProfile } = await load();
    const old = { apiUrl: url, keyId: 'k', secret: 'the-only-copy' };
    const change = (action: () => unknown) => {
      fs.writeFileSync(LEGACY_CREDENTIALS_FILE, JSON.stringify(old));
      action();
      expect(JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'))).toEqual(old);
    };
    change(() => setActiveProfile(bad));
    change(() => setActiveProfile('work'));
    change(() => saveCredentials({ apiUrl: url, keyId: 'other', secret: 'other' }, 'other'));
    change(() => removeProfile('other'));
    change(() => removeProfile(bad));
    // The entry of the profile that is left has the same key now.
    fs.writeFileSync(entry('work'), JSON.stringify({ id: 'k', secret: old.secret }));
    setActiveProfile('work');
    expect(JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'))).toEqual({ ...old, secret: '' });
    fs.unlinkSync(LEGACY_CREDENTIALS_FILE);
  });

  it('is replaced by a login for that name', async () => {
    const { loadCredentials, saveCredentials } = await load();
    saveCredentials({ apiUrl: url, keyId: 'new', secret: 'new-secret' }, bad);
    expect(loadCredentials()).toEqual({ apiUrl: url, keyId: 'new', secret: 'new-secret' });
  });

  it('goes with its profile', async () => {
    const { readProfiles, removeProfile } = await load();
    expect(removeProfile(bad)).toBe(true);
    expect(fs.existsSync(entry(bad))).toBe(false);
    expect(Object.keys(readProfiles().profiles)).toEqual(['work']);
  });

  it('is not replaced by the key in the file, and that key stays', async () => {
    const { PROFILES_FILE, readProfiles } = await load();
    const file = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
    file.profiles[bad].secret = 'in-the-file';
    fs.writeFileSync(PROFILES_FILE, JSON.stringify(file));
    expect(readProfiles().profiles[bad]!.secret).toBe('in-the-file');
    expect(fs.readFileSync(entry(bad), 'utf8')).toBe(damaged);
  });

  it('is not a key that the server refused', async () => {
    const { savedKeyWorks } = await import('./saved-key.js');
    const { readProfiles } = await load();
    await expect(savedKeyWorks(bad, readProfiles().profiles[bad]!)).rejects.toThrow('not replaced');
  });
});
