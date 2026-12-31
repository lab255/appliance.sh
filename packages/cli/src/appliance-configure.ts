import * as path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  extractApplianceFile,
  MANIFEST_FILENAMES,
  NO_MANIFEST,
  registerManifestOptions,
  resolveApplianceDir,
  resolveManifestPath,
  saveApplianceFile,
} from './utils/common.js';
import { printCliError } from './utils/errors.js';
import { askForManifest, guessManifest } from './wizards/appliance.js';
import * as diff from 'json-diff';

import * as prompt from '@inquirer/prompts';

const program = new Command();

registerManifestOptions(program).description('interactively configure the appliance manifest in this folder');

const cmd = program.parse(process.argv);

const applianceFileResult = await extractApplianceFile(cmd);

// If a file or directory was specified, but the file was not found, exit with an error.
if (
  ((cmd.getOptionValue('file') && cmd.getOptionValue('file') !== 'appliance.json') ||
    cmd.getOptionValue('directory')) &&
  !applianceFileResult.success
) {
  console.error(chalk.red('The specified file was not found.'));
  process.exit(1);
}

if (!applianceFileResult.success) {
  if (applianceFileResult.error.name === NO_MANIFEST) {
    console.log(chalk.dim('No existing manifest found — starting from scratch.'));
  } else {
    // Anything else (parse error, untrusted programmatic manifest) is
    // not safe to silently overwrite with wizard output.
    console.error(chalk.red(`Could not read the existing manifest: ${applianceFileResult.error.message}`));
    process.exit(1);
  }
}

const dir = resolveApplianceDir(cmd);

try {
  const updatedApplianceFile = await askForManifest(applianceFileResult.data ?? guessManifest(dir));

  console.log(diff.colorize(diff.diff(applianceFileResult.data, updatedApplianceFile)));

  const saveChanges = await prompt.confirm({ message: 'Save changes?', default: true });
  if (!saveChanges) {
    console.log('Changes cancelled.');
    process.exit(0);
  }

  // The one that was read, so that code stays code.
  const file = resolveManifestPath(cmd) ?? path.join(dir, 'appliance.json');
  const saved = saveApplianceFile(file, updatedApplianceFile);
  if (!saved.success) throw saved.error;
  // Code is not written: the changes to make by hand are printed instead.
  if (path.extname(file) === '.json') console.log(`${chalk.green('✓')} wrote ${file}`);
  // `dev` finds the file by its name, in the current folder.
  const next = MANIFEST_FILENAMES.includes(path.basename(file)) ? 'appliance dev' : `appliance deploy --file ${file}`;
  const where = dir === process.cwd() ? '' : ` in ${dir}`;
  console.log(`Next: run your app with \`${next}\`${where}`);
} catch (error) {
  printCliError(error);
}
