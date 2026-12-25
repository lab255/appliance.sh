// Which Aluminium this package is built on, and which parts of it are here.
// setup.mjs gets it; it is large, so nobody has to have it who is working on
// something else. Run by itself, this says what is left out without it, of all
// parts or of those it is given.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REV = '405fbe53f51792317c96f13b3e52fa40261fd483';
export const here = fileURLToPath(new URL('..', import.meta.url));
export const root = join(here, '.aluminium');
export const patch = join(here, 'aluminium', 'aluminium.patch');

/** Each part, and what cannot be done without it. */
export const PARTS = { source: 'typecheck', native: 'tests', web: 'web build' };

const version = () => {
  const hash = createHash('sha256').update(REV);
  for (const file of [patch, ...['Cargo.lock', 'src/lib.rs'].map((name) => join(here, 'aluminium/web', name))])
    hash.update(readFileSync(file));
  return hash.digest('hex');
};
const mark = (part) => join(root, 'ready', part);

/** The part is here, and is of this version. */
export function ready(part) {
  try {
    return readFileSync(mark(part), 'utf8') === version();
  } catch {
    return false;
  }
}

export function setReady(part) {
  mkdirSync(join(root, 'ready'), { recursive: true });
  writeFileSync(mark(part), version());
}

export const skipped = (what) =>
  `SKIPPED: the ${what} of @appliance.sh/shell. This computer has no built Aluminium, or one of another version.\n` +
  `         To run what is skipped: pnpm --filter @appliance.sh/shell run setup`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const asked = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(PARTS);
  const missing = asked.filter((part) => !ready(part));
  if (missing.length) console.log(`\n${skipped(missing.map((part) => PARTS[part]).join(', '))}`);
}
