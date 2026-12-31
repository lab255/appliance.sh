/**
 * Which windows are open, between them and `bin/appliance-shell.mjs`, which
 * opened them. Like self-files.ts, it always uses the original of this file.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOME, parseLast, parsePrefs, SELF, type Applet, type Last, type Prefs } from './applets.ts';
import type { Keeps, Shows } from './browser-asks.ts';
import { talkOver, type Talk } from './talk.ts';

const file = (home: string) => join(home, '.appliance', 'shell-window.json');
/** Apart from what was chosen: it is written often, and a save that goes wrong may undo no choice. */
const lastFile = (home: string) => join(home, '.appliance', 'shell-last.json');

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
  // Whoever has built something before there was a choice still builds. Commenting on Appliance itself is no building.
  const builds = boards.some((name) => name.endsWith('.json') && name !== `${SELF}.json`);
  return quietly(() => parsePrefs(json, builds), parsePrefs(null, builds));
}

function put(path: string, what: object, home: string): void {
  mkdirSync(join(home, '.appliance'), { recursive: true });
  const made = `${path}.${process.pid}`;
  writeFileSync(made, `${JSON.stringify(what, null, 2)}\n`);
  // In one go, as another may read it at any time.
  renameSync(made, path);
}

/** Change these, and leave the rest as it is there now. */
export const writePrefs = (change: Partial<Prefs>, home = homedir()): void =>
  put(file(home), { ...readPrefs(home), ...change }, home);

/** Without the file it was never kept. */
export function readLast(home = homedir()): Last {
  try {
    return parseLast(readFileSync(lastFile(home), 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : HOME;
  }
}
export const writeLast = (change: Last, home = homedir()): void =>
  put(lastFile(home), { ...readLast(home), ...change }, home);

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
