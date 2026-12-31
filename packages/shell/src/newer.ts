/**
 * Whether there is a newer Appliance to download. Once a day the program that
 * opened the windows asks Appliance's website for its version, and writes it down.
 * The windows read that. A person can ask in a window, too: only that window says how
 * it ended. Nothing is downloaded.
 *
 * Like self-files.ts, `bin/appliance-shell.mjs` always uses the original of this.
 */

import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { request as ask } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readBuild } from './build.ts';

/** The only two addresses there are. What the first one answers never adds one. */
const VERSION = 'https://www.appliance.sh/desktop/version.json';
const DOWNLOAD = 'https://www.appliance.sh/download';

const DAY = 24 * 60 * 60_000;
const HOUR = DAY / 24;
const MINUTE = HOUR / 60;
const LARGEST = 1024;

const NUMBER = '(?:0|[1-9]\\d{0,5})';
const THREE = `${NUMBER}\\.${NUMBER}\\.${NUMBER}`;
/** Exactly this, so that a further field or a second one makes it count for nothing. */
const ANSWER = new RegExp(`^\\s*\\{\\s*"version"\\s*:\\s*"(${THREE})"\\s*\\}\\s*$`);
const WRITTEN = new RegExp(`^\\{"version":1,"lookedAt":(\\d{1,15}),"newest":(?:null|"(${THREE})")\\}\\n$`);

/** The version in an answer of the website, or null. */
export const versionIn = (answer: string): string | null => ANSWER.exec(answer)?.[1] ?? null;

/** By number, so that 1.10.0 is newer than 1.9.0. What is no version is never newer. */
export function isNewer(one: string, than: string): boolean {
  const is = new RegExp(`^${THREE}$`);
  if (!is.test(one) || !is.test(than)) return false;
  const [a, b] = [one, than].map((version) => version.split('.').map(Number)) as [number[], number[]];
  const at = a.findIndex((number, i) => number !== b[i]);
  return at >= 0 && a[at]! > b[at]!;
}

/** What a look found, or what was known when it began. */
interface Known {
  /** When it began. */
  lookedAt: number;
  newest: string | null;
}

/**
 * Which of the two counts: `other`, unless its look began before that of `one`. So a slow answer never takes the place of
 * a later one, but a later one that is lower does. A time that is still to come is from a clock that was wrong.
 */
export function later<T extends Known>(one: T | null, other: T, now: number): T {
  const began = (is: Known) => (is.lookedAt > now ? -1 : is.lookedAt);
  return one && began(one) > began(other) ? one : other;
}

/** The folder, which can be a link, if it is this person's and nobody else may write in it. */
function folderOf(home: string): string {
  const folder = realpathSync(join(home, '.appliance'));
  const { uid, mode } = statSync(folder);
  if (uid !== process.getuid?.() || mode & 0o022) throw new Error('others may write there');
  return folder;
}

const FILE = 'shell-version.json';

/** What these say when there is no such file of ours. */
const NOTHING = ['ENOENT', 'ENOTDIR', 'ELOOP'];

/** What was written down, or null: also if it was not by this. Throws if it can't be read, as nobody knows then. */
function read(home: string): Known | null {
  try {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const file = openSync(join(folderOf(home), FILE), flags);
    try {
      const is = fstatSync(file);
      if (!is.isFile() || is.uid !== process.getuid?.() || is.size > LARGEST) return null;
      const bytes = Buffer.alloc(LARGEST);
      const found = WRITTEN.exec(bytes.subarray(0, readSync(file, bytes, 0, LARGEST, 0)).toString('latin1'));
      return found && { lookedAt: Number(found[1]), newest: found[2] ?? null };
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (NOTHING.includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

/** What this program knows, for as long as it runs. Only tests have more than one home. */
let known: ({ home: string } & Known) | null = null;

/** What is known now that the file says this: that, or what this program knows of a later look. */
function learn(home: string, file: Known | null | undefined, now: number): Known | null {
  const mine = known?.home === home ? known : null;
  if (!file) return mine;
  known = { home, ...later<Known>(mine, file, now) };
  return known;
}

/** The same, or nothing if it can't be read: that takes nothing away that is known. */
function readable(home: string): Known | null | undefined {
  try {
    return read(home);
  } catch {
    return;
  }
}

/** Always a new file, which then takes the name. */
function write({ lookedAt, newest }: Known, home: string): void {
  mkdirSync(join(home, '.appliance'), { recursive: true, mode: 0o700 });
  const folder = folderOf(home);
  const made = join(folder, `${FILE}.${process.pid}`);
  rmSync(made, { force: true });
  const file = openSync(made, 'wx', 0o600);
  try {
    writeSync(file, `${JSON.stringify({ version: 1, lookedAt, newest })}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(made, join(folder, FILE));
}

/** One request, which says no more than our own version. Another address is not followed. */
function get(own: string, request: typeof ask): Promise<string | null> {
  return new Promise((resolve) => {
    const nothing = () => resolve(null);
    const asked = request(
      VERSION,
      { agent: false, headers: { 'User-Agent': `Appliance/${own}` }, signal: AbortSignal.timeout(10_000) },
      (answer) => {
        let text = '';
        answer.setEncoding('latin1');
        answer.on('error', nothing);
        answer.on('data', (more: string) => {
          text += more;
          if (text.length <= LARGEST) return;
          nothing();
          asked.destroy();
        });
        answer.on('end', () => resolve(answer.statusCode === 200 && answer.complete ? versionIn(text) : null));
      }
    );
    asked.on('error', nothing);
    asked.end();
  });
}

/**
 * Look, unless that was done in the last 24 hours, or now if a person `asked` for it. For the look of the day the time is
 * written down before, so that a failure or a restart does not make it look again, and where it can't be, it does not look.
 * One of a person that fails leaves nothing behind.
 *
 * Returns whether there was an answer.
 */
export async function look(
  own: string,
  { home = homedir(), now = Date.now, request = ask, asked = false } = {}
): Promise<boolean> {
  const lookedAt = now();
  try {
    const file = read(home);
    const before = learn(home, file, lookedAt);
    if (!asked) {
      // A time that is still to come is from a clock that was wrong.
      if (file && file.lookedAt <= lookedAt && lookedAt - file.lookedAt < DAY) return false;
      write({ lookedAt, newest: before?.newest ?? null }, home);
    }
  } catch {
    if (!asked) return false;
  }
  const newest = await get(own, request).catch(() => null);
  if (!newest) return false;
  const found = { home, lookedAt, newest };
  // Right before it is written, as another program may have found something. That goes for the file and for here.
  const file = readable(home);
  if (later<Known>(learn(home, file, now()), found, now()) !== found) return true;
  known = found;
  try {
    if (file !== undefined) write(found, home);
  } catch {
    // This program knows it.
  }
  return true;
}

/** For as long as this program runs. A computer that sleeps is late by an hour at most. */
export function lookEachDay(own: string): void {
  void look(own);
  setInterval(() => void look(own), HOUR).unref();
}

/** What runs, also after the app was moved or another version took its place. */
const RUNNING = readBuild(process.env.APPLIANCE_SHELL_ROOT);

/**
 * The version that can be downloaded, if it is newer than this one, or else null.
 * Only in the app that has both desktops: a checkout and Preview are not on that page.
 */
export function newerVersion(home = homedir(), build = RUNNING): string | null {
  if (!build.both || !build.release) return null;
  const newest = learn(home, readable(home), Date.now())?.newest;
  return newest && isNewer(newest, build.release.version) ? newest : null;
}

let going: Promise<boolean> | null = null;
/** A person wants to know now. One look at a time. Returns whether there was an answer: `newerVersion` has what it found. */
export function lookNow(home = homedir(), build = RUNNING, request = ask): Promise<boolean> {
  if (!build.both || !build.release) return Promise.resolve(false);
  going ??= look(build.release.version, { home, request, asked: true }).finally(() => (going = null));
  return going;
}

/** Hear once a minute that it may have changed. Returns how to stop. */
export function onNewerVersion(callback: () => void): () => void {
  const timer = setInterval(callback, MINUTE);
  timer.unref();
  return () => clearInterval(timer);
}

/** In the person's browser. */
export function openDownloadPage(): void {
  spawn('/usr/bin/open', [DOWNLOAD], { stdio: 'ignore' }).on('error', () => {});
}
