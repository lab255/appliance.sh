// The lock that says one of the desktops is open: see app/launcher. A program of
// this one gets it as an open file, and only keeps it: it is let go when all that
// have it ended. Node gives none of its own files to what it starts, unless told.

import { fstatSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The number of it, or 0 without one. Another file in its place is an error. */
export function takeLock() {
  const number = Number(process.env.APPLIANCE_SHELL_LOCK);
  // Not for what is started from here.
  delete process.env.APPLIANCE_SHELL_LOCK;
  if (!number) return 0;
  const given = fstatSync(number);
  const there = lstatSync(join(homedir(), '.appliance', 'desktop.lock'));
  if (!there.isFile() || given.dev !== there.dev || given.ino !== there.ino) throw new Error('This is not the lock');
  return number;
}
