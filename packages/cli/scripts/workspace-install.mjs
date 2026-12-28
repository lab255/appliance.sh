import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * True when the package folder is part of a source checkout, where the program
 * is built instead of downloaded.
 *
 * A package manager always installs below a `node_modules` folder. That comes
 * first, because the folders above can look like a workspace: with
 * `--allow-build`, pnpm 10 writes a `pnpm-workspace.yaml` into its global folder.
 */
export function isWorkspaceInstall(packageDirectory) {
  let directory = path.resolve(packageDirectory);
  if (directory.split(path.sep).includes('node_modules')) return false;
  for (let level = 0; level < 6; level++) {
    if (fs.existsSync(path.join(directory, 'pnpm-workspace.yaml'))) return true;
    try {
      const json = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf-8'));
      if (json.workspaces) return true;
    } catch {
      // No or unreadable package.json — keep climbing.
    }
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
  return false;
}
