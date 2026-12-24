/**
 * Which windows are open, between them and `bin/appliance-shell.mjs`, which
 * opened them. Like self-files.ts, it always uses the original of this file.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parsePrefs, type Applet, type Prefs } from './applets.ts';

const file = (home: string) => join(home, '.appliance', 'shell-window.json');

const quietly = <T>(read: () => T, otherwise: T): T => {
  try {
    return read();
  } catch {
    return otherwise;
  }
};

export function readPrefs(home = homedir()): Prefs {
  const boards = quietly(() => readdirSync(join(home, '.appliance', 'shell')), []);
  const json = quietly(() => readFileSync(file(home), 'utf8'), null);
  // Whoever has built something before there was a choice still builds.
  const builds = boards.some((name) => name.endsWith('.json'));
  return quietly(() => parsePrefs(json, builds), parsePrefs(null, builds));
}

export function writePrefs(prefs: Prefs, home = homedir()): void {
  mkdirSync(join(home, '.appliance'), { recursive: true });
  writeFileSync(file(home), `${JSON.stringify(prefs, null, 2)}\n`);
}

/** What a window asks of the program that opened it. */
export interface Request {
  /** Start this window again, open another one, or close the others. */
  do: 'reopen' | 'open' | 'alone';
  /** The window to open. */
  applet?: Applet;
  /** What this window is for from now on: one applet, or null for both. */
  self: Applet | null;
}

/** Ask it. Returns whether anyone is there to hear. */
export function request(what: Request, after = 0): boolean {
  const keeper = Number(process.env.APPLIANCE_SHELL_KEEPER);
  const folder = process.env.APPLIANCE_SHELL_REQUESTS;
  if (!keeper || !folder || keeper !== process.ppid) return false;
  setTimeout(() => {
    writeFileSync(join(folder, String(process.pid)), JSON.stringify(what));
    // Windows has no such signal: there the keeper looks by itself.
    if (process.platform !== 'win32') process.kill(keeper, 'SIGUSR2');
  }, after);
  return true;
}
