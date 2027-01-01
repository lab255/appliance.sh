/** Saving files that other windows, and other programs, read and save too. */

import { constants } from 'node:fs';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Longer than a reading takes, also on a computer that is busy. */
const WAIT = 2000;
/** What Windows says of a file that something has open. */
const OPEN = ['EPERM', 'EACCES', 'EBUSY'];
/** How long to wait for a window that is saving, in milliseconds. It takes a few. */
const WAIT_FOR_LOCK = 3000;
/** What SQLite calls it when another has the lock. */
const SQLITE_BUSY = 5;

/**
 * Write a file beside the one that is there, and then give it that name: a crash
 * leaves the old one whole. `mode`: who can read it, if not everybody who can read what is beside it.
 */
export const put = (path: string, text: string, mode?: number): Promise<void> =>
  inTurn(path, () => write(path, text, mode));

/**
 * For what reads a file and then writes over it: `work` runs while no other window has this lock. The system holds
 * it, for this process: it is free once that ends, however it ends, and never before. Nobody has to guess, and the
 * file stays.
 *
 * Those of one process take turns, so that only one of them asks for it: each time that it is not free holds up
 * all else for a moment.
 */
export const locked = <T>(lock: string, work: () => Promise<T>): Promise<T> => inTurn(lock, () => withLock(lock, work));

/** Those for one path take turns, so the last one is what stays. */
function inTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
  const done = (last.get(path) ?? Promise.resolve()).then(work);
  const ended = done.then(
    () => undefined,
    () => undefined
  );
  last.set(path, ended);
  void ended.then(() => last.get(path) === ended && last.delete(path));
  return done;
}
const last = new Map<string, Promise<void>>();

/**
 * Windows refuses to replace a file for as long as anything has it open, be it this program, another window or a
 * scanner, and a scanner can keep it from being read. That is over in a moment, so it is tried again.
 */
export async function onceFree<T>(work: () => Promise<T>): Promise<T> {
  for (const end = performance.now() + WAIT; ; await new Promise((done) => setTimeout(done, 10))) {
    try {
      return await work();
    } catch (error) {
      const open = process.platform === 'win32' && OPEN.includes((error as NodeJS.ErrnoException).code ?? '');
      if (!open || performance.now() > end) throw error;
    }
  }
}

async function write(path: string, text: string, mode?: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, { mode });
    await onceFree(() => rename(temporary, path));
  } catch (error) {
    // Why it was not written is what counts, also if this fails too.
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function withLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true });
  // This one says why, in a code that we know.
  await access(folder, constants.W_OK);
  // Nothing is ever in it.
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    for (const end = performance.now() + WAIT_FOR_LOCK; ; await new Promise((done) => setTimeout(done, 20))) {
      try {
        lock.exec('BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
        if (performance.now() > end) throw new Error('another window of Appliance is still saving.');
      }
    }
    return await work();
  } finally {
    lock.close();
  }
}
