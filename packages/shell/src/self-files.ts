/**
 * Appliance's own source, and the edited copy of it that may run instead.
 *
 * `bin/appliance-shell.mjs` always uses the original of this file, so an
 * edited copy has no say in whether it is used.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILE = /^[a-z0-9][a-z0-9-]*\.ts$/;
/** Of all of it together. It is a tenth of this today. */
const LARGEST = 2_000_000;

export type Source = Map<string, string>;

export const copyIn = (home = homedir()) => join(home, '.appliance', 'shell-desktop');

/** Refuse what is not a set of plain source files. */
export function checked(files: Iterable<[string, string]>): Source {
  const source: Source = new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
  let size = 0;
  for (const [name, text] of source) {
    if (!FILE.test(name)) throw new Error(`“${name}” is not a name for one of its files`);
    size += text.length;
  }
  if (size > LARGEST) throw new Error('its files are too large');
  if (!source.has('desktop.ts')) throw new Error('desktop.ts is missing, which is where it starts');
  return source;
}

export const readSource = (folder: string): Source =>
  checked(
    readdirSync(folder)
      .filter((name) => FILE.test(name))
      .map((name) => [name, readFileSync(join(folder, name), 'utf8')])
  );

export const digest = (source: Source): string =>
  createHash('sha256')
    .update(JSON.stringify([...source]))
    .digest('hex');

/** The edited copy to run, `outdated` if it was made from another version, or null. */
export function edited(original: string, home?: string): { folder: string } | 'outdated' | null {
  const copy = copyIn(home);
  let base: string;
  try {
    base = readFileSync(join(copy, 'base'), 'utf8').trim();
  } catch {
    return null;
  }
  return base === digest(readSource(original)) ? { folder: join(copy, 'src') } : 'outdated';
}
