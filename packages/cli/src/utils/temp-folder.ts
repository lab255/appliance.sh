import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const folders = new Set<string>();

function remove(folder: string): void {
  fs.rmSync(folder, { recursive: true, force: true });
  folders.delete(folder);
}

function removeAll(): void {
  for (const folder of folders) {
    try {
      remove(folder);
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

/**
 * Give `work` a new temporary folder, and delete it afterwards: also when the
 * program ends before that, as with Ctrl+C or `process.exit()`.
 */
export async function withTempFolder<T>(prefix: string, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (folders.size === 0) {
    process.on('exit', removeAll);
    for (const signal of Object.keys(EXIT_CODES)) process.on(signal, onSignal);
  }
  folders.add(folder);
  try {
    return await work(folder);
  } finally {
    remove(folder);
    if (folders.size === 0) {
      process.off('exit', removeAll);
      for (const signal of Object.keys(EXIT_CODES)) process.off(signal, onSignal);
    }
  }
}
