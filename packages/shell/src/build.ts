/**
 * What this copy of Appliance was built as: `build.json` beside `src`, which
 * scripts/package.mjs puts in a packaged app. A checkout has none, and an app
 * without it is damaged.
 *
 * Like self-files.ts, `bin/appliance-shell.mjs` always uses the original of this.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Changeable } from './applets.ts';
import type { Release } from './host.ts';

export interface Build {
  /** It is an app that was installed, with all its programs in it, and no checkout. */
  packaged: boolean;
  /** A checkout is changed anyway. An app asks in Settings, or can't be changed. */
  changeable: Changeable;
  /** The earlier desktop is in the app too, and a person can go there. */
  both: boolean;
  /** What the system calls the installed app, which no other one is called. */
  identifier?: string;
  /** What the installed app is called, and its version. */
  release?: Release;
}

export function readBuild(folder = join(import.meta.dirname, '..')): Build {
  let json: string;
  try {
    json = readFileSync(join(folder, 'build.json'), 'utf8');
  } catch (error) {
    const isPackaged = /\.app[\\/]Contents[\\/]/i.test(folder);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !isPackaged)
      return { packaged: false, changeable: 'always', both: false };
    throw error;
  }
  const { changeable, both, identifier, name, version } = JSON.parse(json) as Record<string, unknown>;
  return {
    packaged: true,
    changeable: changeable === true ? 'asked' : 'never',
    both: both === true,
    ...(typeof identifier === 'string' ? { identifier } : {}),
    ...(typeof name === 'string' && typeof version === 'string' ? { release: { name, version } } : {}),
  };
}
