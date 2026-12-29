import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireLock, releaseLock } from './entitlement-lock';
import * as identity from './process-identity.js';

vi.mock('node:fs', async (original) => ({ ...(await original<typeof fs>()) }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()) }));
vi.mock('./process-identity.js', async (original) => ({ ...(await original<typeof identity>()) }));

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function lockPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entitlement-lock-'));
  roots.push(root);
  return path.join(root, 'store.lock');
}
function windows(): void {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
}

it.each(['EPERM', 'EACCES', 'EBUSY'])('retries Windows %s before acquiring exclusive ownership', (code) => {
  const file = lockPath();
  windows();
  const link = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('delete pending'), { code });
  });
  const lock = acquireLock(file, 1000);
  expect(link).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(lock.token);
  releaseLock(lock);
  expect(fs.existsSync(file)).toBe(false);
});

it('fails closed at the deadline while Windows denies the lock', () => {
  const file = lockPath();
  windows();
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  });
  const unlink = vi.spyOn(fs, 'unlinkSync');
  const stat = vi.spyOn(fs, 'statSync');
  expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
  expect(unlink).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
});

it('does not retry Unix permission failures', () => {
  const file = lockPath();
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw error;
  });
  expect(() => acquireLock(file, 1000)).toThrow(error);
  expect(link).toHaveBeenCalledTimes(1);
});

it.each(['ENOTSUP', 'EPERM'])('names the folder if its file system has no hard links (%s)', (code) => {
  const file = lockPath();
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('not supported'), { code, syscall: 'link' });
  });
  const folder = path.dirname(file);
  expect(() => acquireLock(file, 1000)).toThrow(
    `Appliance cannot use the folder ${folder}, because its file system has no hard links. It needs one that has them, such as APFS, NTFS or ext4.`
  );
  expect(fs.readdirSync(folder)).toEqual([]);
});

// Schedule the OS operations explicitly: A releases after B sees EEXIST;
// B observes ENOENT, but C creates its lock before B handles that result.
it.each(
  ['win32', 'linux', 'darwin'].flatMap((platform) =>
    ['missing', 'old'].map((observation) => ({ platform, observation }))
  )
)('preserves a successor after $observation lock observation on $platform', ({ platform, observation }) => {
  vi.stubGlobal('process', { ...process, platform });
  const file = lockPath();
  const first = acquireLock(file, 1000);
  let successor: ReturnType<typeof acquireLock> | undefined;
  if (observation === 'old') {
    const old = new Date(Date.now() - 61_000);
    fs.utimesSync(file, old, old);
  }
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementationOnce((...args: Parameters<typeof fs.readFileSync>) => {
    if (observation === 'old') {
      const snapshot = read(...args);
      releaseLock(first);
      successor = acquireLock(file, 1000);
      return snapshot;
    }
    releaseLock(first);
    try {
      return read(...args);
    } catch (missing) {
      successor = acquireLock(file, 1000);
      throw missing;
    }
  });
  // Only timeout diagnostics need stat now. If those diagnostics omit it,
  // install the successor after refusal to check the same ownership rule.
  expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
  if (!successor) {
    releaseLock(first);
    successor = acquireLock(file, 1000);
  }
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(successor.token);
  releaseLock(successor);
});

it('does not evict a live owner merely because its timestamp is old', () => {
  const file = lockPath();
  const owner = acquireLock(file, 1000);
  const old = new Date(Date.now() - 61_000);
  fs.utimesSync(file, old, old);
  expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(owner.token);
  releaseLock(owner);
});

it.each(['alive', 'unknown'])('reports actionable owner observations (%s) without deleting the lock', (state) => {
  const file = lockPath();
  const owner = acquireLock(file, 1000);
  const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(Number.isFinite(Date.parse(metadata.startedAt))).toBe(true);
  vi.spyOn(process, 'kill').mockImplementation(() => {
    if (state !== 'alive') throw Object.assign(new Error('probe'), { code: 'EPERM' });
    return true;
  });
  let message = '';
  try {
    acquireLock(file, 0);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain(file);
  expect(message).toContain(`PID ${process.pid}`);
  expect(message).toContain(`process start hint ${metadata.startedAt}`);
  expect(message).toContain('age 0 seconds');
  expect(message).toContain(state === 'alive' ? 'currently running' : 'liveness unknown');
  expect(message).toContain(`If no appliance process is active, remove ${file} and retry`);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(owner.token);
  releaseLock(owner);
});

describe('an abandoned lock', () => {
  const DEAD = spawnSync('true').pid;
  const module = new URL('../../dist/utils/entitlement-lock.js', import.meta.url).href;
  const apart = (script: string) =>
    new Promise<{ signal: string | null }>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'inherit' });
      child.on('close', (_, signal) => resolve({ signal }));
    });
  const leave = (file: string, owner: object | string) =>
    fs.writeFileSync(file, typeof owner === 'string' ? owner : `${JSON.stringify(owner)}\n`);

  it('is removed when its process is gone, also one of 1.68, which does not say when the process began', () => {
    const file = lockPath();
    leave(file, { pid: DEAD, token: 'gone', startedAt: new Date().toISOString() });
    const lock = acquireLock(file, 0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(lock.token);
    releaseLock(lock);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it('is removed when its number belongs to another process by now', () => {
    const file = lockPath();
    const mine = acquireLock(file, 0);
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    releaseLock(mine);
    // Where the system does not say when a process began, the number has to do.
    if (!owner.birth) return;
    leave(file, { ...owner, token: 'gone', birth: 'Thu Jan  1 00:00:00 1970' });
    releaseLock(acquireLock(file, 0));
    leave(file, { ...owner, token: 'here' });
    expect(() => acquireLock(file, 0)).toThrow('currently running');
  });

  const age = (file: string, seconds: number) => {
    const then = new Date(Date.now() - seconds * 1000);
    fs.utimesSync(file, then, then);
  };

  it.each([
    '',
    'null',
    '{"pid":',
    '{"token":"gone"}',
    '{"pid":999999999999,"token":"gone"}',
    `{"pid":${process.pid},"token":"gone","doing":{"toString":null}}`,
  ])('is removed when it does not say whose it is (%s)', (text) => {
    const file = lockPath();
    leave(file, text);
    // 1.68 could be about to write it.
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    age(file, 10);
    const lock = acquireLock(file, 0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(lock.token);
    releaseLock(lock);
  });

  // Windows makes links only for administrators.
  it.skipIf(process.platform === 'win32').each(['nowhere', 'here'])('is removed when it is a link (%s)', (to) => {
    const file = lockPath();
    const target = path.join(path.dirname(file), to);
    const mine = JSON.stringify({ pid: process.pid, token: 'mine' });
    if (to === 'here') fs.writeFileSync(target, mine);
    fs.symlinkSync(target, file);
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    const then = new Date(Date.now() - 10_000);
    fs.lutimesSync(file, then, then);
    releaseLock(acquireLock(file, 0));
    expect(fs.readdirSync(path.dirname(file))).toEqual(to === 'here' ? ['here'] : []);
    if (to === 'here') expect(fs.readFileSync(target, 'utf8')).toBe(mine);
  });

  it.each(['ENOENT', 'EBUSY'])('is not taken for one because it cannot be read at that moment (%s)', (code) => {
    const file = lockPath();
    const owner = acquireLock(file, 0);
    age(file, 10);
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('not now'), { code });
    });
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    vi.restoreAllMocks();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(owner.token);
    releaseLock(owner);
  });

  it('is not left by a process that ends before it said whose it is', async () => {
    const file = lockPath();
    const reached = `${file}.reached`;
    const script = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      fs.writeSync = fs.writeFileSync = () => { fs.mkdirSync(${JSON.stringify(reached)}); process.kill(process.pid, 'SIGKILL'); };
      syncBuiltinESMExports();
      const { acquireLock } = await import(${JSON.stringify(module)}); acquireLock(${JSON.stringify(file)}, 0);`;
    const { signal } = await apart(script);
    // Windows does not say how it ended.
    if (process.platform !== 'win32') expect(signal).toBe('SIGKILL');
    expect(fs.existsSync(reached)).toBe(true);
    releaseLock(acquireLock(file, 0));
  });

  it('is removed after a restart of the computer if another process has the number, and not before', () => {
    const file = lockPath();
    const mine = { pid: process.pid, token: 'gone' };
    const hour = 3_600;
    // The lock is of now: the computer started an hour ago, or will in an hour.
    const uptime = vi.spyOn(os, 'uptime').mockReturnValue(hour);
    const began = vi.spyOn(identity, 'beganAt').mockReturnValue(Date.now() + 2 * hour * 1000);
    leave(file, mine);
    age(file, 2 * hour);
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    uptime.mockReturnValue(-hour);
    // Its own process, when a clock was set or a virtual machine was paused.
    began.mockReturnValue(Date.now() - 1000);
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    began.mockReturnValue(undefined);
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    began.mockReturnValue(Date.now() + 2 * hour * 1000);
    releaseLock(acquireLock(file, 0));
    // Without knowing when that was, it stays.
    leave(file, mine);
    uptime.mockImplementation(() => {
      throw new Error('not permitted');
    });
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
  });

  it('is removed also when the process that was removing it is gone too', () => {
    const file = lockPath();
    for (const name of [file, `${file}.r`, `${file}.r.r`]) leave(name, { pid: DEAD, token: name });
    releaseLock(acquireLock(file, 0));
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it('is not removed by one process after another has already put its own there', () => {
    const file = lockPath();
    leave(file, { pid: DEAD, token: 'gone' });
    const link = fs.linkSync;
    let other: ReturnType<typeof acquireLock> | undefined;
    // This process has just seen that the lock is abandoned, and another is quicker.
    vi.spyOn(fs, 'linkSync').mockImplementation((...args: Parameters<typeof fs.linkSync>) => {
      if (!other && args[1] === `${file}.r`) {
        vi.restoreAllMocks();
        other = acquireLock(file, 0);
      }
      return link(...args);
    });
    expect(() => acquireLock(file, 0)).toThrow('No mutation was attempted unlocked');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe(other!.token);
    releaseLock(other!);
  });

  it.each([
    ['whose process is gone', { pid: DEAD, token: 'gone' }],
    ['that is empty', ''],
  ])('never lets two processes in at once, after one %s', { timeout: 30_000 }, async (_, before) => {
    const file = lockPath();
    const [counter, seen] = ['counter', 'seen'].map((name) => path.join(path.dirname(file), name)) as [string, string];
    leave(file, before);
    age(file, 10);
    fs.writeFileSync(counter, '0');
    const script = `import { acquireLock, releaseLock } from ${JSON.stringify(module)}; import fs from 'node:fs';
      for (let n = 0; n < 40; n += 1) { const lock = acquireLock(${JSON.stringify(file)}, 20000);
        const now = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
        fs.writeFileSync(${JSON.stringify(counter)}, String(now + 1));
        // Every tenth time it ends without a word, as after a crash.
        if (n % 10 === 9 && process.argv[1] !== 'last') { fs.appendFileSync(${JSON.stringify(seen)}, '1'); process.kill(process.pid, 'SIGKILL'); }
        releaseLock(lock); }`;
    await Promise.all(Array.from({ length: 6 }, () => apart(script)));
    expect(fs.readFileSync(seen, 'utf8')).toBe('111111');
    // Ten times each: none of what they wrote was overwritten.
    expect(fs.readFileSync(counter, 'utf8')).toBe('60');
    releaseLock(acquireLock(file, 1000));
  });
});
