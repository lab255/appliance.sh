import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * What the names of all temporary files and folders start with. They can lie in
 * the user's project, and be another build's: the name keeps them out of every
 * archive.
 */
export const TEMP_PREFIX = '.appliance-tmp-';

const EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const inUse = new Set<string>();

function remove(place: string): void {
  fs.rmSync(place, { recursive: true, force: true });
  inUse.delete(place);
}

function removeAll(): void {
  for (const place of inUse) {
    try {
      remove(place);
    } catch {
      // Such as a file still in use on Windows. The program ends as it was going to.
    }
  }
}

/** A signal ends the program without `exit` handlers, unless it is handled. */
function onSignal(signal: NodeJS.Signals): void {
  // Where the command handles it as well, the command decides what happens.
  if (process.listenerCount(signal) === 1) process.exit(EXIT_CODES[signal as keyof typeof EXIT_CODES]);
}

/** Delete `place` after `work`: also when the program ends before that, as with
 *  Ctrl+C or `process.exit()`. */
async function deleteAfter<T>(place: string, work: () => Promise<T>): Promise<T> {
  if (inUse.size === 0) {
    process.on('exit', removeAll);
    for (const signal of Object.keys(EXIT_CODES)) process.on(signal, onSignal);
  }
  inUse.add(place);
  try {
    return await work();
  } finally {
    remove(place);
    if (inUse.size === 0) {
      process.off('exit', removeAll);
      for (const signal of Object.keys(EXIT_CODES)) process.off(signal, onSignal);
    }
  }
}

/** Give `work` a new temporary folder. */
export async function withTempFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  return deleteAfter(folder, () => work(folder));
}

/** The file that a path leads to, through links: also when it is not there yet. */
export function fileBehind(destination: string): string {
  // Fails for links that lead in a circle.
  const existing = fs.statSync(destination, { throwIfNoEntry: false });
  // Such as /dev/stdout, whose link does not name a path on Linux.
  if (existing) return existing.isFile() ? fs.realpathSync(destination) : destination;
  let file = path.resolve(destination);
  while (fs.existsSync(path.dirname(file))) {
    file = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) break;
    file = path.resolve(path.dirname(file), fs.readlinkSync(file));
  }
  return file;
}

/**
 * Let `write` make a file next to `destination` that takes its place at the
 * end. Until then, and when it fails, the file that was there stays as it is.
 */
export async function replaceFile<T>(destination: string, write: (file: string) => Promise<T>): Promise<T> {
  const existing = fs.statSync(destination, { throwIfNoEntry: false });
  // Such as /dev/null.
  if (existing && !existing.isFile()) return write(destination);
  const target = fileBehind(destination);
  if (existing) fs.accessSync(target, fs.constants.W_OK);
  const file = path.join(path.dirname(target), TEMP_PREFIX + randomBytes(6).toString('hex'));
  return deleteAfter(file, async () => {
    const result = await write(file);
    if (existing) fs.chmodSync(file, existing.mode);
    fs.renameSync(file, target);
    return result;
  });
}
