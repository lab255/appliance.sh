import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { birthOf, computerId } from './process-identity.js';
import { withProfilesLock } from './profiles-lock.js';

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
    expect(() => withProfilesLock(lock, () => {}, 0)).toThrow(`(process ${pid})`);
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

  it('is left alone if it belongs to another process at the end', () => {
    withProfilesLock(lock, () => fs.writeFileSync(lock, 'of another process'));
    expect(fs.existsSync(lock)).toBe(true);
  });
});
