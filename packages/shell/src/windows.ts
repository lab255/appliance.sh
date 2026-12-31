/**
 * Which windows are open, between them and `bin/appliance-shell.mjs`, which
 * opened them. Like self-files.ts, it always uses the original of this file.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parsePrefs, SELF, type Applet, type Prefs } from './applets.ts';
import type { Keeps, Shows } from './browser-asks.ts';
import { locked, onceFree, put } from './put.ts';
import { talkOver, type Talk } from './talk.ts';

const file = (home: string) => join(home, '.appliance', 'shell-window.json');

const quietly = <T>(read: () => T, otherwise: T): T => {
  try {
    return read();
  } catch {
    return otherwise;
  }
};

/**
 * Bytes that are no text are an error, or they would be saved as other ones. A mark of the byte order stays, so such a
 * file can't be read, as before: taking it away here could turn changes on that were off until then.
 */
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

/** What was chosen, or what is usual where that can't be read. */
export function readPrefs(home = homedir()): Prefs {
  const json = quietly(() => text(readFileSync(file(home))), null);
  return quietly(() => prefsFrom(json, home), prefsFrom(null, home));
}
function prefsFrom(json: string | null, home: string): Prefs {
  const boards = quietly(() => readdirSync(join(home, '.appliance', 'shell')), []);
  // Whoever has built something before there was a choice still builds. Commenting on Appliance itself is no building.
  const builds = boards.some((name) => name.endsWith('.json') && name !== `${SELF}.json`);
  return parsePrefs(json, builds);
}

/**
 * Change these, and leave the rest as it is there now. Other windows wait for that. A file that can't be read is not
 * saved over, as nobody knows then what was chosen: that is an error.
 */
export const writePrefs = (change: Partial<Prefs>, home = homedir()): Promise<void> => save(() => change, home);

/** For `--original`. It is an error too if nobody can tell whether changes are on. If they are off, nothing is saved. */
export const turnOffChanges = (home = homedir()): Promise<void> =>
  save(({ changes }) => changes && { changes: false }, home);

const save = (change: (now: Prefs) => Partial<Prefs> | false, home: string): Promise<void> =>
  locked(join(home, '.appliance', 'shell-window.lock'), async () => {
    const now = prefsFrom(await chosen(file(home)), home);
    const its = change(now);
    if (its) await put(file(home), `${JSON.stringify({ ...now, ...its }, null, 2)}\n`);
  });

/** `--original` could not turn changes off, so for as long as Appliance is open it is as if they were. */
export const isOriginalOnly = (): boolean => process.env.APPLIANCE_SHELL_ORIGINAL === '1';

/** What is in this file, or null if there is none: nothing was chosen yet. */
async function chosen(path: string): Promise<string | null> {
  try {
    const json = text(await onceFree(() => readFile(path)));
    const holds: unknown = JSON.parse(json);
    if (typeof holds !== 'object' || !holds || Array.isArray(holds)) throw new SyntaxError(json.slice(0, 40));
    return json;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    const why = message.includes(path) ? message : `${path}: ${message}`;
    throw Object.assign(new Error(why), { code: 'settings-damaged' });
  }
}

/** The number of that pipe in a window, after the three that every program has. */
export const LEAVE = 3;

/** The number of the pipe over which a window and the program that opened it ask each other things. */
export const ASK = 4;

/** What a window asks of the program that opened it. */
export interface Request {
  /** Start this window again, open another one, or close the others. */
  do: 'reopen' | 'open' | 'alone' | 'switch';
  /** The window to open. */
  applet?: Applet;
  /** What this window is for from now on: one applet, or null for both. */
  self: Applet | null;
  /** Start the other windows again too. */
  every?: boolean;
}

/** The program that opened this window, or null if none did. */
function keeperOf(): number | null {
  const keeper = Number(process.env.APPLIANCE_SHELL_KEEPER);
  return keeper && keeper === process.ppid ? keeper : null;
}

/**
 * Hear from it that this window is to end, and do so after `close`. It lets go of
 * a pipe to say it, which all systems have, and a window's own thread is not there
 * to hear a signal. A window that does not end by itself is ended soon after.
 */
export function whenToEnd(close: () => void): void {
  if (!keeperOf()) return;
  const pipe = new Socket({ fd: LEAVE, readable: true, writable: false });
  pipe.on('error', () => {});
  pipe.on('end', () => {
    close();
    // Not at once: what runs in the appliances is still being told to stop.
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300);
  });
  pipe.resume();
  pipe.unref();
}

/** Talk with it. `shows` is what it can ask of this window. Null if no browser can come in, or nobody is there. */
export function talkWithKeeper(shows: Shows): Talk<Shows, Keeps> | null {
  if (!keeperOf() || !process.env.APPLIANCE_SHELL_ASKS) return null;
  const pipe = new Socket({ fd: ASK, readable: true, writable: true });
  const talk = talkOver<Shows, Keeps>(pipe, shows);
  pipe.unref();
  return talk;
}

/** Ask it. Returns whether anyone is there to hear. */
export function request(what: Request): boolean {
  const keeper = keeperOf();
  const folder = process.env.APPLIANCE_SHELL_REQUESTS;
  if (!keeper || !folder) return false;
  writeFileSync(join(folder, String(process.pid)), JSON.stringify(what));
  process.kill(keeper, 'SIGUSR2');
  return true;
}

/**
 * Whether the earlier desktop can be opened from here: only in an app that has
 * both, opened as an app. It stays as it is while the window is open.
 */
export const canSwitch = (): boolean => process.env.APPLIANCE_SHELL_SWITCH === '1' && keeperOf() !== null;

/**
 * Ask for the earlier desktop. The program that macOS opened asks the person, over
 * this window, and closes it only on a yes. It alone writes down what was chosen.
 * Returns whether it is there to ask.
 */
export const switchDesktop = (): boolean => canSwitch() && request({ do: 'switch', self: null });
