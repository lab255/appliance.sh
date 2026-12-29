import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ensurePrivateDirectory } from './fs-acl.js';
import { beganAt, birthOf, computerId } from './process-identity.js';

const LOCK_TIMEOUT_MS = 20_000;
const TEN_YEARS_MS = 10 * 365 * 86_400_000;
const MINUTE_MS = 60_000;
/** The name that `create` gives a file first, here or in Rust, after that of the lock. */
const WRITTEN = /^(\.r)*\.[\da-f]+(-[\da-f]+){3,4}$/;
const heldLocks = new Set<string>();
const tidied = new Set<string>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Cross-process lock of profiles.json, and of changes of the stored keys
 * (credential-store.lock). Reentrant within this module so a
 * profile RMW can safely invoke the credential migration it contains.
 *
 * Keep the rule the same as in packages/credential-store/src/profiles_lock.rs.
 * The file has four lines: the number of the process that holds the lock, the
 * computer it runs on, when it began, and a token. A lock is only taken from a
 * process that is certainly gone. Its age says nothing: a program can be slow,
 * stopped, or on a computer that slept. Whoever cannot be checked still has it:
 * another computer, or a file that does not say all of this, such as those of
 * Appliance 1.70 and earlier.
 */
export function withProfilesLock<T>(lockPath: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
  const resolvedLock = path.resolve(lockPath);
  if (heldLocks.has(resolvedLock)) return fn();

  ensurePrivateDirectory(path.dirname(resolvedLock));
  const deadline = Date.now() + timeoutMs;
  let held: string | undefined;
  while (!(held = tryLock(resolvedLock))) {
    // Never continue unlocked.
    if (Date.now() >= deadline) {
      const { pid } = ownerOf(resolvedLock) ?? {};
      throw new Error(
        `${path.basename(resolvedLock)} is busy${pid ? ` (process ${pid})` : ''}; retry. If no Appliance process is running, remove ${resolvedLock}.`
      );
    }
    sleepSync(50);
  }

  heldLocks.add(resolvedLock);
  try {
    removeWritten(resolvedLock);
    return fn();
  } finally {
    heldLocks.delete(resolvedLock);
    release(resolvedLock, held);
  }
}

/** What the file says if this process has the lock now. */
function tryLock(file: string): string | undefined {
  const text = `${process.pid}\n${computerId() ?? ''}\n${birthOf(process.pid) ?? ''}\n${randomUUID()}\n`;
  for (;;) {
    try {
      // Whoever waits asks many times, and has nothing to write until it is gone.
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        create(file, text);
        return text;
      }
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      // Windows refuses while the last lock is being deleted.
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) return undefined;
      if (code !== 'EEXIST') throw err;
    }
    if (!removeLeftover(file)) return undefined;
  }
}

/**
 * The lock is written under a name of its own first, and is there with all it
 * says from the start. A program that ended halfway would leave one that does not
 * say whose it was, which nobody may remove.
 */
function create(file: string, text: string): void {
  const made = `${file}.${randomUUID()}`;
  write(made, text);
  try {
    fs.linkSync(made, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
    // Not every drive has links. This too fails if there is a lock by now.
    write(file, text);
  } finally {
    try {
      fs.unlinkSync(made);
    } catch {
      // It is no lock, and in nobody's way.
    }
  }
}

function write(file: string, text: string): void {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text);
    try {
      // Up to 1.71 credential-store.lock counted as left over 30 seconds after its
      // time. Such a program cannot remove a file there, and the CLI would try
      // without a pause. No version looks at the time of the other locks.
      fs.futimesSync(fd, new Date(), new Date(Date.now() + TEN_YEARS_MS));
    } catch {
      // The lock is as good without it.
    }
  } catch (err) {
    fs.closeSync(fd);
    fs.unlinkSync(file);
    throw err;
  }
  fs.closeSync(fd);
}

/**
 * Deletes what `create` wrote if its process ended before it could do that.
 * Nobody waits for such a file, so once for each process is enough.
 */
function removeWritten(file: string): void {
  if (tidied.has(file)) return;
  tidied.add(file);
  const folder = path.dirname(file);
  const lock = path.basename(file);
  try {
    for (const name of fs.readdirSync(folder)) {
      if (name.startsWith(lock) && WRITTEN.test(name.slice(lock.length)))
        removeLeftover(path.join(folder, name), `${file}.r`);
    }
  } catch {
    // They are in nobody's way.
  }
}

/**
 * Deletes the lock of a process that is gone, and says whether it did.
 *
 * Between the look at it and its deletion, another process could put its own
 * there. So only the holder of a second lock deletes the first, and looks again
 * once it has it. That one can be left over too, and is removed the same way.
 */
function removeLeftover(file: string, guard = `${file}.r`): boolean {
  if (!isLeftover(file)) return false;
  const held = tryLock(guard);
  if (!held) return false;
  try {
    if (!isLeftover(file)) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  } finally {
    release(guard, held);
  }
}

/** True only if the process that made it cannot be running any more. */
function isLeftover(file: string): boolean {
  const owner = ownerOf(file);
  if (!owner?.computer || owner.computer !== computerId()) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }
  // The number can belong to another process by now.
  const present = owner.birth && birthOf(owner.pid);
  return present ? present !== owner.birth : isFromBeforeRestart(file, owner.pid);
}

/**
 * True if the computer was restarted since, and another process has the number.
 * Only known on Windows, where the locks of the CLI do not say when it began.
 *
 * Either time alone could be wrong: clocks are set, and a virtual machine that
 * was paused finds that hours went by. So the process also has to be younger than
 * its lock. Both must be by a minute.
 */
function isFromBeforeRestart(file: string, pid: number): boolean {
  try {
    // In a shared folder it is the time of another computer.
    if (fs.realpathSync.native(file).startsWith('\\\\')) return false;
    // Not when it was modified, which is years ahead.
    const made = fs.statSync(file).ctimeMs + MINUTE_MS;
    return made < Date.now() - os.uptime() * 1000 && made < (beganAt(pid) ?? 0);
  } catch {
    return false;
  }
}

function ownerOf(file: string): { pid: number; computer: string; birth: string } | undefined {
  const match = /^([1-9]\d{0,9})\n(.*)\n(.*)\n.+\n$/.exec(read(file) ?? '');
  return match ? { pid: Number(match[1]), computer: match[2]!, birth: match[3]! } : undefined;
}

function read(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function release(file: string, held: string): void {
  // A person can have deleted it, and another process made a new one.
  if ((read(file) ?? held) !== held) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // It is a leftover as soon as this process ends.
  }
}
