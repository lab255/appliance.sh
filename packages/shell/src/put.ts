import { rename, rm, writeFile } from 'node:fs/promises';

/** Longer than a reading takes, also on a computer that is busy. */
const WAIT = 2000;
/** What Windows says of a file that something has open. */
const OPEN = ['EPERM', 'EACCES', 'EBUSY'];

/**
 * Write a file beside the one that is there, and then give it that name: a crash
 * leaves the old one whole.
 *
 * Windows refuses that for as long as anything has the old one open, be it this
 * program, another window or a scanner. That is over in a moment, so it is tried again.
 */
export function put(path: string, text: string): Promise<void> {
  const done = (last.get(path) ?? Promise.resolve()).then(() => write(path, text));
  const ended = done.then(
    () => undefined,
    () => undefined
  );
  last.set(path, ended);
  void ended.then(() => last.get(path) === ended && last.delete(path));
  return done;
}
/** Those for one file take turns, so the last one is what stays. */
const last = new Map<string, Promise<void>>();

async function write(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text);
    for (const end = Date.now() + WAIT; ; await new Promise((done) => setTimeout(done, 10))) {
      try {
        return await rename(temporary, path);
      } catch (error) {
        const open = process.platform === 'win32' && OPEN.includes((error as NodeJS.ErrnoException).code ?? '');
        if (!open || Date.now() > end) throw error;
      }
    }
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
