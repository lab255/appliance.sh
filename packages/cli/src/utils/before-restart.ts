import * as fs from 'node:fs';
import * as os from 'node:os';
import { beganAt } from './process-identity.js';

const MINUTE_MS = 60_000;

/**
 * True if a lock was made before the computer was restarted, and the process
 * with the number of its owner is another one. For locks that do not say when
 * their process began, as those of the CLI on Windows.
 *
 * Either time alone could be wrong: clocks are set, and a virtual machine that
 * was paused finds that hours went by. So the process also has to be younger than
 * its lock. Both must be by a minute. The rule is the same in
 * packages/credential-store/src/profiles_lock.rs.
 */
export function isFromBeforeRestart(lock: string, pid: number): boolean {
  try {
    // In a shared folder it is the time of another computer.
    if (fs.realpathSync.native(lock).startsWith('\\\\')) return false;
    // Not when it was modified: a lock can say that this is years ahead.
    const made = fs.statSync(lock).ctimeMs + MINUTE_MS;
    return made < Date.now() - os.uptime() * 1000 && made < (beganAt(pid) ?? 0);
  } catch {
    return false;
  }
}
