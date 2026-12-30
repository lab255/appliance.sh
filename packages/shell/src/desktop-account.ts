/** Who this computer is signed in as, by the name that the account site has for them, or null. */

import { execFile } from 'node:child_process';
import { Unavailable } from './host.ts';
import { spawnProblem } from './problem.ts';

export function accountOf([command, ...rest]: string[]): Promise<string | null> {
  const options = { timeout: 60_000, env: { ...process.env, NO_COLOR: '1' } };
  return new Promise((resolve, reject) => {
    execFile(command, [...rest, 'account', 'status', '--json'], options, (error, out, err) => {
      if (error) {
        const isGone = (error as NodeJS.ErrnoException).code === 'ENOENT';
        return reject(
          isGone
            ? new Unavailable(spawnProblem(error as NodeJS.ErrnoException))
            : new Error(err.trim() || error.message)
        );
      }
      try {
        const { signedIn, subject } = JSON.parse(out) as { signedIn?: unknown; subject?: unknown };
        if (signedIn === false) return resolve(null);
        if (signedIn === true && typeof subject === 'string' && subject) return resolve(subject);
        throw new Error('no subject');
      } catch {
        reject(new Error('“appliance account status” did not say who is signed in'));
      }
    });
  });
}
