import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daclAccounts, isOwnerOnlyDacl, restrictWindowsAcl, writeSecretFile } from './fs-acl.js';

/** Lets a test see, or replace, the calls that the code under test makes. */
const calls = vi.hoisted(() => ({
  around: undefined as ((args: string[], run: () => unknown, options: { timeout?: number }) => unknown) | undefined,
  /** Folders with this start of their name cannot be removed. */
  keep: undefined as string | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const rmSync: typeof original.rmSync = (target, options) => {
    if (calls.keep && path.basename(String(target)).startsWith(calls.keep)) throw new Error('clean-up failed');
    original.rmSync(target, options);
  };
  return { ...original, rmSync };
});
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = (command: string, args: string[], options: { timeout?: number }) => {
    const run = () => original.spawnSync(command, args, options);
    return calls.around && command === 'icacls' ? calls.around(args, run, options) : run();
  };
  return { ...original, spawnSync };
});

const EVERYONE = '*S-1-1-0';
const GUESTS = '*S-1-5-32-546';
const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-fs-acl-'));
  directories.push(directory);
  return directory;
}

function secretFile(): string {
  const file = path.join(temporaryDirectory(), 'secret');
  fs.writeFileSync(file, 'secret');
  return file;
}

function icacls(...args: string[]): void {
  execFileSync('icacls', args, { windowsHide: true });
}

afterEach(async () => {
  calls.around = undefined;
  calls.keep = undefined;
  vi.restoreAllMocks();
  // Not rmSync: on Windows it does not retry when access is denied.
  for (const directory of directories.splice(0))
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
});

describe('owner-only DACL', () => {
  const user = 'S-1-5-21-1-2-3-1001';
  const file = `(A;;FA;;;${user})(A;;FA;;;SY)(A;;FA;;;BA)`;
  const folder = file.replaceAll('A;;FA', 'A;OICI;FA');

  it('accepts one full-access entry for each accepted account, in any order', () => {
    expect(isOwnerOnlyDacl(`D:P${file}`, user)).toBe(true);
    expect(isOwnerOnlyDacl(`D:PAI(A;;FA;;;BA)(A;;FA;;;${user})(A;;FA;;;SY)`, user)).toBe(true);
    expect(isOwnerOnlyDacl(`D:PAI${folder}`, user, true)).toBe(true);
    // The current user is the built-in Administrator, or SYSTEM.
    expect(isOwnerOnlyDacl('D:P(A;;FA;;;LA)(A;;FA;;;SY)(A;;FA;;;BA)', 'S-1-5-21-1-2-3-500')).toBe(true);
    expect(isOwnerOnlyDacl('D:P(A;;FA;;;SY)(A;;FA;;;BA)', 'S-1-5-18')).toBe(true);
  });

  it.each([
    ['entries that can be inherited', `D:AI${file}`],
    ['no entry', 'D:P'],
    ['no DACL', 'D:NO_ACCESS_CONTROL'],
    ['a missing account', `D:P(A;;FA;;;${user})(A;;FA;;;SY)`],
    ['another user in place of the current one', `D:P${file.replace('1001', '1002')}`],
    ['the built-in Administrator in place of the current user', `D:P${file.replace(user, 'LA')}`],
    ['another account', `D:P${file}(A;;FR;;;WD)`],
    ['an account twice', `D:P${file}(A;;FA;;;SY)`],
    ['less than full access', `D:P${file.replace('FA;;;SY', 'FR;;;SY')}`],
    ['a denial for an accepted account', `D:P(D;;FR;;;${user})${file}`],
    ['an inherited entry', `D:P${file.replace('A;;FA;;;BA', 'A;ID;FA;;;BA')}`],
    ['inheritance flags on a file', `D:P${folder}`],
    ['a conditional entry', `D:P${file}(XA;;FA;;;WD;(@USER.x==1))`],
  ])('refuses %s', (_, dacl) => {
    expect(isOwnerOnlyDacl(dacl, user)).toBe(false);
  });

  it.each([
    ['missing', file],
    ['for children only', folder.replace('OICI;FA;;;BA', 'OICIIO;FA;;;BA')],
    ['for files only', folder.replace('OICI;FA;;;SY', 'OI;FA;;;SY')],
  ])('refuses a folder with inheritance flags that are %s', (_, aces) => {
    expect(isOwnerOnlyDacl(`D:P${aces}`, user, true)).toBe(false);
  });

  it('names every account once', () => {
    expect(daclAccounts(`D:PAI(D;;FR;;;${user})${file}(XA;;FA;;;WD;(@USER.x==1))`)).toEqual([user, 'SY', 'BA', 'WD']);
  });
});

describe('writeSecretFile', () => {
  it('replaces the content and leaves nothing else behind', () => {
    const file = secretFile();
    fs.chmodSync(file, 0o644);
    writeSecretFile(file, Buffer.from('new'));
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['secret']);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  }, 30_000);

  it('only warns when the folder stays after the file is in place', () => {
    const file = secretFile();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.keep = 'secret.';
    writeSecretFile(file, 'new');
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    const left = fs.readdirSync(path.dirname(file)).filter((name) => name !== 'secret');
    expect(left).toHaveLength(1);
    expect(warn.mock.calls).toEqual([
      [`Warning: could not remove ${path.join(path.dirname(file), left[0]!)}: clean-up failed`],
    ]);
  }, 30_000);

  it('throws the first error when the clean-up fails as well', () => {
    // A file cannot replace a folder on any system.
    const folder = path.join(temporaryDirectory(), 'secret');
    fs.mkdirSync(path.join(folder, 'old'), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.keep = 'secret.';
    expect(() => writeSecretFile(folder, 'new')).toThrow(expect.objectContaining({ syscall: 'rename' }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(folder)).toEqual(['old']);
  }, 30_000);

  it('does not replace a file when told not to', () => {
    const file = secretFile();
    expect(() => writeSecretFile(file, 'new', { replace: false })).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(fs.readFileSync(file, 'utf8')).toBe('secret');
    fs.rmSync(file);
    writeSecretFile(file, 'new', { replace: false });
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['secret']);
  }, 30_000);
});

describe.skipIf(process.platform !== 'win32')('restrictWindowsAcl', () => {
  it('does not wait for ever for icacls', () => {
    const file = secretFile();
    calls.around = (_args, _run, options) => {
      expect(options.timeout).toBe(30_000);
      return { error: Object.assign(new Error('spawnSync icacls ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
    };
    expect(() => restrictWindowsAcl(file)).toThrow(`cannot restrict ${file}: icacls did not answer within 30 seconds`);
  });

  const user =
    process.platform === 'win32' ? /S-1-5-21-[\d-]+/.exec(String(execFileSync('whoami', ['/user'])))![0] : '';
  const accounts = [user, 'S-1-5-18', 'S-1-5-32-544'];

  /** Asks .NET, so that the test does not trust the code it tests. */
  function entries(target: string): string[] {
    const script = `$i = Get-Item -LiteralPath $env:ACL_TARGET -Force
$a = $i.GetAccessControl()
"owner $($a.GetOwner([Security.Principal.SecurityIdentifier]))"
"protected $($a.AreAccessRulesProtected)"
$a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
  "$($_.IdentityReference) $($_.AccessControlType) $($_.FileSystemRights) [$($_.InheritanceFlags)] $($_.PropagationFlags) inherited=$($_.IsInherited)" }`;
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ACL_TARGET: target, PSModulePath: '' },
    })
      .trim()
      .split(/\r?\n/)
      .sort();
  }
  const exact = (flags: string, inherited = false) =>
    [
      `owner ${user}`,
      `protected ${inherited ? 'False' : 'True'}`,
      ...accounts.map((sid) => `${sid} Allow FullControl [${flags}] None inherited=${inherited ? 'True' : 'False'}`),
    ].sort();

  it.each([
    ['inherited entries', []],
    ['inherited and explicit entries', [['/grant', `${EVERYONE}:(R)`]]],
    ['a denial for another account', [['/deny', `${GUESTS}:(R)`]]],
    ['a denial for the current user', [['/deny', `*${user}:(W)`]]],
  ])(
    'leaves a file with exactly the accepted entries: %s',
    (_, changes) => {
      const file = secretFile();
      for (const change of changes) icacls(file, ...change);
      restrictWindowsAcl(file);
      expect(entries(file)).toEqual(exact('None'));
      expect(fs.readFileSync(file, 'utf8')).toBe('secret');
    },
    30_000
  );

  /** Everyone and 60 services can read, but guests are denied: more accounts than one call can remove. */
  function sharedFile(): string {
    const file = secretFile();
    // The registry, because the service manager can refuse to list services without administrator rights.
    const key = 'HKLM\\SYSTEM\\CurrentControlSet\\Services';
    const services = spawnSync('reg', ['query', key, '/s', '/v', 'ObjectName'], {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    }).stdout;
    const names = [
      ...services.matchAll(/\\Services\\([^\\\s]+)\r?\n +ObjectName +REG_SZ +(?:LocalSystem|NT AUTHORITY)/gi),
    ]
      .slice(0, 60)
      .map((service) => service[1]);
    expect(names).toHaveLength(60);
    // icacls puts new grants first, so the one for everyone comes last.
    icacls(file, '/grant', `${EVERYONE}:(R)`);
    icacls(file, '/grant', ...names.map((name) => `NT SERVICE\\${name}:(R)`));
    icacls(file, '/deny', `${GUESTS}:(R)`);
    return file;
  }
  const denial = /^S-1-5-32-546 Deny /m;
  const foreignGrant = /^S-1-(?:1-0|5-80-\S+) Allow /m;

  it('removes more accounts than one call can, and a denial only after every grant', () => {
    const file = sharedFile();
    const states: string[] = [];
    calls.around = (args, run) => {
      const result = run();
      if (!args.includes('/save')) states.push(entries(file).join('\n'));
      return result;
    };
    restrictWindowsAcl(file);
    expect(entries(file)).toEqual(exact('None'));
    expect(states.filter((state) => foreignGrant.test(state) && denial.test(state)).length).toBeGreaterThan(1);
    expect(states.filter((state) => foreignGrant.test(state) && !denial.test(state))).toEqual([]);
  }, 60_000);

  it('keeps the denials when a grant could not be removed', () => {
    const file = sharedFile();
    let removals = 0;
    calls.around = (args, run) =>
      args.some((arg) => arg.startsWith('/remove')) && ++removals === 2
        ? { status: 5, stdout: '', stderr: 'forced failure' }
        : run();
    expect(() => restrictWindowsAcl(file)).toThrow(/^cannot restrict .*other access entries are still there/s);
    const left = entries(file).join('\n');
    expect(left).toMatch(foreignGrant);
    expect(left).toMatch(denial);
  }, 60_000);

  it('fails, and gives nobody more, when an entry cannot be removed', ({ skip }) => {
    // icacls does not remove the entry of a deleted account.
    const file = secretFile();
    const list = `${file}.acl`;
    fs.writeFileSync(list, Buffer.from(`secret\r\nD:P(A;;FA;;;${user})(A;;FR;;;S-1-5-21-9-9-9-1234)\r\n`, 'utf16le'));
    const restored = spawnSync('icacls', [path.dirname(file), '/restore', list], { windowsHide: true });
    // ERROR_NOT_ALL_ASSIGNED
    skip(restored.status === 1300, 'icacls /restore needs administrator rights, which this account does not have');
    expect(restored.status).toBe(0);
    expect(() => restrictWindowsAcl(file)).toThrow(/^cannot restrict .*S-1-5-21-9-9-9-1234/s);
    expect(entries(file)).toEqual(
      [...exact('None'), 'S-1-5-21-9-9-9-1234 Allow Read, Synchronize [None] None inherited=False'].sort()
    );
  }, 30_000);

  it.each([
    ['inherited entries', []],
    [
      'explicit entries',
      [
        ['/grant', `${EVERYONE}:(OI)(CI)(R)`],
        ['/deny', `${GUESTS}:(OI)(CI)(R)`],
      ],
    ],
    [
      'entries for children only',
      [
        ['/grant', `*${user}:(OI)(CI)(IO)(R)`],
        ['/grant', `${EVERYONE}:(OI)(CI)(IO)(R)`],
      ],
    ],
  ])(
    'leaves a folder, and what is made in it, with exactly the accepted entries: %s',
    (_, changes) => {
      const folder = path.join(temporaryDirectory(), 'private');
      fs.mkdirSync(folder);
      for (const change of changes) icacls(folder, ...change);
      restrictWindowsAcl(folder, { directory: true });
      expect(entries(folder)).toEqual(exact('ContainerInherit, ObjectInherit'));
      fs.writeFileSync(path.join(folder, 'file'), '');
      fs.mkdirSync(path.join(folder, 'folder'));
      const owner = (lines: string[]) => lines.filter((line) => !line.startsWith('owner'));
      expect(owner(entries(path.join(folder, 'file')))).toEqual(owner(exact('None', true)));
      expect(owner(entries(path.join(folder, 'folder')))).toEqual(
        owner(exact('ContainerInherit, ObjectInherit', true))
      );
    },
    30_000
  );

  it('never takes the file away from a process that reads it meanwhile', async () => {
    const file = secretFile();
    restrictWindowsAcl(file);
    const moduleUrl = new URL('../../dist/utils/fs-acl.js', import.meta.url).href;
    // Every other time there is a foreign entry to remove as well.
    const script = `import { execFileSync } from 'node:child_process';
import { restrictWindowsAcl } from ${JSON.stringify(moduleUrl)};
const file = ${JSON.stringify(file)};
console.log('started');
for (let i = 0; i < 10; i++) {
  if (i % 2) execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
  restrictWindowsAcl(file);
}`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    let code: number | null | undefined;
    child.on('close', (value) => (code = value));
    await new Promise<void>((resolve) => {
      child.stdout.once('data', () => resolve());
      child.once('close', () => resolve());
    });

    const refused = new Set<string>();
    let reads = 0;
    while (code === undefined) {
      for (let i = 0; i < 20; i++, reads++) {
        try {
          fs.readFileSync(file);
        } catch (cause) {
          refused.add(String((cause as NodeJS.ErrnoException).code));
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(reads).toBeGreaterThan(100);
    expect([...refused]).toEqual([]);
  }, 60_000);

  /** A folder that everyone can read, with every new file in it. */
  function sharedFolder(): string {
    const folder = path.join(temporaryDirectory(), 'shared');
    fs.mkdirSync(folder);
    icacls(folder, '/grant', `${EVERYONE}:(OI)(CI)(R)`);
    return folder;
  }
  const filesIn = (folder: string) =>
    fs
      .readdirSync(folder, { recursive: true, encoding: 'utf8' })
      .map((name) => path.join(folder, name))
      .filter((name) => fs.statSync(name).isFile());

  it('writes a secret only once nobody else can open its file', () => {
    const folder = sharedFolder();
    const seen: Array<{ size: number; rights: string }> = [];
    calls.around = (args, run) => {
      for (const file of filesIn(folder)) seen.push({ size: fs.statSync(file).size, rights: entries(file).join('\n') });
      return run();
    };
    const file = path.join(folder, 'secret');
    writeSecretFile(file, 'new');
    calls.around = undefined;
    // The file is there, still empty, and was never open to everyone.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter(({ size }) => size > 0)).toEqual([]);
    expect(seen.filter(({ rights }) => rights.includes('S-1-1-0'))).toEqual([]);
    expect(entries(file)).toEqual(exact('None'));
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
  }, 60_000);

  it.each(['the folder', 'the file'])(
    'writes nothing when the rights of %s cannot be set',
    (target) => {
      const folder = sharedFolder();
      const file = path.join(folder, 'secret');
      fs.writeFileSync(file, 'old');
      let refused = 0;
      calls.around = (args, run) => {
        if ((path.basename(args[0]!) === 'new') !== (target === 'the file')) return run();
        refused++;
        return { status: 5, stdout: '', stderr: 'forced failure' };
      };
      expect(() => writeSecretFile(file, 'new')).toThrow(/^cannot restrict .*forced failure/s);
      expect(refused).toBe(1);
      expect(fs.readdirSync(folder)).toEqual(['secret']);
      expect(fs.readFileSync(file, 'utf8')).toBe('old');
    },
    30_000
  );
});
