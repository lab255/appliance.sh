/** The sign-in of this computer, as the `appliance` command has it. */

import { execFile } from 'node:child_process';
import { Unavailable, Unsure } from './host.ts';
import { spawnProblem } from './problem.ts';
import type { Who } from './serve/account.ts';
import { words } from './words.ts';

/** The command itself waits up to 20 seconds for another program that is signing in or out. */
const WITHIN = 25_000;
/** A person signs in in between, and has five minutes for that. */
const WITH_PERSON = 6 * 60_000;

function account(cli: string[], what: string[], timeout: number, signal?: AbortSignal): Promise<string> {
  const [command, ...rest] = cli;
  const options = { timeout, killSignal: 'SIGKILL' as const, signal, env: { ...process.env, NO_COLOR: '1' } };
  return new Promise((resolve, reject) => {
    execFile(command, [...rest, 'account', ...what], options, (error, out, err) => {
      if (!error) return resolve(out);
      const isGone = (error as NodeJS.ErrnoException).code === 'ENOENT';
      reject(
        isGone ? new Unavailable(spawnProblem(error as NodeJS.ErrnoException)) : new Error(err.trim() || error.message)
      );
    });
  });
}

/** Who this computer is signed in as, or null. */
export async function accountOf(cli: string[]): Promise<Who | null> {
  const said = await account(cli, ['status', '--json'], WITHIN);
  let its: Partial<Record<'signedIn' | keyof Who, unknown>> = {};
  try {
    its = Object(JSON.parse(said));
  } catch {
    // It is as little an answer as any other.
  }
  const { signedIn, subject, signIn } = its;
  if (signedIn === false) return null;
  if (signedIn === true && typeof subject === 'string' && subject) {
    if (typeof signIn === 'string' && signIn) return { subject, signIn };
    throw new Unsure(words.browsers.oldCommand);
  }
  throw new Error('“appliance account status” did not say who is signed in');
}

/** The command opens the account site in the person’s browser, and waits for them. */
export async function signIn(cli: string[], over: AbortSignal): Promise<void> {
  await account(cli, ['login'], WITH_PERSON, over);
}
/** Nobody is signed in after this, and a sign-in that waits does not end in one any more. */
export async function signOut(cli: string[]): Promise<void> {
  await account(cli, ['logout'], WITHIN);
}
