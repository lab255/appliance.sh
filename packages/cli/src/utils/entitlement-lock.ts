import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { printable } from './printable.js';

export interface FileLock {
  file: string;
  token: string;
}

/** Of a lock. One that does not say all of this is damaged. */
const ownerSchema = z.object({
  pid: z.number().int().min(1).max(0x7fffffff),
  token: z.string(),
  startedAt: z.string().optional(),
  /** What the system says of when that process began. Absent in the locks of 1.68 and where it says nothing. */
  birth: z.string().optional(),
  /** What it is doing, for those who wait. */
  doing: z.string().optional(),
});
type Owner = z.infer<typeof ownerSchema>;

const RETRY_MS = 10;
/** What a file system without hard links says to one: macOS, Linux, and at last Windows. */
const NO_LINKS = ['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EISDIR'];

export function acquireLock(file: string, timeoutMs: number): FileLock {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = tryLock(file);
    if (typeof result === 'object') return result;
    if (Date.now() >= deadline) throw new Error(lockTimeoutMessage(file, result === 'held'));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
  }
}

/**
 * Takes the lock if it is free. `denied`: Windows has not finished deleting the one before.
 *
 * The file is there with all that it says from the first moment: it is written
 * under another name, and a link never replaces what is there.
 */
export function tryLock(file: string, doing?: string): FileLock | 'held' | 'denied' {
  if (isThere(file) && !removeAbandoned(file)) return 'held';
  const token = randomUUID();
  const birth = birthOf(process.pid);
  const owner: Owner = {
    pid: process.pid,
    token,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    ...(birth ? { birth } : {}),
    ...(doing ? { doing } : {}),
  };
  const written = `${file}.${token}.tmp`;
  try {
    fs.writeFileSync(written, `${JSON.stringify(owner)}\n`, { mode: 0o600, flag: 'wx' });
    fs.linkSync(written, file);
    return { file, token };
  } catch (cause) {
    const { code, syscall } = cause as NodeJS.ErrnoException;
    if (code === 'EEXIST') return 'held';
    // Windows can deny creation while the previous lock is delete-pending.
    // Retry within the caller's deadline, never proceed unlocked or infer
    // staleness from a sharing/permission failure.
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) return 'denied';
    if (syscall === 'link' && NO_LINKS.includes(code ?? '')) {
      throw new Error(
        printable(
          `Appliance cannot use the folder ${path.dirname(file)}, because its file system has no hard links. ` +
            'It needs one that has them, such as APFS, NTFS or ext4.'
        )
      );
    }
    throw cause;
  } finally {
    try {
      fs.rmSync(written, { force: true });
    } catch {
      // Nobody reads it.
    }
  }
}

/** Also a link that leads nowhere. */
function isThere(file: string): boolean {
  try {
    return Boolean(fs.lstatSync(file));
  } catch {
    return false;
  }
}

/** A link is never followed: no lock is one, so it is a damaged one. */
function readLock(file: string): { owner?: Owner; modified: number } {
  const text = fs.lstatSync(file).isSymbolicLink() ? '' : fs.readFileSync(file, 'utf8');
  // After it was read, so that one which is new by now is not taken for an old one.
  const modified = fs.lstatSync(file).mtimeMs;
  try {
    return { owner: ownerSchema.parse(JSON.parse(text)), modified };
  } catch {
    return { modified };
  }
}

/**
 * Deletes a lock whose process is gone, and says whether it did.
 *
 * Between a look at the file and its deletion another process could put its
 * own there. So only the holder of a second lock deletes the first, and looks
 * again once it holds it. While the abandoned file is there nobody can make a
 * new one, and nobody else may delete it. The second lock can be abandoned in
 * its turn, and is then removed in the same way.
 */
function removeAbandoned(file: string): boolean {
  if (!isAbandoned(file)) return false;
  const guard = tryLock(`${file}.r`);
  if (typeof guard !== 'object') return false;
  try {
    if (!isAbandoned(file)) return false;
    fs.unlinkSync(file);
    return true;
  } finally {
    releaseLock(guard);
  }
}

/** 1.68 and earlier write who has it only after they made the file, but at once. */
const DAMAGED_MS = 5_000;

/** True only if the process that made it cannot be running any more. In doubt, it is. */
function isAbandoned(file: string): boolean {
  let lock: ReturnType<typeof readLock>;
  try {
    lock = readLock(file);
  } catch {
    // It is gone, or cannot be read now, which does not make it a damaged one.
    return false;
  }
  const { owner, modified } = lock;
  if (!owner) return Math.abs(Date.now() - modified) > DAMAGED_MS;
  const { pid, birth } = owner;
  try {
    process.kill(pid, 0);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }
  // The number may belong to another process by now.
  const present = birth && birthOf(pid);
  if (present) return present !== birth;
  // Nothing else is known of it, but no process outlives a restart of the
  // computer. The minute is for clocks that were set.
  try {
    return modified < Date.now() - os.uptime() * 1000 - 60_000;
  } catch {
    return false;
  }
}

let ownBirth: string | null | undefined;

/** Undefined where the system does not say, and always on Windows. */
function birthOf(pid: number): string | undefined {
  if (pid === process.pid && ownBirth !== undefined) return ownBirth ?? undefined;
  const birth = readBirth(pid);
  if (pid === process.pid) ownBirth = birth ?? null;
  return birth;
}

function readBirth(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      // After the name, which can hold anything, the 20th field is the start in ticks since boot.
      const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\)/s, '').trim().split(' ');
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return fields[19] && boot ? `${boot}/${fields[19]}` : undefined;
    }
    if (process.platform === 'darwin') {
      const env = { LC_ALL: 'C', TZ: 'UTC' };
      const { status, stdout } = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env });
      return (status === 0 && stdout.trim()) || undefined;
    }
  } catch {
    // Without it, the number alone decides.
  }
  return undefined;
}

/** Who has a lock and what they are doing, for messages. */
export function lockOwner(file: string): Partial<Owner> {
  try {
    return readLock(file).owner ?? {};
  } catch {
    return {};
  }
}

function lockTimeoutMessage(file: string, inspect: boolean): string {
  let age = 'unknown';
  let owner = 'owner unavailable';
  if (inspect) {
    try {
      const lock = readLock(file);
      age = `${Math.max(0, Math.floor((Date.now() - lock.modified) / 1000))} seconds`;
      if (lock.owner) {
        const { pid, startedAt = 'unknown' } = lock.owner;
        let observation = 'currently running';
        try {
          process.kill(pid, 0);
        } catch (cause) {
          observation = (cause as NodeJS.ErrnoException).code === 'ESRCH' ? 'no longer running' : 'liveness unknown';
        }
        owner = `PID ${pid} (${observation}; process start hint ${startedAt})`;
      }
    } catch {
      // Diagnostics are best effort.
    }
  }
  return printable(
    `Lock ${file}: age ${age}, ${owner}. These are observations, not proof of ownership (PIDs can be reused). Wait for active operations to finish. If no appliance process is active, remove ${file} and retry. No mutation was attempted unlocked.`
  );
}

export function releaseLock({ file, token }: FileLock): void {
  try {
    if (readLock(file).owner?.token === token) fs.unlinkSync(file);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
}
