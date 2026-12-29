/**
 * What this copy of Appliance was built as: `build.json` beside `src`, which
 * scripts/package.mjs puts in a packaged app. A checkout has none.
 *
 * Like self-files.ts, `bin/appliance-shell.mjs` always uses the original of this.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Build {
  /**
   * People can change Appliance itself, and add plugins that have code. Both
   * run as part of Appliance, with all their access to this computer.
   */
  changeable: boolean;
}

export function readBuild(folder = join(import.meta.dirname, '..')): Build {
  let json: string;
  try {
    json = readFileSync(join(folder, 'build.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { changeable: true };
    throw error;
  }
  return { changeable: (JSON.parse(json) as Partial<Build>).changeable === true };
}
