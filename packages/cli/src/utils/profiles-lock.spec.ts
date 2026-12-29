import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as identity from './process-identity.js';
import { withProfilesLock } from './profiles-lock.js';

vi.mock('node:fs', async (original) => ({ ...(await original<typeof fs>()) }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()) }));
vi.mock('./process-identity.js', async (original) => ({ ...(await original<typeof identity>()) }));
const { beganAt, birthOf, computerId } = identity;

describe('profiles lock', () => {
  let home: string;
  let lock: string;
  let running: ChildProcess[];
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-profiles-lock-'));
    lock = path.join(home, 'profiles.json.lock');
    running = [];
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const child of running) child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  });

  const owner = (pid: number, computer = computerId() ?? '', birth = '') => `${pid}\n${computer}\n${birth}\ntoken\n`;
  const ended = () => spawnSync(process.execPath, ['--version']).pid;
  const start = () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    running.push(child);
    return child;
  };
  /** Whether a lock that says this is taken. It is always from long ago. */
  const isTaken = (text: string): boolean => {
    fs.writeFileSync(lock, text);
    fs.utimesSync(lock, 1_000_000_000, 1_000_000_000);
    try {
      withProfilesLock(lock, () => expect(fs.readFileSync(lock, 'utf8')).toMatch(`${process.pid}\n`), 0);
    } catch (err) {
      expect(String(err)).toContain('busy');
      expect(fs.readFileSync(lock, 'utf8')).toBe(text);
      expect(fs.readdirSync(home)).toEqual(['profiles.json.lock']);
      return false;
    }
    expect(fs.readdirSync(home)).toEqual([]);
    return true;
  };

  it('is reentrant and releases only after the outer operation finishes', () => {
    withProfilesLock(lock, () => {
      expect(fs.existsSync(lock)).toBe(true);
      withProfilesLock(lock, () => expect(fs.existsSync(lock)).toBe(true));
      expect(fs.existsSync(lock)).toBe(true);
    });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('is taken from a process that ended', () => {
    expect(computerId()).toBeTruthy();
    expect(isTaken(owner(ended()))).toBe(true);
  });

  it('is not taken from a process that runs, whatever its age', () => {
    const pid = start().pid!;
    expect(isTaken(owner(pid, computerId(), birthOf(pid)))).toBe(false);
    expect(isTaken(owner(pid))).toBe(false);
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow(`profiles.json.lock is busy (process ${pid});`);
  });

  it.skipIf(process.platform === 'win32')('is not taken from a process that is stopped', () => {
    const child = start();
    const birth = birthOf(child.pid!);
    expect(birth).toBeTruthy();
    child.kill('SIGSTOP');
    expect(isTaken(owner(child.pid!, computerId(), birth))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is taken if another process has the number now', () => {
    expect(isTaken(owner(process.pid, computerId(), 'another time'))).toBe(true);
  });

  it('is kept if it cannot be checked', () => {
    const pid = ended();
    for (const text of [
      '', // Appliance 1.70 and earlier
      owner(pid).slice(0, -1),
      `${pid}\n${computerId()}\n`,
      owner(0),
      `+${owner(pid)}`,
      `0${owner(pid)}`,
      owner(pid, 'another computer'),
      owner(pid, ''),
    ])
      expect(isTaken(text), JSON.stringify(text)).toBe(false);
  });

  it('leaves the removal to another process that is at it, unless that one ended', () => {
    const left = owner(ended());
    const guard = `${lock}.r`;
    fs.writeFileSync(lock, left);
    fs.writeFileSync(guard, owner(start().pid!));
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow('busy');
    expect(fs.readFileSync(lock, 'utf8')).toBe(left);
    fs.writeFileSync(guard, left);
    withProfilesLock(lock, () => {}, 0);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  // The second look, once nobody else removes a leftover, is what this needs. The
  // guard is a pipe here: whoever looks at it waits until the other program writes.
  it.skipIf(process.platform === 'win32')('is kept if it is new since the first look', () => {
    const pid = start().pid!;
    const live = owner(pid, computerId(), birthOf(pid));
    fs.writeFileSync(lock, owner(ended()));
    fs.writeFileSync(path.join(home, 'left'), owner(ended()));
    fs.writeFileSync(path.join(home, 'live'), live);
    expect(spawnSync('mkfifo', [`${lock}.r`]).status).toBe(0);
    // The guard is a leftover too, and is looked at twice in the same way.
    const script = `exec 3> profiles.json.lock.r; cat live > profiles.json.lock; cat left >&3; exec 3>&-
      while [ ! -e profiles.json.lock.r.r ]; do sleep 0.01; done; cat left > profiles.json.lock.r`;
    running.push(spawn('/bin/sh', ['-c', script], { cwd: home, stdio: 'ignore' }));
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow('busy');
    expect(fs.readFileSync(lock, 'utf8')).toBe(live);
    // It got the guard, and let go of it.
    expect(fs.readdirSync(home).sort()).toEqual(['left', 'live', 'profiles.json.lock']);
  });

  it.skipIf(process.platform === 'win32')('is not taken from a process of another user', () => {
    // The first process: a signal to it is refused, which is not the same as nobody there.
    expect(isTaken(owner(1))).toBe(false);
  });

  it('is kept if the system does not say when its process began', () => {
    const text = owner(start().pid!, computerId(), 'some time');
    vi.spyOn(identity, 'birthOf').mockReturnValue(undefined);
    expect(isTaken(text)).toBe(false);
  });

  const HOUR = 3_600_000;
  /** Whether a lock of now is taken if the computer was started, and the process with that number began, so many hours from now. */
  const isTakenAt = (started: number, began: number | undefined): boolean => {
    vi.spyOn(os, 'uptime').mockReturnValue((-started * HOUR) / 1000);
    vi.spyOn(identity, 'beganAt').mockReturnValue(began === undefined ? undefined : Date.now() + began * HOUR);
    vi.spyOn(identity, 'birthOf').mockReturnValue(undefined);
    return isTaken(owner(start().pid!));
  };

  it('is taken if the computer was restarted since, and another process has the number now', () => {
    expect(isTakenAt(1, 2)).toBe(true);
  });

  it('is kept if only one of the times says so', () => {
    expect(isTakenAt(-1, 2), 'no restart').toBe(false);
    // The clock was set ahead, or a virtual machine was paused.
    expect(isTakenAt(1, -1), 'its process is older').toBe(false);
    expect(isTakenAt(1, undefined), 'the system does not say').toBe(false);
    // Less than a minute.
    expect(isTakenAt(0.01, 0.01), 'too close to say').toBe(false);
  });

  it('is kept in a shared folder, where the time is of another computer', () => {
    const real = vi.spyOn(fs.realpathSync, 'native').mockReturnValue('\\\\server\\share\\profiles.json.lock');
    expect(isTakenAt(1, 2)).toBe(false);
    expect(real).toHaveBeenCalled();
  });

  it('knows when a process began, on Windows and macOS', () => {
    const before = Date.now();
    const began = beganAt(start().pid!);
    if (process.platform === 'linux') return expect(began).toBeUndefined();
    expect(Math.abs(began! - before)).toBeLessThan(10_000);
    // Of the system, which runs as another user.
    expect(beganAt(process.platform === 'win32' ? 4 : 1)).toBeLessThan(before);
    expect(beganAt(ended())).toBeUndefined();
  }, 60_000);

  it('removes what a program wrote before it ended, and nothing else', () => {
    const left = owner(ended());
    const uuid = '0b9c4d1e-0f7a-4c55-9d1b-6a1f0e2d3c4b';
    const name = 'profiles.json.lock';
    const live = owner(start().pid!);
    const kept = {
      [`${name}.${uuid}.tmp`]: left,
      [`${name}2.${uuid}`]: left,
      [`${name}.old`]: left,
      [`${name}.12-34`]: left,
      [`${name}.12-34-5-7`]: live,
      [`${name}.12-34-5-8`]: '',
    };
    const gone = [`${name}.${uuid}`, `${name}.12-34-5-6`, `${name}.r.r.${uuid}`];
    for (const [file, text] of [...Object.entries(kept), ...gone.map((file) => [file, left])])
      fs.writeFileSync(path.join(home, file!), text!);
    withProfilesLock(lock, () => expect(fs.readdirSync(home).sort()).toEqual([name, ...Object.keys(kept)].sort()));
    expect(fs.readdirSync(home).sort()).toEqual(Object.keys(kept).sort());
  });

  it('works if the folder cannot be listed', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw new Error('not allowed');
    });
    expect(withProfilesLock(lock, () => 1)).toBe(1);
  });

  it('is there with all it says from the start', () => {
    const { linkSync } = fs;
    const link = vi.spyOn(fs, 'linkSync').mockImplementation((made, file) => {
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.readFileSync(made, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n.*\\n.+\\n$`));
      expect(fs.statSync(made).mtimeMs).toBeGreaterThan(Date.now() + 86_400_000);
      linkSync(made, file);
    });
    withProfilesLock(lock, () => expect(fs.readdirSync(home)).toEqual(['profiles.json.lock']));
    expect(link).toHaveBeenCalledOnce();
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('is left to a process that was faster', () => {
    const live = owner(start().pid!);
    const { linkSync } = fs;
    vi.spyOn(fs, 'linkSync').mockImplementation((made, file) => {
      fs.writeFileSync(file, live);
      linkSync(made, file);
    });
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow('busy');
    expect(fs.readFileSync(lock, 'utf8')).toBe(live);
    expect(fs.readdirSync(home)).toEqual(['profiles.json.lock']);
  });

  it('is waited for, and not for ever, if its name is taken by a file that is not shown', () => {
    const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      if (link.mock.calls.length > 100) throw new Error('it does not pause');
      throw Object.assign(new Error('taken'), { code: 'EEXIST' });
    });
    const began = Date.now();
    expect(() => withProfilesLock(lock, () => {}, 200)).toThrow('profiles.json.lock is busy; retry.');
    expect(Date.now() - began).toBeGreaterThanOrEqual(200);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('works on a drive without links', () => {
    const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
    });
    withProfilesLock(lock, () => {
      expect(fs.readFileSync(lock, 'utf8')).toMatch(`${process.pid}\n`);
      expect(fs.readdirSync(home)).toEqual(['profiles.json.lock']);
    });
    expect(link).toHaveBeenCalledOnce();
    const live = owner(start().pid!);
    link.mockImplementation(() => {
      fs.writeFileSync(lock, live);
      throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
    });
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow('busy');
    expect(fs.readFileSync(lock, 'utf8')).toBe(live);
  });

  it('looks new to earlier versions, which would remove an old one', () => {
    withProfilesLock(lock, () => expect(fs.statSync(lock).mtimeMs).toBeGreaterThan(Date.now() + 86_400_000));
  });

  // Up to 1.71 the lock of the stored keys was a folder.
  it('is kept if it is a folder', () => {
    fs.mkdirSync(lock);
    fs.utimesSync(lock, 0, 0);
    // Only its own message says this. An error of Node has the path too.
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow(`is running, remove ${lock}.`);
    expect(fs.statSync(lock).isDirectory()).toBe(true);
  });

  it('is left alone if it belongs to another process at the end', () => {
    withProfilesLock(lock, () => fs.writeFileSync(lock, 'of another process'));
    expect(fs.existsSync(lock)).toBe(true);
  });
});
