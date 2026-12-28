import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * True when the package folder is part of a source checkout, where the program
 * is built instead of downloaded. Only a checkout has the source; the published
 * package does not contain it.
 *
 * The folders above say nothing: a project that uses the CLI can be a workspace,
 * and with `--allow-build`, pnpm 10 writes a `pnpm-workspace.yaml` into its
 * global folder.
 */
export function isWorkspaceInstall(packageDirectory) {
  return fs.existsSync(path.join(packageDirectory, 'src', 'appliance.ts'));
}
