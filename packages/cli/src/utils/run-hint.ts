import * as fs from 'node:fs';
import * as path from 'node:path';
import { MANIFEST_FILENAMES } from './common.js';
import { inQuotes } from './errors.js';
import { STACK_FILENAME } from './stack.js';

/**
 * How to run the app of this manifest, for a message. `appliance dev` takes no
 * manifest: it runs the stack of its folder, or else the manifest that comes
 * first there. When that is another one, `deploy` names this one.
 */
export function howToRun(manifest: string, variant?: string): string {
  const dir = path.dirname(manifest);
  const first = [STACK_FILENAME, ...MANIFEST_FILENAMES].find((name) => fs.existsSync(path.join(dir, name)));
  if (first !== path.basename(manifest) || variant) {
    return `\`appliance deploy --file ${inQuotes(manifest)}${variant ? ` --variant ${inQuotes(variant)}` : ''}\``;
  }
  return dir === process.cwd() ? '`appliance dev`' : `\`appliance dev\` in ${dir}`;
}
