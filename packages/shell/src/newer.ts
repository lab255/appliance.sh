/**
 * Whether there is a newer Appliance to download. Once a day the program that
 * opened the windows asks Appliance's website for its version, and writes it down.
 * The windows read that. Nothing is downloaded, and nothing is said when it fails.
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

interface Known {
  lookedAt: number;
  newest: string | null;
}

/** The folder, which can be a link, if it is this person's and nobody else may write in it. */
function folderOf(home: string): string {
  const folder = realpathSync(join(home, '.appliance'));
  const { uid, mode } = statSync(folder);
  if (uid !== process.getuid?.() || mode & 0o022) throw new Error('others may write there');
  return folder;
}

const FILE = 'shell-version.json';

/** What was written down, or null: also if it was not by this. */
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
  } catch {
    return null;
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
 * Look, unless that was done in the last 24 hours. The time is written down before,
 * so that a failure or a restart does not make it look again. Where it can't be
 * written down, it does not look at all.
 */
export async function look(own: string, { home = homedir(), now = Date.now, request = ask } = {}): Promise<void> {
  const known = read(home);
  const lookedAt = now();
  // A time that is still to come is from a clock that was wrong.
  if (known && known.lookedAt <= lookedAt && lookedAt - known.lookedAt < DAY) return;
  try {
    write({ lookedAt, newest: known?.newest ?? null }, home);
    const newest = await get(own, request);
    if (newest) write({ lookedAt, newest }, home);
  } catch {
    // It is not worth a word. It looks again tomorrow.
  }
}

/** For as long as this program runs. A computer that sleeps is late by an hour at most. */
export function lookEachDay(own: string): void {
  void look(own);
  setInterval(() => void look(own), HOUR).unref();
}

/** What runs, also after the app was moved or another version took its place. */
const RUNNING = readBuild(process.env.APPLIANCE_SHELL_ROOT);
let known: { at: number; home: string; newest: string | null } | undefined;

/**
 * The version that can be downloaded, if it is newer than this one, or else null.
 * Only in the app that has both desktops: a checkout and Preview are not on that page.
 */
export function newerVersion(home = homedir(), build = RUNNING): string | null {
  if (!build.both || !build.release) return null;
  if (known?.home !== home || Math.abs(Date.now() - known.at) >= MINUTE)
    known = { at: Date.now(), home, newest: read(home)?.newest ?? null };
  return known.newest && isNewer(known.newest, build.release.version) ? known.newest : null;
}

/** Hear when that changes. Returns how to stop. */
export function onNewerVersion(callback: () => void): () => void {
  let last = newerVersion();
  const timer = setInterval(() => {
    const now = newerVersion();
    if (now === last) return;
    last = now;
    callback();
  }, MINUTE);
  timer.unref();
  return () => clearInterval(timer);
}

/** In the person's browser. */
export function openDownloadPage(): void {
  spawn('/usr/bin/open', [DOWNLOAD], { stdio: 'ignore' }).on('error', () => {});
}
