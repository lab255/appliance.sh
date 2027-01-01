import * as path from 'node:path';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  extractApplianceFile,
  NO_MANIFEST,
  registerManifestOptions,
  resolveApplianceDir,
  resolveManifestPath,
  saveApplianceFile,
} from './utils/common.js';
import { CODE_NOT_ALLOWED } from './utils/project-code.js';
import { printCliError } from './utils/errors.js';
import { howToRun } from './utils/run-hint.js';
import { askForManifest, guessManifest } from './wizards/appliance.js';
import * as diff from 'json-diff';

import * as prompt from '@inquirer/prompts';

const program = new Command();

registerManifestOptions(program).description('interactively configure the appliance manifest in this folder');

const cmd = program.parse(process.argv);

// Chosen once: what is saved at the end is the file that was read, also when
// others come and go during the questions.
const dir = resolveApplianceDir(cmd);
const found = resolveManifestPath(cmd);
const file = found ?? path.join(dir, 'appliance.json');
const isNamed =
  Boolean(cmd.getOptionValue('directory')) || !['appliance.json', undefined].includes(cmd.getOptionValue('file'));
if (found) cmd.setOptionValue('file', found);

const applianceFileResult = await extractApplianceFile(cmd);

// If a file or directory was specified, but the file was not found, exit with an error.
if (isNamed && !applianceFileResult.success && applianceFileResult.error.name !== CODE_NOT_ALLOWED) {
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

try {
  const updatedApplianceFile = await askForManifest(applianceFileResult.data ?? guessManifest(dir));

  console.log(diff.colorize(diff.diff(applianceFileResult.data, updatedApplianceFile)));

  const saveChanges = await prompt.confirm({ message: 'Save changes?', default: true });
  if (!saveChanges) {
    console.log('Changes cancelled.');
    process.exit(0);
  }

  const saved = saveApplianceFile(file, updatedApplianceFile, { isNew: !found });
  if (!saved.success) throw saved.error;
  // Code is not written: the changes to make by hand are printed instead.
  if (path.extname(file) === '.json') console.log(`${chalk.green('✓')} wrote ${file}`);
  console.log(`Next: run your app with ${howToRun(file, cmd.getOptionValue('variant'))}`);
} catch (error) {
  printCliError(error);
}
