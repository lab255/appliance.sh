import * as fs from 'node:fs';
import * as path from 'node:path';
import { lockOwner, releaseLock, tryLock, type FileLock } from './entitlement-lock.js';
import { printable } from './printable.js';

/*
 * What is installed and what runs is changed by one command at a time. Appliance
 * 1.68 and earlier do not know this lock.
 */

const WAIT_MS = 5 * 60_000;
const TELL_AGAIN_MS = 60_000;

interface Waiting {
  waitMs?: number;
  /** `doing`: what is waited for. */
  tell?: (message: string, doing: string) => void;
}

/** `home`: where the permissions are. */
export const installLockFile = (home: string): string => path.join(home, 'app-install.lock');

/**
 * Does `work` while no other process changes what is installed or what runs. It
 * is not for questions to a person: nobody knows how long those take. `doing` is
 * for those who wait.
 */
export async function withInstallLock<T>(
  home: string,
  doing: string,
  work: () => Promise<T>,
  options: Waiting = {}
): Promise<T> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = await waitForLock(installLockFile(home), doing, options);
  const release = () => releaseLock(lock);
  // Some of what is done to the VM ends the process when it fails.
  process.once('exit', release);
  try {
    return await work();
  } finally {
    process.removeListener('exit', release);
    release();
  }
}

/** For what is only noted on the way: `isFree` is false if a command is changing something, and nothing waits for it. */
export function unlessLocked<T>(home: string, work: (isFree: boolean) => T): T {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = tryLock(installLockFile(home));
  const isFree = typeof lock === 'object';
  try {
    return work(isFree);
  } finally {
    if (isFree) releaseLock(lock);
  }
}

async function waitForLock(
  file: string,
  doing: string,
  { waitMs = WAIT_MS, tell = (message) => console.error(message) }: Waiting
): Promise<FileLock> {
  const start = Date.now();
  let told = { what: '', at: 0 };
  for (;;) {
    const lock = tryLock(file, doing);
    if (typeof lock === 'object') return lock;
    const waited = Date.now() - start;
    const { pid = 'unknown', doing: theirs = 'changing the installed apps' } = lockOwner(file);
    const what = printable(`another Appliance command (process ${pid}) that is ${theirs}`);
    if (waited >= waitMs)
      throw new Error(`Appliance waited too long for ${what}. Nothing was changed. Try again later.`);
    // A program that reads it shows all of it as the reason if this fails.
    const isNew = told.what !== what || (process.stderr.isTTY && waited - told.at >= TELL_AGAIN_MS);
    if (waited >= Math.min(1_000, waitMs / 2) && isNew) {
      tell(`Waiting for ${what}. Ctrl+C stops the waiting, and changes nothing.`, theirs);
      told = { what, at: waited };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
